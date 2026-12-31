"""Async H-Auto DSL Workflow Execution Engine for multi-device Redroid automation."""

from __future__ import annotations

import asyncio
import base64
import json
import random
import re
import time
from collections import deque
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, Optional

import cv2
import httpx
import numpy as np

from . import adb_client
from .arena import ArenaEvaluator, ArenaMetaRuleStore
from .parser import (
    BreakStep,
    CommandCall,
    CommandStep,
    ContinueStep,
    IfStep,
    LoopStep,
    ScanStep,
    Step,
    parse_workflow,
)
from .storage import DailyHistoryStore, SettingsStore, WorkflowFileStore
from .vision import (
    BASE_HEIGHT,
    BASE_WIDTH,
    ImageMatcher,
    ScreenStateDetector,
    ensure_gray,
    find_modal_green_buy_button,
    has_orange_badge,
    is_buy_button_active,
    is_screen_valid,
)

STARTUP_POPUP_CLOSE_TARGETS = [
    (800, 860),
    (1505, 95),
    (1420, 120),
    (800, 720),
    (45, 45),
]

VAR_TEMPLATE_RE = re.compile(r"\{([a-zA-Z0-9_]+)\}")


class _BreakSignal(Exception):
    pass


class _ContinueSignal(Exception):
    pass


class _StopSignal(Exception):
    def __init__(self, reason: str):
        super().__init__(reason)
        self.reason = reason


@dataclass
class RunState:
    serial: str
    profile_name: str
    workflow_name: str
    state: str = "running"  # running | paused | completed | stopped | failed
    status: str = "Đang khởi chạy..."
    started_at: str = field(default_factory=lambda: datetime.now().isoformat(timespec="seconds"))
    finished_at: Optional[str] = None
    stop_reason: str = ""
    counters: dict[str, int] = field(default_factory=dict)
    task_outcomes: list[dict[str, Any]] = field(default_factory=list)
    logs: deque[dict[str, str]] = field(default_factory=lambda: deque(maxlen=250))

    def add_log(self, level: str, message: str) -> None:
        self.logs.append({
            "time": datetime.now().strftime("%H:%M:%S"),
            "level": level,
            "message": message,
        })

    def record_task(self, name: str, succeeded: bool, reason: str = "") -> None:
        for item in self.task_outcomes:
            if item["name"].lower() == name.lower():
                item["succeeded"] = succeeded
                item["reason"] = reason
                return
        self.task_outcomes.append({"name": name, "succeeded": succeeded, "reason": reason})

    def to_dict(self, include_logs: bool = False) -> dict[str, Any]:
        out: dict[str, Any] = {
            "serial": self.serial,
            "profileName": self.profile_name,
            "workflowName": self.workflow_name,
            "state": self.state,
            "status": self.status,
            "startedAt": self.started_at,
            "finishedAt": self.finished_at,
            "stopReason": self.stop_reason,
            "counters": dict(self.counters),
            "taskOutcomes": list(self.task_outcomes),
        }
        if include_logs:
            out["logs"] = list(self.logs)
        return out


class WorkflowExecutionContext:
    def __init__(
        self,
        run: RunState,
        workflow_name: str,
        stop_event: asyncio.Event,
        pause_event: asyncio.Event,
        deadline: Optional[float] = None,
    ):
        self.run = run
        self.workflow_name = workflow_name
        self.stop_event = stop_event
        self.pause_event = pause_event  # set = running, cleared = paused
        self.deadline = deadline

        self.current_screen: Optional[np.ndarray] = None
        self.current_gray: Optional[np.ndarray] = None
        self.is_scanning: bool = False
        self.action_in_scan: bool = False
        self.last_found: Optional[tuple[int, int]] = None
        self.last_command_ok: bool = True
        self.has_custom_status: bool = False
        self.has_report_status: bool = False
        self.arena_need_refresh: bool = False
        self.arena_refresh_count: int = 0
        self.selected_arena_team_slot: int = 0
        self.selected_arena_rule_summary: str = ""

    def invalidate_screen(self) -> None:
        self.current_screen = None
        self.current_gray = None

    def format_text(self, text: str) -> str:
        def repl(m: re.Match[str]) -> str:
            k = m.group(1)
            return str(self.run.counters.get(k, 0))
        return VAR_TEMPLATE_RE.sub(repl, text)

    def check_cancelled(self) -> None:
        if self.stop_event.is_set():
            raise _StopSignal("Đã dừng theo yêu cầu người dùng")
        if self.deadline is not None and time.monotonic() >= self.deadline:
            raise _StopSignal("Hết giới hạn thời gian chạy sub-workflow")


