"""FastAPI HTTP server for H-Auto Epic Seven OpenCV Automation Engine."""

from __future__ import annotations

from typing import Any, Optional

import cv2
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel

from . import adb_client
from .arena import ArenaEvaluator, ArenaMetaRuleStore, HeroCatalog, HeroPortraitMatcher
from .engine import WorkflowManager
from .parser import WorkflowParseError, parse_workflow
from .storage import (
    IMAGES_DIR,
    DailyHistoryStore,
    SettingsStore,
    WorkflowFileStore,
)
from .vision import ImageMatcher, ScreenStateDetector

app = FastAPI(title="H-Auto Epic Seven Engine", version="1.0.0")

workflow_store = WorkflowFileStore()
image_matcher = ImageMatcher()
screen_detector = ScreenStateDetector()
hero_catalog = HeroCatalog()
portrait_matcher = HeroPortraitMatcher(hero_catalog)
arena_rules = ArenaMetaRuleStore(hero_catalog)
arena_evaluator = ArenaEvaluator(image_matcher, portrait_matcher, arena_rules)
daily_history = DailyHistoryStore()
settings_store = SettingsStore()
manager = WorkflowManager(
    workflows=workflow_store,
    matcher=image_matcher,
    screen_detector=screen_detector,
    arena=arena_evaluator,
    arena_rules=arena_rules,
    daily_history=daily_history,
    settings=settings_store,
)


class StartRunRequest(BaseModel):
    serial: str
    workflow: str
    profileName: Optional[str] = None


class SaveWorkflowRequest(BaseModel):
    content: str


@app.get("/health")
async def health() -> dict[str, Any]:
    png_count = sum(1 for _ in IMAGES_DIR.rglob("*.png")) if IMAGES_DIR.exists() else 0
    return {
        "status": "healthy",
        "opencv": cv2.__version__,
        "workflowsCount": len(workflow_store.list_workflows()),
        "imagesCount": png_count,
        "heroesCount": len(hero_catalog.list_heroes()),
        "activeRuns": sum(1 for r in manager.list_runs() if r["state"] in ("running", "paused")),
    }


@app.get("/workflows")
async def list_workflows() -> dict[str, Any]:
    return {"success": True, "workflows": workflow_store.list_workflows()}


@app.get("/workflows/{name}")
async def get_workflow(name: str) -> dict[str, Any]:
    try:
        content = workflow_store.read_workflow(name)
        return {"success": True, "name": name, "content": content}
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail=f"Workflow not found: {name}")
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.put("/workflows/{name}")
async def save_workflow(name: str, body: SaveWorkflowRequest) -> dict[str, Any]:
    try:
        parse_workflow(body.content)
        path = workflow_store.save_workflow(name, body.content)
        return {"success": True, "name": path.stem, "sizeBytes": path.stat().st_size}
    except WorkflowParseError as exc:
        raise HTTPException(status_code=400, detail=f"Lỗi cú pháp DSL ({exc})")
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.get("/runs")
async def list_runs() -> dict[str, Any]:
    return {"success": True, "runs": manager.list_runs()}


@app.get("/runs/{serial:path}")
async def get_run(serial: str) -> dict[str, Any]:
    r = manager.get_run(serial)
    if r is None:
        return {"success": True, "run": None}
    return {"success": True, "run": r}


@app.post("/runs/start")
async def start_run(body: StartRunRequest) -> dict[str, Any]:
    try:
        run = await manager.start_run(body.serial, body.workflow, body.profileName)
        return {"success": True, "run": run}
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except (ValueError, WorkflowParseError) as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.post("/runs/stop-all")
async def stop_all_runs() -> dict[str, Any]:
    count = await manager.stop_all()
    return {"success": True, "stopped": count}


@app.post("/runs/{serial:path}/pause")
async def pause_run(serial: str) -> dict[str, Any]:
    ok = manager.pause_run(serial)
    return {"success": ok, "run": manager.get_run(serial)}


@app.post("/runs/{serial:path}/resume")
async def resume_run(serial: str) -> dict[str, Any]:
    ok = manager.resume_run(serial)
    return {"success": ok, "run": manager.get_run(serial)}


@app.post("/runs/{serial:path}/stop")
async def stop_run(serial: str) -> dict[str, Any]:
    ok = await manager.stop_run(serial)
    return {"success": ok, "run": manager.get_run(serial)}


@app.get("/daily-history")
async def get_daily_history(reset_hour: int = 17) -> dict[str, Any]:
    return {"success": True, **daily_history.get_overview(reset_hour)}


@app.delete("/daily-history")
async def clear_daily_history(task: Optional[str] = None, reset_hour: int = 17) -> dict[str, Any]:
    if task:
        removed = daily_history.clear_task_today(task, reset_hour)
    else:
        removed = daily_history.clear_all()
    return {"success": True, "removed": removed, **daily_history.get_overview(reset_hour)}


@app.get("/arena-rules")
async def get_arena_rules() -> dict[str, Any]:
    return {"success": True, "config": arena_rules.get_config()}


@app.put("/arena-rules")
async def save_arena_rules(body: dict[str, Any]) -> dict[str, Any]:
    saved = arena_rules.save_config(body)
    return {"success": True, "config": saved}


@app.get("/heroes")
async def list_heroes() -> dict[str, Any]:
    return {"success": True, "heroes": hero_catalog.list_heroes()}


@app.get("/settings")
async def get_settings() -> dict[str, Any]:
    return {"success": True, "settings": settings_store.get(redact_key=True)}


@app.put("/settings")
async def save_settings(body: dict[str, Any]) -> dict[str, Any]:
    saved = settings_store.save(body)
    return {"success": True, "settings": saved}


@app.get("/detect/{serial:path}")
async def detect_device_screen(serial: str) -> dict[str, Any]:
    """Debug/diagnostic endpoint: capture screen and classify current Epic Seven screen."""
    try:
        clean = adb_client.validate_serial(serial)
        img = await adb_client.capture_screen_bgr(clean)
        if img is None:
            raise HTTPException(status_code=502, detail="Failed to capture screen via ADB")
        screen = screen_detector.detect_screen(img)
        return {
            "success": True,
            "serial": clean,
            "width": int(img.shape[1]),
            "height": int(img.shape[0]),
            "screen": screen,
            "arenaFlagsZero": screen_detector.is_arena_flags_zero(img) if screen == "Lobby" else False,
        }
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
