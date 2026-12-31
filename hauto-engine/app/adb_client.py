"""Fast async ADB client using raw framebuffer capture and human-like input."""

from __future__ import annotations

import asyncio
import os
import random
import re
import struct
from typing import Optional

import cv2
import numpy as np

ADB_HOST = os.environ.get("ADB_HOST", "127.0.0.1")
ADB_PORT = os.environ.get("ADB_PORT", "5037")

KEY_NAME_MAP: dict[str, int] = {
    "home": 3,
    "back": 4,
    "call": 5,
    "endcall": 6,
    "up": 19,
    "down": 20,
    "left": 21,
    "right": 22,
    "center": 23,
    "volume_up": 24,
    "volume_down": 25,
    "power": 26,
    "tab": 61,
    "space": 62,
    "enter": 66,
    "del": 67,
    "backspace": 67,
    "escape": 111,
    "esc": 111,
    "menu": 82,
    "recent": 187,
    "recents": 187,
    "app_switch": 187,
}

SERIAL_RE = re.compile(r"^[A-Za-z0-9._:@-]+$")
PKG_RE = re.compile(r"^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z0-9_]+)+$")


def validate_serial(serial: str) -> str:
    s = (serial or "").strip()
    if not s or s.startswith("-") or not SERIAL_RE.match(s):
        raise ValueError(f"Invalid ADB serial: {serial!r}")
    return s


def _adb_base_cmd(serial: Optional[str] = None) -> list[str]:
    cmd = ["adb", "-H", ADB_HOST, "-P", str(ADB_PORT)]
    if serial:
        cmd.extend(["-s", validate_serial(serial)])
    return cmd


async def run_adb(
    serial: Optional[str],
    args: list[str],
    timeout: float = 15.0,
) -> tuple[int, bytes, bytes]:
    proc = await asyncio.create_subprocess_exec(
        *_adb_base_cmd(serial),
        *args,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        stdout, stderr = await asyncio.wait_for(proc.communicate(), timeout=timeout)
        return proc.returncode or 0, stdout, stderr
    except asyncio.TimeoutError:
        try:
            proc.kill()
        except ProcessLookupError:
            pass
        await proc.communicate()
        raise TimeoutError(f"ADB command timed out: {' '.join(args)}")


async def list_online_devices() -> list[dict[str, str]]:
    rc, out, _ = await run_adb(None, ["devices", "-l"], timeout=8.0)
    if rc != 0:
        return []
    devices: list[dict[str, str]] = []
    for line in out.decode("utf-8", errors="ignore").splitlines():
        line = line.strip()
        if not line or line.startswith("List of devices"):
            continue
        parts = line.split()
        if len(parts) < 2:
            continue
        serial, state = parts[0], parts[1]
        model = ""
        for tok in parts[2:]:
            if tok.startswith("model:"):
                model = tok.split(":", 1)[1]
                break
        devices.append({"serial": serial, "state": state, "model": model})
    return devices


async def capture_screen_bgr(serial: str, timeout: float = 10.0) -> Optional[np.ndarray]:
    """Capture screen via raw ADB framebuffer (fastest) with PNG fallback."""
    # 1. Try raw screencap (12-byte or 16-byte header + RGBA bytes)
    try:
        rc, data, _ = await run_adb(serial, ["exec-out", "screencap"], timeout=timeout)
        if rc == 0 and len(data) > 64:
            # Android 8+ screencap raw header: width(u32), height(u32), format(u32), [colorspace(u32)]
            w, h, fmt = struct.unpack_from("<III", data, 0)
            if 100 <= w <= 4096 and 100 <= h <= 4096:
                expected_rgba = w * h * 4
                expected_rgb = w * h * 3
                for hdr_size in (16, 12):
                    rem = len(data) - hdr_size
                    if rem >= expected_rgba and rem - expected_rgba < 64:
                        arr = np.frombuffer(data, dtype=np.uint8, count=expected_rgba, offset=hdr_size)
                        rgba = arr.reshape((h, w, 4))
                        # format 1 = RGBA_8888, format 2 = RGBX_8888, format 5 = BGRA_8888
                        if fmt == 5:
                            return cv2.cvtColor(rgba, cv2.COLOR_BGRA2BGR)
                        return cv2.cvtColor(rgba, cv2.COLOR_RGBA2BGR)
                    if rem >= expected_rgb and rem - expected_rgb < 64:
                        arr = np.frombuffer(data, dtype=np.uint8, count=expected_rgb, offset=hdr_size)
                        rgb = arr.reshape((h, w, 3))
                        return cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR)
    except Exception:
        pass

    # 2. Fallback: PNG screencap
    try:
        rc, png_bytes, _ = await run_adb(serial, ["exec-out", "screencap", "-p"], timeout=timeout)
        if rc == 0 and len(png_bytes) > 64:
            buf = np.frombuffer(png_bytes, dtype=np.uint8)
            img = cv2.imdecode(buf, cv2.IMREAD_COLOR)
            if img is not None and img.size > 0:
                return img
    except Exception:
        pass

    return None


async def tap(
    serial: str,
    x: int,
    y: int,
    human_delay: bool = True,
    min_delay_ms: int = 30,
    max_delay_ms: int = 80,
) -> None:
    if human_delay and max_delay_ms > 0:
        lo = max(0, min_delay_ms)
        hi = max(lo, max_delay_ms)
        await asyncio.sleep(random.uniform(lo, hi) / 1000.0)
    await run_adb(serial, ["shell", "input", "tap", str(int(x)), str(int(y))], timeout=10.0)


async def swipe(
    serial: str,
    x1: int,
    y1: int,
    x2: int,
    y2: int,
    duration_ms: int = 300,
) -> None:
    dur = max(50, int(duration_ms))
    await run_adb(
        serial,
        ["shell", "input", "swipe", str(int(x1)), str(int(y1)), str(int(x2)), str(int(y2)), str(dur)],
        timeout=max(10.0, dur / 1000.0 + 5.0),
    )


async def key_event(serial: str, key: str | int) -> None:
    if isinstance(key, int):
        code = key
    else:
        raw = str(key).strip().lower()
        if raw.isdigit():
            code = int(raw)
        elif raw in KEY_NAME_MAP:
            code = KEY_NAME_MAP[raw]
        else:
            raise ValueError(f"Unsupported key: {key!r}")
    await run_adb(serial, ["shell", "input", "keyevent", str(code)], timeout=10.0)


async def input_text(serial: str, text: str) -> None:
    escaped = (
        text.replace("\\", "\\\\")
        .replace(" ", "%s")
        .replace('"', '\\"')
        .replace("'", "\\'")
        .replace("&", "\\&")
        .replace(";", "\\;")
        .replace("(", "\\(")
        .replace(")", "\\)")
    )
    await run_adb(serial, ["shell", "input", "text", escaped], timeout=10.0)


async def restart_app(serial: str, package_name: str) -> None:
    pkg = package_name.strip()
    if not PKG_RE.match(pkg):
        raise ValueError(f"Invalid package name: {package_name!r}")
    await run_adb(serial, ["shell", "am", "force-stop", pkg], timeout=10.0)
    await asyncio.sleep(0.5)
    launch_cmd = (
        f"act=$(cmd package resolve-activity --brief '{pkg}' 2>/dev/null | tail -n 1); "
        f'if echo "$act" | grep -q "/"; then am start -n "$act"; '
        f"else monkey -p '{pkg}' -c android.intent.category.LAUNCHER 1; fi"
    )
    await run_adb(serial, ["shell", launch_cmd], timeout=15.0)