class WorkflowManager:
    def __init__(
        self,
        workflows: WorkflowFileStore,
        matcher: ImageMatcher,
        screen_detector: ScreenStateDetector,
        arena: ArenaEvaluator,
        arena_rules: ArenaMetaRuleStore,
        daily_history: DailyHistoryStore,
        settings: SettingsStore,
    ):
        self.workflows = workflows
        self.matcher = matcher
        self.screen_detector = screen_detector
        self.arena = arena
        self.arena_rules = arena_rules
        self.daily_history = daily_history
        self.settings = settings

        self._runs: dict[str, RunState] = {}
        self._tasks: dict[str, asyncio.Task[None]] = {}
        self._stop_events: dict[str, asyncio.Event] = {}
        self._pause_events: dict[str, asyncio.Event] = {}

    def list_runs(self) -> list[dict[str, Any]]:
        return [r.to_dict(include_logs=False) for r in self._runs.values()]

    def get_run(self, serial: str) -> Optional[dict[str, Any]]:
        r = self._runs.get(serial)
        return r.to_dict(include_logs=True) if r else None

    async def start_run(self, serial: str, workflow_name: str, profile_name: Optional[str] = None) -> dict[str, Any]:
        clean_serial = adb_client.validate_serial(serial)
        # Stop existing active run on same device first
        if clean_serial in self._tasks and not self._tasks[clean_serial].done():
            await self.stop_run(clean_serial)

        source = self.workflows.read_workflow(workflow_name)
        steps = parse_workflow(source)

        run = RunState(
            serial=clean_serial,
            profile_name=(profile_name or clean_serial).strip(),
            workflow_name=workflow_name,
            state="running",
            status=f"Đang chạy {workflow_name}...",
        )
        run.add_log("INFO", f"Bắt đầu workflow '{workflow_name}' trên {run.profile_name} ({clean_serial})")

        stop_ev = asyncio.Event()
        pause_ev = asyncio.Event()
        pause_ev.set()

        self._runs[clean_serial] = run
        self._stop_events[clean_serial] = stop_ev
        self._pause_events[clean_serial] = pause_ev

        task = asyncio.create_task(self._run_top_level(run, steps, stop_ev, pause_ev))
        self._tasks[clean_serial] = task
        return run.to_dict(include_logs=True)

    def pause_run(self, serial: str) -> bool:
        ev = self._pause_events.get(serial)
        run = self._runs.get(serial)
        if not ev or not run or run.state != "running":
            return False
        ev.clear()
        run.state = "paused"
        run.status = f"Tạm dừng ({run.workflow_name})"
        run.add_log("INFO", "Đã tạm dừng workflow")
        return True

    def resume_run(self, serial: str) -> bool:
        ev = self._pause_events.get(serial)
        run = self._runs.get(serial)
        if not ev or not run or run.state != "paused":
            return False
        ev.set()
        run.state = "running"
        run.status = f"Tiếp tục ({run.workflow_name})..."
        run.add_log("INFO", "Đã tiếp tục workflow")
        return True

    async def stop_run(self, serial: str) -> bool:
        stop_ev = self._stop_events.get(serial)
        pause_ev = self._pause_events.get(serial)
        task = self._tasks.get(serial)
        if not stop_ev or not task:
            return False
        stop_ev.set()
        if pause_ev:
            pause_ev.set()
        if not task.done():
            try:
                await asyncio.wait_for(task, timeout=5.0)
            except asyncio.TimeoutError:
                task.cancel()
        return True

    async def stop_all(self) -> int:
        active = [s for s, t in self._tasks.items() if not t.done()]
        for s in active:
            await self.stop_run(s)
        return len(active)

    async def _run_top_level(
        self,
        run: RunState,
        steps: list[Step],
        stop_ev: asyncio.Event,
        pause_ev: asyncio.Event,
    ) -> None:
        ctx = WorkflowExecutionContext(run, run.workflow_name, stop_ev, pause_ev)
        try:
            await self._execute_block(steps, ctx)
            run.state = "completed"
            if not ctx.has_report_status:
                run.status = f"Hoàn tất {run.workflow_name}"
            run.add_log("INFO", f"Hoàn tất workflow '{run.workflow_name}'")
        except _StopSignal as sig:
            run.state = "stopped"
            run.stop_reason = sig.reason
            if not ctx.has_report_status:
                run.status = sig.reason
            run.add_log("WARN", f"Dừng workflow: {sig.reason}")
        except asyncio.CancelledError:
            run.state = "stopped"
            run.stop_reason = "Đã hủy tác vụ"
            run.add_log("WARN", "Workflow đã bị hủy")
        except Exception as exc:
            run.state = "failed"
            run.stop_reason = str(exc)
            run.status = f"Lỗi: {exc}"
            run.add_log("ERROR", f"Lỗi thực thi: {exc}")
        finally:
            run.finished_at = datetime.now().isoformat(timespec="seconds")

    # ---------------- Core execution primitives ----------------

    async def _wait_if_paused(self, ctx: WorkflowExecutionContext) -> None:
        ctx.check_cancelled()
        while not ctx.pause_event.is_set():
            ctx.check_cancelled()
            await asyncio.sleep(0.2)

    async def _sleep(self, ctx: WorkflowExecutionContext, seconds: float) -> None:
        if seconds <= 0:
            return
        end = time.monotonic() + seconds
        while True:
            ctx.check_cancelled()
            await self._wait_if_paused(ctx)
            rem = end - time.monotonic()
            if rem <= 0:
                return
            await asyncio.sleep(min(0.25, rem))

    async def _capture(self, ctx: WorkflowExecutionContext, force_fresh: bool = False) -> Optional[np.ndarray]:
        if not force_fresh and ctx.current_screen is not None:
            return ctx.current_screen
        img = await adb_client.capture_screen_bgr(ctx.run.serial)
        if img is not None:
            ctx.current_screen = img
            ctx.current_gray = ensure_gray(img)
        return img

    @staticmethod
    def _scale_pt(pt: tuple[int, int], screen: Optional[np.ndarray]) -> tuple[int, int]:
        if screen is None or screen.size == 0:
            return pt
        h, w = screen.shape[:2]
        if w == BASE_WIDTH and h == BASE_HEIGHT:
            return pt
        return (int(round(pt[0] * w / BASE_WIDTH)), int(round(pt[1] * h / BASE_HEIGHT)))

    @staticmethod
    def _jitter_pt(pt: tuple[int, int], cmd: Optional[CommandCall], default_jitter: int = 4) -> tuple[int, int]:
        if cmd is not None and cmd.kwargs.get("random") is False:
            return pt
        jitter = int(cmd.kwargs.get("jitter", default_jitter)) if cmd is not None else default_jitter
        jx = int(cmd.kwargs.get("jitter_x", jitter)) if cmd is not None else jitter
        jy = int(cmd.kwargs.get("jitter_y", jitter)) if cmd is not None else jitter
        if jx <= 0 and jy <= 0:
            return pt
        return (
            pt[0] + (random.randint(-jx, jx) if jx > 0 else 0),
            pt[1] + (random.randint(-jy, jy) if jy > 0 else 0),
        )

    async def _human_tap(
        self,
        ctx: WorkflowExecutionContext,
        pt: tuple[int, int],
        cmd: Optional[CommandCall] = None,
        already_screen_coords: bool = False,
        default_jitter: int = 4,
    ) -> None:
        target = pt if already_screen_coords else self._scale_pt(pt, ctx.current_screen)
        target = self._jitter_pt(target, cmd, default_jitter=default_jitter)
        human_delay = True if cmd is None else bool(cmd.kwargs.get("human_delay", True))
        min_d = 30 if cmd is None else int(cmd.kwargs.get("min_delay", 30))
        max_d = 80 if cmd is None else int(cmd.kwargs.get("max_delay", 80))
        await adb_client.tap(ctx.run.serial, target[0], target[1], human_delay, min_d, max_d)

    async def _execute_block(self, steps: list[Step], ctx: WorkflowExecutionContext) -> None:
        for step in steps:
            ctx.check_cancelled()
            await self._wait_if_paused(ctx)

            if isinstance(step, LoopStep):
                iters = 0
                while step.max_iterations == 0 or iters < step.max_iterations:
                    ctx.check_cancelled()
                    await self._wait_if_paused(ctx)
                    iters += 1
                    try:
                        await self._execute_block(step.body, ctx)
                    except _ContinueSignal:
                        continue
                    except _BreakSignal:
                        break
                continue

            if isinstance(step, ScanStep):
                ctx.invalidate_screen()
                await self._capture(ctx, force_fresh=True)
                prev_scanning = ctx.is_scanning
                ctx.is_scanning = True
                ctx.action_in_scan = False
                try:
                    for child in step.body:
                        ctx.check_cancelled()
                        await self._wait_if_paused(ctx)
                        await self._execute_block([child], ctx)
                        if ctx.action_in_scan:
                            # Zero-Stale Protection: exit scan immediately after any action
                            break
                finally:
                    ctx.is_scanning = prev_scanning
                    ctx.invalidate_screen()
                continue

            if isinstance(step, IfStep):
                cond_ok = await self._eval_condition(step.condition, ctx)
                if step.negated:
                    cond_ok = not cond_ok
                if cond_ok:
                    await self._execute_block(step.body, ctx)
                continue

            if isinstance(step, BreakStep):
                raise _BreakSignal()

            if isinstance(step, ContinueStep):
                raise _ContinueSignal()

            if isinstance(step, CommandStep):
                ok = await self._execute_command(step.command, ctx)
                ctx.last_command_ok = bool(ok)

    # ---------------- Conditions ----------------

    @staticmethod
    def _parse_region(cmd: CommandCall) -> str | tuple[int, int, int, int]:
        reg = cmd.kwargs.get("region", "auto")
        if isinstance(reg, tuple) and len(reg) == 4:
            return (int(reg[0]), int(reg[1]), int(reg[2]), int(reg[3]))
        return str(reg).lower()

    async def _eval_condition(self, cmd: CommandCall, ctx: WorkflowExecutionContext) -> bool:
        name = cmd.name
        if name == "exists":
            img_name = str(cmd.args[0]) if cmd.args else str(cmd.kwargs.get("image", ""))
            region = self._parse_region(cmd)
            percent = float(cmd.kwargs.get("percent", 0.9))
            screen = await self._capture(ctx, force_fresh=not ctx.is_scanning)
            if screen is None:
                return False
            res = self.matcher.match(
                screen,
                img_name,
                region=region,
                percent=percent,
                workflow_ctx=ctx.workflow_name,
                profile_key=ctx.run.profile_name,
                random_click=False,
                screen_gray=ctx.current_gray,
            )
            if res is None:
                return False
            cx, cy, _ = res

            # buy_offset check (Shop Daily Energy active green button verification)
            buy_offset = cmd.kwargs.get("buy_offset")
            if isinstance(buy_offset, tuple) and len(buy_offset) == 2:
                bx = cx + int(buy_offset[0])
                by = cy + int(buy_offset[1])
                if not is_buy_button_active(screen, bx, by):
                    return False

            # Special double-verify for Arena `notauto` spinning button
            if img_name.lower() == "notauto":
                v_thresh = max(percent, 0.90)
                for delay_s in (0.85, 0.95):
                    await self._sleep(ctx, delay_s)
                    v_screen = await adb_client.capture_screen_bgr(ctx.run.serial)
                    if v_screen is None:
                        return False
                    v_res = self.matcher.match(
                        v_screen, img_name, region=region, percent=v_thresh,
                        workflow_ctx=ctx.workflow_name, profile_key=ctx.run.profile_name,
                    )
                    if v_res is None:
                        return False
                    cx, cy, _ = v_res
            elif img_name.lower() in ("taptoretry", "defeat", "cancel"):
                ctx.arena_need_refresh = True
                ctx.run.counters["arena_lost"] = 1

            ctx.last_found = (cx, cy)
            return True

        if name == "has_badge":
            if len(cmd.args) == 1 and isinstance(cmd.args[0], tuple) and len(cmd.args[0]) == 4:
                x1, y1, x2, y2 = (int(v) for v in cmd.args[0])
            else:
                x1, y1, x2, y2 = (int(cmd.args[0]), int(cmd.args[1]), int(cmd.args[2]), int(cmd.args[3]))
            min_px = int(cmd.kwargs.get("min_pixels", 25))
            screen = await self._capture(ctx, force_fresh=not ctx.is_scanning)
            return has_orange_badge(screen, x1, y1, x2, y2, min_px)

        if name == "daily_done":
            task_key = str(cmd.args[0]) if cmd.args else str(cmd.kwargs.get("task", ""))
            reset_hour = int(cmd.kwargs.get("reset_hour", 17))
            return self.daily_history.is_task_done(ctx.run.profile_name, task_key, reset_hour)

        if name == "prev_ok":
            return ctx.last_command_ok

        if name == "is_screen":
            target = str(cmd.args[0]) if cmd.args else str(cmd.kwargs.get("screen", ""))
            screen = await self._capture(ctx, force_fresh=True)
            detected = self.screen_detector.detect_screen(screen)
            return detected.lower() == target.strip().lower()

        if name == "var_true":
            var_name = str(cmd.args[0]) if cmd.args else str(cmd.kwargs.get("name", ""))
            return int(ctx.run.counters.get(var_name, 0)) != 0

        if name == "ai_check":
            question = str(cmd.args[0]) if cmd.args else str(cmd.kwargs.get("question", ""))
            return await self._exec_ai_check(question, ctx)

        return False

    # ---------------- Commands ----------------

    async def _execute_command(self, cmd: CommandCall, ctx: WorkflowExecutionContext) -> bool:
        name = cmd.name
        if name in ("click", "click_image"):
            return await self._cmd_click(cmd, ctx)
        if name == "until_click":
            return await self._cmd_until_click(cmd, ctx)
        if name == "tap":
            return await self._cmd_tap(cmd, ctx)
        if name in ("wait", "sleep", "random_wait", "rand_wait"):
            return await self._cmd_wait(cmd, ctx)
        if name == "status":
            msg = ctx.format_text(str(cmd.args[0]) if cmd.args else "")
            ctx.has_custom_status = True
            ctx.run.status = msg
            return True
        if name in ("log", "print"):
            msg = ctx.format_text(str(cmd.args[0]) if cmd.args else "")
            ctx.run.add_log("INFO", msg)
            return True
        if name in ("inc", "count"):
            var = str(cmd.args[0]) if cmd.args else str(cmd.kwargs.get("var", ""))
            delta = int(cmd.args[1]) if len(cmd.args) > 1 else int(cmd.kwargs.get("by", 1))
            if var:
                ctx.run.counters[var] = ctx.run.counters.get(var, 0) + delta
            return True
        if name in ("set_var", "var", "let"):
            var = str(cmd.args[0]) if cmd.args else str(cmd.kwargs.get("name", ""))
            val = int(cmd.args[1]) if len(cmd.args) > 1 else int(cmd.kwargs.get("value", 0))
            if var:
                ctx.run.counters[var] = val
            return True
        if name == "swipe":
            return await self._cmd_swipe(cmd, ctx)
        if name in ("key", "press_key"):
            k = cmd.args[0] if cmd.args else cmd.kwargs.get("key", "back")
            await adb_client.key_event(ctx.run.serial, k)
            if ctx.is_scanning:
                ctx.action_in_scan = True
            ctx.invalidate_screen()
            await self._sleep(ctx, float(cmd.kwargs.get("wait", 0)))
            return True
        if name in ("text", "input"):
            txt = str(cmd.args[0]) if cmd.args else str(cmd.kwargs.get("text", ""))
            await adb_client.input_text(ctx.run.serial, txt)
            if ctx.is_scanning:
                ctx.action_in_scan = True
            ctx.invalidate_screen()
            await self._sleep(ctx, float(cmd.kwargs.get("wait", 0)))
            return True
        if name in ("restart_app", "relaunch_app"):
            pkg = str(cmd.args[0]) if cmd.args else str(cmd.kwargs.get("package", ""))
            await adb_client.restart_app(ctx.run.serial, pkg)
            ctx.invalidate_screen()
            await self._sleep(ctx, float(cmd.kwargs.get("wait", 3.0)))
            return True
        if name == "ensure_lobby":
            return await self._cmd_ensure_lobby(cmd, ctx)
        if name == "shop_confirm_buy":
            return await self._cmd_shop_confirm_buy(cmd, ctx)
        if name in ("arena_pick_opponent", "pick_arena_opponent"):
            return await self._cmd_arena_pick_opponent(cmd, ctx)
        if name == "arena_select_team":
            return await self._cmd_arena_select_team(cmd, ctx)
        if name == "arena_refresh":
            return await self._cmd_arena_refresh(cmd, ctx)
        if name == "mark_daily_done":
            return self._cmd_mark_daily_done(cmd, ctx)
        if name == "task_ok":
            t = str(cmd.args[0]).strip() if cmd.args else ""
            if t:
                ctx.run.record_task(t, True)
            return True
        if name == "task_fail":
            t = str(cmd.args[0]).strip() if cmd.args else ""
            reason = str(cmd.args[1]).strip() if len(cmd.args) > 1 else str(cmd.kwargs.get("reason", "lỗi"))
            if t:
                ctx.run.record_task(t, False, reason)
            return False
        if name == "report":
            return self._cmd_report(ctx)
        if name in ("run_workflow", "call_workflow"):
            return await self._cmd_run_workflow(cmd, ctx)
        if name in ("ai_goal", "ai_act", "ai_recover"):
            return await self._cmd_ai_goal(cmd, ctx)
        if name in ("stop", "exit"):
            msg = str(cmd.args[0]) if cmd.args else "Workflow stopped"
            raise _StopSignal(msg)
        if name in ("notify", "telegram", "discord", "mumu_macro", "run_macro", "play_macro"):
            ctx.run.add_log("INFO", f"Bỏ qua lệnh không dùng trên Linux: {name}()")
            return True
        ctx.run.add_log("WARN", f"Lệnh không hỗ trợ: {name}()")
        return False

    async def _cmd_click(self, cmd: CommandCall, ctx: WorkflowExecutionContext) -> bool:
        img_name = str(cmd.args[0]) if cmd.args else str(cmd.kwargs.get("image", ""))
        region = self._parse_region(cmd)
        percent = float(cmd.kwargs.get("percent", 0.9))
        retries = max(1, int(cmd.kwargs.get("retry", 1)))
        stop_on_fail = bool(cmd.kwargs.get("stop_on_fail", False))
        inc_var = str(cmd.kwargs.get("inc", "") or "")
        wait_sec = float(cmd.kwargs.get("wait", 0))
        then_wait = float(cmd.kwargs.get("then_wait", 0.5))
        offset = cmd.kwargs.get("offset")
        explicit_tap = cmd.kwargs.get("tap")
        then_tap = cmd.kwargs.get("then_tap")
        miss_tap = cmd.kwargs.get("miss_tap")
        random_click = bool(cmd.kwargs.get("random", True))

        screen = await self._capture(ctx, force_fresh=not ctx.is_scanning)
        if screen is None:
            return False

        match = self.matcher.match(
            screen, img_name, region=region, percent=percent,
            workflow_ctx=ctx.workflow_name, profile_key=ctx.run.profile_name,
            random_click=False, screen_gray=ctx.current_gray,
        )
        if match is None:
            if isinstance(miss_tap, tuple) and len(miss_tap) == 2:
                await self._human_tap(ctx, (int(miss_tap[0]), int(miss_tap[1])), cmd)
                ctx.invalidate_screen()
                if ctx.is_scanning:
                    ctx.action_in_scan = True
                await self._sleep(ctx, wait_sec)
            return False

        for attempt in range(1, retries + 1):
            cx, cy, _ = match
            ctx.last_found = (cx, cy)

            if isinstance(explicit_tap, tuple) and len(explicit_tap) == 2:
                target_pt = self._scale_pt((int(explicit_tap[0]), int(explicit_tap[1])), screen)
            else:
                target_pt = (cx, cy)
                if isinstance(offset, tuple) and len(offset) == 2:
                    dx, dy = self._scale_pt((int(offset[0]), int(offset[1])), screen)
                    target_pt = (target_pt[0] + dx, target_pt[1] + dy)

            await self._human_tap(ctx, target_pt, cmd, already_screen_coords=True, default_jitter=4 if random_click else 0)

            if isinstance(then_tap, tuple) and len(then_tap) == 2:
                await self._sleep(ctx, then_wait)
                await self._human_tap(ctx, (int(then_tap[0]), int(then_tap[1])), cmd)

            ctx.invalidate_screen()
            if ctx.is_scanning:
                ctx.action_in_scan = True
            await self._sleep(ctx, wait_sec)

            # Verify disappearance when retry > 1 (e.g., SecretShop buy confirmation)
            if retries == 1:
                if inc_var:
                    ctx.run.counters[inc_var] = ctx.run.counters.get(inc_var, 0) + 1
                    ctx.run.add_log("INFO", f"Mua thành công '{img_name}' ({inc_var}={ctx.run.counters[inc_var]})")
                return True

            verify_screen = await self._capture(ctx, force_fresh=True)
            still_there = self.matcher.match(
                verify_screen, img_name, region=region, percent=percent,
                workflow_ctx=ctx.workflow_name, profile_key=ctx.run.profile_name,
            )
            if still_there is None:
                if inc_var:
                    ctx.run.counters[inc_var] = ctx.run.counters.get(inc_var, 0) + 1
                    ctx.run.add_log("INFO", f"Mua thành công '{img_name}' ({inc_var}={ctx.run.counters[inc_var]})")
                return True

            match = still_there
            screen = verify_screen
            ctx.run.add_log("WARN", f"Thử lại click '{img_name}' ({attempt}/{retries})...")

        if stop_on_fail:
            raise _StopSignal(f"Không thể mua/click '{img_name}' sau {retries} lần (dừng an toàn bảo vệ tài nguyên)")
        return False

    async def _cmd_until_click(self, cmd: CommandCall, ctx: WorkflowExecutionContext) -> bool:
        img_name = str(cmd.args[0]) if cmd.args else str(cmd.kwargs.get("image", ""))
        region = self._parse_region(cmd)
        percent = float(cmd.kwargs.get("percent", 0.9))
        miss_tap = cmd.kwargs.get("miss_tap")
        miss_wait = float(cmd.kwargs.get("miss_wait", 1.0))
        wait_sec = float(cmd.kwargs.get("wait", 0))
        timeout = float(cmd.kwargs.get("timeout", 0))
        start_t = time.monotonic()

        while True:
            ctx.check_cancelled()
            await self._wait_if_paused(ctx)
            screen = await self._capture(ctx, force_fresh=True)
            match = self.matcher.match(
                screen, img_name, region=region, percent=percent,
                workflow_ctx=ctx.workflow_name, profile_key=ctx.run.profile_name,
            )
            if match is not None:
                await self._human_tap(ctx, (match[0], match[1]), cmd, already_screen_coords=True)
                ctx.invalidate_screen()
                if ctx.is_scanning:
                    ctx.action_in_scan = True
                await self._sleep(ctx, wait_sec)
                return True

            if timeout > 0 and (time.monotonic() - start_t) >= timeout:
                return False

            if isinstance(miss_tap, tuple) and len(miss_tap) == 2:
                await self._human_tap(ctx, (int(miss_tap[0]), int(miss_tap[1])), cmd)
                ctx.invalidate_screen()
                await self._sleep(ctx, max(0.3, miss_wait))
            else:
                await self._sleep(ctx, max(0.5, miss_wait))

    async def _cmd_tap(self, cmd: CommandCall, ctx: WorkflowExecutionContext) -> bool:
        already_screen = False
        if len(cmd.args) >= 2 and isinstance(cmd.args[0], (int, float)) and isinstance(cmd.args[1], (int, float)):
            pt = (int(cmd.args[0]), int(cmd.args[1]))
        elif len(cmd.args) == 1 and isinstance(cmd.args[0], tuple) and len(cmd.args[0]) == 2:
            pt = (int(cmd.args[0][0]), int(cmd.args[0][1]))
        elif ctx.last_found is not None:
            pt = ctx.last_found
            already_screen = True
        else:
            return False

        offset = cmd.kwargs.get("offset")
        if isinstance(offset, tuple) and len(offset) == 2:
            if already_screen:
                dx, dy = self._scale_pt((int(offset[0]), int(offset[1])), ctx.current_screen)
                pt = (pt[0] + dx, pt[1] + dy)
            else:
                pt = (pt[0] + int(offset[0]), pt[1] + int(offset[1]))

        expect_screen = str(cmd.kwargs.get("expect_screen", "") or "").strip()
        if expect_screen:
            return await self._verified_tap(pt, expect_screen, cmd, ctx)

        await self._human_tap(ctx, pt, cmd, already_screen_coords=already_screen)
        then_tap = cmd.kwargs.get("then_tap")
        if isinstance(then_tap, tuple) and len(then_tap) == 2:
            await self._sleep(ctx, float(cmd.kwargs.get("then_wait", 0.5)))
            await self._human_tap(ctx, (int(then_tap[0]), int(then_tap[1])), cmd)
        if ctx.is_scanning:
            ctx.action_in_scan = True
        ctx.invalidate_screen()
        await self._sleep(ctx, float(cmd.kwargs.get("wait", 0)))
        return True

    async def _poll_screen(
        self,
        ctx: WorkflowExecutionContext,
        target: str,
        alt_target: Optional[str],
        wait_sec: float,
    ) -> str:
        deadline = time.monotonic() + max(0.4, wait_sec)
        last = "Unknown"
        while True:
            ctx.check_cancelled()
            screen = await self._capture(ctx, force_fresh=True)
            last = self.screen_detector.detect_screen(screen)
            if last.lower() == target.lower() or (alt_target and last.lower() == alt_target.lower()):
                return last
            if time.monotonic() >= deadline:
                return last
            await self._sleep(ctx, 0.45)

    async def _verified_tap(
        self,
        base_pt: tuple[int, int],
        expect_screen: str,
        cmd: CommandCall,
        ctx: WorkflowExecutionContext,
    ) -> bool:
        retries = max(1, min(6, int(cmd.kwargs.get("retries", 3))))
        via_quickmenu = bool(cmd.kwargs.get("via_quickmenu", False))
        wait_sec = max(0.0, float(cmd.kwargs.get("wait", 1.5)))

        screen = await self._capture(ctx, force_fresh=True)
        current = self.screen_detector.detect_screen(screen)
        if current.lower() == expect_screen.lower():
            ctx.invalidate_screen()
            return True

        for _ in range(retries):
            ctx.check_cancelled()
            if via_quickmenu and expect_screen.lower() != "quickmenu" and current.lower() != "quickmenu":
                for _ in range(2):
                    if current.lower() in ("quickmenu", expect_screen.lower()):
                        break
                    await self._human_tap(ctx, (1552, 38), cmd, default_jitter=3)
                    current = await self._poll_screen(ctx, "QuickMenu", expect_screen, min(1.8, max(0.9, wait_sec)))
                if current.lower() == expect_screen.lower():
                    ctx.invalidate_screen()
                    return True
                if current.lower() != "quickmenu":
                    continue

            await self._human_tap(ctx, base_pt, cmd, default_jitter=4)
            current = await self._poll_screen(ctx, expect_screen, None, wait_sec)
            if current.lower() == expect_screen.lower():
                if ctx.is_scanning:
                    ctx.action_in_scan = True
                ctx.invalidate_screen()
                return True
        return False

    async def _cmd_wait(self, cmd: CommandCall, ctx: WorkflowExecutionContext) -> bool:
        if len(cmd.args) >= 2:
            lo, hi = float(cmd.args[0]), float(cmd.args[1])
            if hi < lo:
                lo, hi = hi, lo
            sec = random.uniform(lo, hi)
        elif len(cmd.args) == 1:
            sec = float(cmd.args[0])
        else:
            sec = float(cmd.kwargs.get("seconds", 1.0))
        await self._sleep(ctx, sec)
        return True

    async def _cmd_swipe(self, cmd: CommandCall, ctx: WorkflowExecutionContext) -> bool:
        if len(cmd.args) >= 4:
            p1 = (int(cmd.args[0]), int(cmd.args[1]))
            p2 = (int(cmd.args[2]), int(cmd.args[3]))
        elif len(cmd.args) >= 2 and isinstance(cmd.args[0], tuple) and isinstance(cmd.args[1], tuple):
            p1 = (int(cmd.args[0][0]), int(cmd.args[0][1]))
            p2 = (int(cmd.args[1][0]), int(cmd.args[1][1]))
        else:
            return False
        dur = int(cmd.kwargs.get("duration", cmd.kwargs.get("speed", 300)))
        sp1 = self._jitter_pt(self._scale_pt(p1, ctx.current_screen), cmd, default_jitter=4)
        sp2 = self._jitter_pt(self._scale_pt(p2, ctx.current_screen), cmd, default_jitter=4)
        await adb_client.swipe(ctx.run.serial, sp1[0], sp1[1], sp2[0], sp2[1], dur)
        if ctx.is_scanning:
            ctx.action_in_scan = True
        ctx.invalidate_screen()
        await self._sleep(ctx, float(cmd.kwargs.get("wait", 0)))
        return True

    async def _cmd_ensure_lobby(self, cmd: CommandCall, ctx: WorkflowExecutionContext) -> bool:
        max_attempts = max(1, min(10, int(cmd.kwargs.get("max_attempts", 5))))
        wait_sec = max(0.0, float(cmd.kwargs.get("wait", 1.2)))
        screen = await self._capture(ctx, force_fresh=True)
        current = self.screen_detector.detect_screen(screen)
        if current == "Lobby":
            return True

        for attempt in range(1, max_attempts + 1):
            ctx.check_cancelled()
            await self._wait_if_paused(ctx)
            if current == "QuickMenu":
                ctx.run.status = "DailyAuto: Đóng Quick Menu về sảnh Lobby..."
                await self._human_tap(ctx, (1408, 738))
                await self._sleep(ctx, max(wait_sec, 2.0))
            elif current == "ProfileCard":
                await self._human_tap(ctx, (45, 45))
                await self._sleep(ctx, wait_sec)
            elif current != "Unknown":
                ctx.run.status = f"DailyAuto: Đang ở {current}, quay về sảnh Lobby..."
                await self._human_tap(ctx, (1552, 38))
                await self._sleep(ctx, wait_sec)
                mid = self.screen_detector.detect_screen(await self._capture(ctx, force_fresh=True))
                if mid == "QuickMenu":
                    await self._human_tap(ctx, (1408, 738))
                    await self._sleep(ctx, max(wait_sec, 2.0))
                else:
                    await self._human_tap(ctx, (45, 45))
                    await self._sleep(ctx, wait_sec)
            else:
                if attempt in (2, 4):
                    await self._human_tap(ctx, (1552, 38))
                    await self._sleep(ctx, max(wait_sec, 1.5))
                    ms = self.screen_detector.detect_screen(await self._capture(ctx, force_fresh=True))
                    if ms == "Lobby":
                        return True
                    if ms == "QuickMenu":
                        await self._human_tap(ctx, (1408, 738))
                        await self._sleep(ctx, max(wait_sec, 2.0))
                    elif ms != "Unknown":
                        current = ms
                        continue
                elif attempt == 3:
                    await self._human_tap(ctx, (45, 45))
                    await self._sleep(ctx, wait_sec)
                else:
                    ctx.run.status = f"DailyAuto: Đóng popup mở đầu ({attempt}/{max_attempts})..."
                    pt = STARTUP_POPUP_CLOSE_TARGETS[(attempt - 1) % len(STARTUP_POPUP_CLOSE_TARGETS)]
                    await self._human_tap(ctx, pt)
                    await self._sleep(ctx, wait_sec)

            current = self.screen_detector.detect_screen(await self._capture(ctx, force_fresh=True))
            if current == "Lobby":
                return True

        ctx.run.add_log("WARN", f"ensure_lobby: chưa vào được Lobby (màn hình: {current})")
        return False

    async def _cmd_shop_confirm_buy(self, cmd: CommandCall, ctx: WorkflowExecutionContext) -> bool:
        click_max = bool(cmd.kwargs.get("max", False))
        wait_sec = max(0.0, float(cmd.kwargs.get("wait", 1.5)))
        screen = await self._capture(ctx, force_fresh=True)
        if screen is None:
            return False
        detected = self.screen_detector.detect_screen(screen)
        if detected == "Shop" and wait_sec > 0:
            await self._sleep(ctx, 0.8)
            screen = await self._capture(ctx, force_fresh=True)
            if screen is None:
                return False
            detected = self.screen_detector.detect_screen(screen)

        if detected in ("Shop", "Lobby", "QuickMenu"):
            return False

        buy_pt = find_modal_green_buy_button(screen)
        if buy_pt is None:
            await self._human_tap(ctx, (800, 860), cmd)
            await self._sleep(ctx, min(wait_sec, 1.2))
            ctx.invalidate_screen()
            return True

        norm_y = buy_pt[1] * 900.0 / max(1, screen.shape[0])
        if click_max and norm_y >= 690.0:
            await self._human_tap(ctx, (1135, 588), cmd)
            await self._sleep(ctx, 0.6)

        await self._human_tap(ctx, buy_pt, cmd, already_screen_coords=True)
        await self._sleep(ctx, wait_sec)
        ctx.invalidate_screen()

        after = self.screen_detector.detect_screen(await self._capture(ctx, force_fresh=True))
        if after == "Shop":
            return True

        await self._human_tap(ctx, (800, 860), cmd)
        await self._sleep(ctx, min(wait_sec, 1.2))
        ctx.invalidate_screen()
        after_toast = self.screen_detector.detect_screen(await self._capture(ctx, force_fresh=True))
        if after_toast == "Shop":
            return True

        await self._human_tap(ctx, (485, 635), cmd)
        await self._human_tap(ctx, (665, 635), cmd)
        await self._sleep(ctx, 1.0)
        ctx.invalidate_screen()
        return False

    # ---------------- Arena Commands ----------------

    async def _try_arena_refresh(
        self,
        cmd: CommandCall,
        ctx: WorkflowExecutionContext,
        refresh_tap: tuple[int, int],
        reason: str,
        current_screen: Optional[np.ndarray],
    ) -> bool:
        cfg = self.arena_rules.get_config()
        max_ref = int(cmd.kwargs.get("max_refreshes", cfg.get("MaxRefreshesPerRun", 10)))
        only_free = bool(cmd.kwargs.get("only_free_refresh", cfg.get("OnlyFreeRefresh", True)))

        if max_ref > 0 and ctx.arena_refresh_count >= max_ref:
            ctx.run.counters["arena_stopped_save_gold"] = 1
            raise _StopSignal(f"Đã đạt giới hạn {max_ref} lần làm mới Arena -> Dừng an toàn.")

        if only_free:
            screen = current_screen if current_screen is not None else await self._capture(ctx, force_fresh=True)
            is_free, score = self.arena.is_free_refresh_available(screen)
            if not is_free:
                ctx.run.counters["arena_stopped_save_gold"] = 1
                raise _StopSignal(f"Hết lượt Refresh Free (score={score:.2f}) -> Dừng an toàn tránh tốn Gold.")

        ctx.arena_refresh_count += 1
        ctx.run.counters["arena_refreshes"] = ctx.arena_refresh_count
        ctx.run.status = f"Arena: Đổi đối thủ ({ctx.arena_refresh_count}/{max_ref})..."
        ctx.run.add_log("INFO", f"[Arena] {reason} -> Refresh #{ctx.arena_refresh_count}")

        await self._human_tap(ctx, refresh_tap, cmd)
        await self._sleep(ctx, 1.4)
        confirm_screen = await self._capture(ctx, force_fresh=True)
        confirm = self.matcher.match(confirm_screen, "confirm", region="auto", percent=0.75, workflow_ctx="Arena")
        if confirm is not None:
            await self._human_tap(ctx, (confirm[0], confirm[1]), cmd, already_screen_coords=True)
            await self._sleep(ctx, 1.5)
        ctx.arena_need_refresh = False
        ctx.run.counters["arena_lost"] = 0
        ctx.invalidate_screen()
        return True

    async def _cmd_arena_pick_opponent(self, cmd: CommandCall, ctx: WorkflowExecutionContext) -> bool:
        strategy = str(cmd.args[0]) if cmd.args else str(cmd.kwargs.get("strategy", "weakest"))
        auto_challenge = bool(cmd.kwargs.get("challenge", True))
        select_wait = float(cmd.kwargs.get("select_wait", 0.8))
        timeout_sec = float(cmd.kwargs.get("timeout", 15.0))
        refresh_if_lost = bool(cmd.kwargs.get("refresh_if_lost", True))
        ct = cmd.kwargs.get("challenge_tap")
        custom_challenge = (int(ct[0]), int(ct[1])) if isinstance(ct, tuple) and len(ct) == 2 else None
        rt = cmd.kwargs.get("refresh_tap")
        custom_refresh = (int(rt[0]), int(rt[1])) if isinstance(rt, tuple) and len(rt) == 2 else None

        start_t = time.monotonic()
        screen = await self._capture(ctx, force_fresh=False)
        while (screen is None or not self.arena.is_arena_lobby(screen)) and (time.monotonic() - start_t) < timeout_sec:
            await self._sleep(ctx, 0.8)
            screen = await self._capture(ctx, force_fresh=True)
        if screen is None or not self.arena.is_arena_lobby(screen):
            return False

        refresh_pt = custom_refresh or self.arena.get_scaled_refresh_point(screen.shape[1], screen.shape[0])
        has_retry = self.matcher.match(screen, "arenaretry", region="auto", percent=0.75, workflow_ctx="Arena") is not None
        if refresh_if_lost and (ctx.arena_need_refresh or ctx.run.counters.get("arena_lost", 0) > 0 or has_retry):
            await self._try_arena_refresh(cmd, ctx, refresh_pt, "Thua trận trước / nút Retry", screen)
            screen = await self._capture(ctx, force_fresh=True)
            if screen is None:
                return False

        eval_res = self.arena.evaluate_opponents(
            screen,
            strategy=strategy,
            challenge_tap=self._scale_pt(custom_challenge, screen) if custom_challenge else None,
            profile_name=ctx.run.profile_name,
        )
        while eval_res["allSkipped"]:
            await self._try_arena_refresh(cmd, ctx, refresh_pt, "Cả 3 đối thủ bị Skip theo Meta Rule", screen)
            screen = await self._capture(ctx, force_fresh=True)
            if screen is None:
                return False
            eval_res = self.arena.evaluate_opponents(
                screen,
                strategy=strategy,
                challenge_tap=self._scale_pt(custom_challenge, screen) if custom_challenge else None,
                profile_name=ctx.run.profile_name,
            )

        if all(o.hero_count == 0 for o in eval_res["opponents"]):
            return False

        ctx.selected_arena_team_slot = eval_res["selectedTeamSlot"]
        ctx.selected_arena_rule_summary = eval_res["matchedRuleSummary"]
        ctx.run.counters["arena_team_slot"] = ctx.selected_arena_team_slot
        ctx.run.counters["arena_team_applied"] = 0
        ctx.run.add_log("INFO", f"[Arena] {eval_res['reason']}")

        await self._human_tap(ctx, eval_res["tapPoint"], cmd, already_screen_coords=True)
        await self._sleep(ctx, max(0.1, select_wait))

        if refresh_if_lost:
            check_s = await self._capture(ctx, force_fresh=True)
            if self.matcher.match(check_s, "arenaretry", region="auto", percent=0.75, workflow_ctx="Arena") is not None:
                await self._try_arena_refresh(cmd, ctx, refresh_pt, "Thẻ vừa chọn là nút Retry", check_s)
                return True

        if auto_challenge and eval_res["challengePoint"]:
            await self._human_tap(ctx, eval_res["challengePoint"], cmd, already_screen_coords=True)
            # Check for Victory Point Suspension cancel popup within 2.5s
            end_chk = time.monotonic() + 2.5
            while time.monotonic() < end_chk:
                await self._sleep(ctx, 0.5)
                chk = await self._capture(ctx, force_fresh=True)
                cancel = self.matcher.match(chk, "cancel", region="auto", percent=0.75, workflow_ctx="Arena")
                if cancel is not None:
                    ctx.arena_need_refresh = True
                    ctx.run.counters["arena_lost"] = 1
                    await self._human_tap(ctx, (cancel[0], cancel[1]), cmd, already_screen_coords=True)
                    await self._sleep(ctx, 1.0)
                    await self._try_arena_refresh(cmd, ctx, refresh_pt, "Popup Cancel (mất điểm)", None)
                    break
                if self.matcher.match(chk, "Start", region="auto", percent=0.75, workflow_ctx="Arena") is not None:
                    break

        ctx.invalidate_screen()
        if ctx.is_scanning:
            ctx.action_in_scan = True
        await self._sleep(ctx, float(cmd.kwargs.get("wait", 2.0)))
        return True

    async def _cmd_arena_select_team(self, cmd: CommandCall, ctx: WorkflowExecutionContext) -> bool:
        explicit = int(cmd.args[0]) if cmd.args and isinstance(cmd.args[0], (int, float)) else int(cmd.kwargs.get("team", 0))
        target = explicit if explicit > 0 else ctx.selected_arena_team_slot
        if target <= 0 and ctx.run.counters.get("arena_team_applied", 0) == 0:
            cfg = self.arena_rules.get_config()
            if cfg.get("Enabled") and 1 <= int(cfg.get("DefaultTeamSlot", 0)) <= 9:
                target = int(cfg["DefaultTeamSlot"])
        if not (1 <= target <= 9):
            return True

        saved_last = ctx.last_found
        try:
            screen = await self._capture(ctx, force_fresh=True)
            if screen is None:
                return False
            if self.arena.detect_active_team_slot(screen) == target:
                ctx.selected_arena_team_slot = 0
                ctx.run.counters["arena_team_applied"] = 1
                return True
            pt = self.arena.get_scaled_team_slot_point(target, screen.shape[1], screen.shape[0])
            ctx.run.status = f"Arena: Chọn Team {target}..."
            wait_sec = float(cmd.kwargs.get("wait", 0.7))
            for _ in range(2):
                await self._human_tap(ctx, pt, cmd, already_screen_coords=True, default_jitter=3)
                await self._sleep(ctx, wait_sec)
                v = await self._capture(ctx, force_fresh=True)
                if self.arena.detect_active_team_slot(v) == target:
                    break
            ctx.selected_arena_team_slot = 0
            ctx.run.counters["arena_team_applied"] = 1
            return True
        finally:
            ctx.last_found = saved_last

    async def _cmd_arena_refresh(self, cmd: CommandCall, ctx: WorkflowExecutionContext) -> bool:
        rt = cmd.kwargs.get("refresh_tap") or cmd.kwargs.get("tap")
        if isinstance(rt, tuple) and len(rt) == 2:
            pt = (int(rt[0]), int(rt[1]))
        else:
            pt = (1114, 142)
        await self._try_arena_refresh(cmd, ctx, pt, "Lệnh arena_refresh", ctx.current_screen)
        if ctx.is_scanning:
            ctx.action_in_scan = True
        await self._sleep(ctx, float(cmd.kwargs.get("wait", 1.0)))
        return True

    # ---------------- Daily / Sub-Workflow / Report ----------------

    def _cmd_mark_daily_done(self, cmd: CommandCall, ctx: WorkflowExecutionContext) -> bool:
        task_key = str(cmd.args[0]).strip() if cmd.args else str(cmd.kwargs.get("task", "")).strip()
        if not task_key:
            return False
        reset_hour = int(cmd.kwargs.get("reset_hour", 17))
        if bool(cmd.kwargs.get("if_prev_ok", False)) and not ctx.last_command_ok:
            return False
        if_task_ok = str(cmd.kwargs.get("if_task_ok", "") or "").strip()
        if if_task_ok:
            matched = next((t for t in ctx.run.task_outcomes if t["name"].lower() == if_task_ok.lower()), None)
            if not matched or not matched["succeeded"]:
                return False
        note = str(cmd.kwargs.get("note", "") or "")
        self.daily_history.mark_task_done(ctx.run.profile_name, task_key, reset_hour, note)
        ctx.run.add_log("INFO", f"[DailyHistory] Đã lưu '{task_key}' (reset {reset_hour:02d}:00)")
        return True

    def _cmd_report(self, ctx: WorkflowExecutionContext) -> bool:
        ok = [t["name"] for t in ctx.run.task_outcomes if t["succeeded"]]
        fail = [
            f"{t['name']}: {t['reason']}" if t.get("reason") else t["name"]
            for t in ctx.run.task_outcomes
            if not t["succeeded"]
        ]
        ctx.has_custom_status = True
        ctx.has_report_status = True
        if not fail:
            ctx.run.status = f"✅ {ctx.workflow_name} xong: {len(ok)} việc OK"
            ctx.run.add_log("INFO", f"Báo cáo: ✅ {', '.join(ok) if ok else '(trống)'}")
        else:
            ctx.run.status = f"⚠ {ctx.workflow_name}: {len(fail)} việc lỗi — {'; '.join(fail)}"
            ctx.run.add_log("WARN", f"Báo cáo: ✅ {', '.join(ok)} | ❌ {'; '.join(fail)}")
        return True

    async def _cmd_run_workflow(self, cmd: CommandCall, ctx: WorkflowExecutionContext) -> bool:
        sub_name = str(cmd.args[0]).strip() if cmd.args else str(cmd.kwargs.get("workflow", "")).strip()
        stop_as_break = bool(cmd.kwargs.get("stop_as_break", True))
        max_minutes = float(cmd.kwargs.get("max_minutes", 0))
        source = self.workflows.read_workflow(sub_name)
        steps = parse_workflow(source)
        sub_deadline = (time.monotonic() + max_minutes * 60.0) if max_minutes > 0 else ctx.deadline
        sub_ctx = WorkflowExecutionContext(ctx.run, sub_name, ctx.stop_event, ctx.pause_event, deadline=sub_deadline)
        try:
            await self._execute_block(steps, sub_ctx)
            return True
        except _StopSignal as sig:
            if stop_as_break and not ctx.stop_event.is_set():
                ctx.run.add_log("INFO", f"Sub-workflow '{sub_name}' kết thúc: {sig.reason}")
                return True
            raise

    # ---------------- Optional Vision AI + Safe OpenCV Fallbacks ----------------

    async def _exec_ai_check(self, question: str, ctx: WorkflowExecutionContext) -> bool:
        screen = await self._capture(ctx, force_fresh=True)
        # Fast OpenCV fallback for the Arena 0/5 flag question
        if "0/5" in question:
            if self.screen_detector.is_arena_flags_zero(screen):
                return True

        cfg = self.settings.get(redact_key=False)
        if not cfg.get("enableVisionAi") or not cfg.get("visionApiBaseUrl") or not cfg.get("visionModel"):
            return False

        return await self._call_vision_yes_no(screen, question, cfg)

    async def _cmd_ai_goal(self, cmd: CommandCall, ctx: WorkflowExecutionContext) -> bool:
        goal = str(cmd.args[0]) if cmd.args else ""
        cfg = self.settings.get(redact_key=False)
        if not cfg.get("enableVisionAi") or not cfg.get("visionApiBaseUrl") or not cfg.get("visionModel"):
            # Safe OpenCV fallback for common DailyAuto steps when Vision AI is disabled
            low = goal.lower()
            if "mailbox" in low:
                # Receive All already tapped; tap confirm + dismiss toast + back to Lobby
                await self._human_tap(ctx, (930, 620))
                await self._sleep(ctx, 1.2)
                await self._human_tap(ctx, (800, 860))
                await self._sleep(ctx, 1.0)
                await self._human_tap(ctx, (45, 45))
                await self._sleep(ctx, 1.5)
                ctx.run.add_log("INFO", "Mail: chạy bước OpenCV dự phòng (Vision AI đang tắt)")
                return True
            if "rookie arena" in low:
                await self._human_tap(ctx, (800, 860))
                await self._sleep(ctx, 1.0)
                await self._human_tap(ctx, (600, 754))
                await self._sleep(ctx, 2.0)
                return True
            ctx.run.add_log("INFO", "Bỏ qua bước AI (Vision AI đang tắt trong Cài đặt)")
            return False

        # Vision AI loop when explicitly enabled by user
        max_steps = max(1, min(12, int(cmd.kwargs.get("max_steps", 8))))
        wait_sec = float(cmd.kwargs.get("wait", 1.2))
        for _ in range(max_steps):
            ctx.check_cancelled()
            screen = await self._capture(ctx, force_fresh=True)
            if not is_screen_valid(screen):
                await self._sleep(ctx, 1.0)
                continue
            decision = await self._call_vision_action(screen, goal, cfg)
            if not decision:
                return False
            act = str(decision.get("action", "")).lower()
            if act == "done":
                return True
            if act == "tap" and "x" in decision and "y" in decision:
                await self._human_tap(ctx, (int(decision["x"]), int(decision["y"])))
                ctx.invalidate_screen()
            await self._sleep(ctx, wait_sec)
        return False

    async def _call_vision_yes_no(self, screen: Optional[np.ndarray], question: str, cfg: dict[str, Any]) -> bool:
        if screen is None:
            return False
        ok, buf = cv2.imencode(".jpg", screen, [cv2.IMWRITE_JPEG_QUALITY, 80])
        if not ok:
            return False
        b64 = base64.b64encode(buf.tobytes()).decode("ascii")
        url = cfg["visionApiBaseUrl"].rstrip("/") + "/chat/completions"
        headers = {"Content-Type": "application/json"}
        if cfg.get("visionApiKey"):
            headers["Authorization"] = f"Bearer {cfg['visionApiKey']}"
        payload = {
            "model": cfg["visionModel"],
            "temperature": 0,
            "max_tokens": 60,
            "messages": [
                {
                    "role": "user",
                    "content": [
                        {"type": "text", "text": f"{question}\nReply ONLY JSON: {{\"answer\": true|false}}"},
                        {"type": "image_url", "image_url": {"url": f"data:image/jpeg;base64,{b64}"}},
                    ],
                }
            ],
        }
        try:
            async with httpx.AsyncClient(timeout=float(cfg.get("visionTimeoutSec", 25))) as client:
                r = await client.post(url, headers=headers, json=payload)
                r.raise_for_status()
                content = r.json()["choices"][0]["message"]["content"]
                m = re.search(r"\{.*\}", content, re.DOTALL)
                if m:
                    return bool(json.loads(m.group(0)).get("answer", False))
        except Exception:
            pass
        return False

    async def _call_vision_action(self, screen: Optional[np.ndarray], goal: str, cfg: dict[str, Any]) -> Optional[dict[str, Any]]:
        if screen is None:
            return None
        ok, buf = cv2.imencode(".jpg", screen, [cv2.IMWRITE_JPEG_QUALITY, 80])
        if not ok:
            return None
        b64 = base64.b64encode(buf.tobytes()).decode("ascii")
        url = cfg["visionApiBaseUrl"].rstrip("/") + "/chat/completions"
        headers = {"Content-Type": "application/json"}
        if cfg.get("visionApiKey"):
            headers["Authorization"] = f"Bearer {cfg['visionApiKey']}"
        prompt = (
            f"Screen is 1600x900 Epic Seven. Goal: {goal}\n"
            'Reply ONLY JSON: {"action":"tap","x":int,"y":int} or {"action":"done"} or {"action":"wait"}.'
        )
        payload = {
            "model": cfg["visionModel"],
            "temperature": 0,
            "max_tokens": 120,
            "messages": [
                {
                    "role": "user",
                    "content": [
                        {"type": "text", "text": prompt},
                        {"type": "image_url", "image_url": {"url": f"data:image/jpeg;base64,{b64}"}},
                    ],
                }
            ],
        }
        try:
            async with httpx.AsyncClient(timeout=float(cfg.get("visionTimeoutSec", 25))) as client:
                r = await client.post(url, headers=headers, json=payload)
                r.raise_for_status()
                content = r.json()["choices"][0]["message"]["content"]
                m = re.search(r"\{.*\}", content, re.DOTALL)
                if m:
                    return json.loads(m.group(0))
        except Exception:
            pass
        return None
