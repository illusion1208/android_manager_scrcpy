"""OpenCV template matching, 2-stage pyramid search, badge detection, and Epic7 screen-state classifier."""

from __future__ import annotations

import json
import random
import threading
from pathlib import Path
from typing import Optional

import cv2
import numpy as np

from .storage import IMAGES_DIR

BASE_WIDTH = 1600
BASE_HEIGHT = 900
DEFAULT_META_PADDING = 24


def ensure_gray(img: np.ndarray) -> np.ndarray:
    if img.ndim == 2:
        return img
    if img.shape[2] == 4:
        return cv2.cvtColor(img, cv2.COLOR_BGRA2GRAY)
    return cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)


def clamp_rect(x1: int, y1: int, x2: int, y2: int, max_w: int, max_h: int) -> tuple[int, int, int, int]:
    lx = max(0, min(x1, x2))
    ty = max(0, min(y1, y2))
    rx = min(max_w, max(x1, x2))
    by = min(max_h, max(y1, y2))
    return lx, ty, rx, by


def count_notification_badge_pixels(
    screen_bgr: Optional[np.ndarray],
    x1: int,
    y1: int,
    x2: int,
    y2: int,
) -> int:
    """Exact port of WorkflowExecutionEngine.CountNotificationBadgePixels (1600x900 coords)."""
    if screen_bgr is None or screen_bgr.size == 0 or screen_bgr.ndim < 3:
        return 0
    h, w = screen_bgr.shape[:2]
    sx = w / 1600.0
    sy = h / 900.0
    lx = max(0, min(w - 1, int(round(min(x1, x2) * sx))))
    ty = max(0, min(h - 1, int(round(min(y1, y2) * sy))))
    rx = max(lx + 1, min(w, int(round(max(x1, x2) * sx))))
    by = max(ty + 1, min(h, int(round(max(y1, y2) * sy))))
    roi = screen_bgr[ty:by, lx:rx]
    b = roi[:, :, 0].astype(np.int16)
    g = roi[:, :, 1].astype(np.int16)
    r = roi[:, :, 2].astype(np.int16)
    mask = (r >= 180) & (g >= 45) & (g <= 155) & (b <= 70) & ((r - b) >= 120)
    return int(np.count_nonzero(mask))


def has_orange_badge(
    screen_bgr: Optional[np.ndarray],
    x1: int,
    y1: int,
    x2: int,
    y2: int,
    min_pixels: int = 20,
) -> bool:
    return count_notification_badge_pixels(screen_bgr, x1, y1, x2, y2) >= max(1, int(min_pixels))


def is_buy_button_active(screen_bgr: Optional[np.ndarray], x: int, y: int) -> bool:
    """Exact port of WorkflowExecutionEngine.IsBuyButtonActive."""
    if screen_bgr is None or screen_bgr.size == 0 or screen_bgr.ndim < 3:
        return False
    h, w = screen_bgr.shape[:2]
    lx = max(0, x - 20)
    rx = min(w, x + 21)
    ty = max(0, y - 15)
    by = min(h, y + 16)
    if rx <= lx or by <= ty:
        return False
    roi = screen_bgr[ty:by, lx:rx]
    b = roi[:, :, 0].astype(np.int16)
    g = roi[:, :, 1].astype(np.int16)
    r = roi[:, :, 2].astype(np.int16)
    mask = (g >= 65) & (g > r + 12) & (g > b + 12)
    return int(np.count_nonzero(mask)) >= 15


def find_modal_green_buy_button(screen_bgr: Optional[np.ndarray]) -> Optional[tuple[int, int]]:
    """Exact port of WorkflowExecutionEngine.FindModalGreenBuyButton."""
    if screen_bgr is None or screen_bgr.size == 0 or screen_bgr.ndim < 3:
        return None
    h, w = screen_bgr.shape[:2]
    sx = w / 1600.0
    sy = h / 900.0
    x1 = max(0, min(w - 1, int(round(560 * sx))))
    y1 = max(0, min(h - 1, int(round(540 * sy))))
    x2 = max(x1 + 1, min(w, int(round(1200 * sx))))
    y2 = max(y1 + 1, min(h, int(round(780 * sy))))
    roi = screen_bgr[y1:y2, x1:x2]
    b = roi[:, :, 0].astype(np.int16)
    g = roi[:, :, 1].astype(np.int16)
    r = roi[:, :, 2].astype(np.int16)
    mask = (g >= 75) & (g > r + 20) & (g > b + 20)
    ys, xs = np.nonzero(mask)
    if xs.size < 800:
        return None
    cx = int(round(float(xs.mean()))) + x1
    cy = int(round(float(ys.mean()))) + y1
    return (cx, cy)


def is_screen_valid(screen_bgr: Optional[np.ndarray]) -> bool:
    if screen_bgr is None or screen_bgr.size == 0:
        return False
    return float(screen_bgr.mean()) >= 20.0


def _pyramid_match(
    haystack_bgr: np.ndarray,
    tpl_bgr: np.ndarray,
    threshold: float,
    tpl_gray: Optional[np.ndarray] = None,
    haystack_gray: Optional[np.ndarray] = None,
) -> Optional[tuple[int, int, float]]:
    """Fast template matching with 2-stage pyramid acceleration for large search areas."""
    hh, hw = haystack_bgr.shape[:2]
    th, tw = tpl_bgr.shape[:2]
    if hw < tw or hh < th:
        return None

    # Use 2-stage 0.5x pyramid for large ROIs (>400k px) when template is big enough
    if hw * hh > 400_000 and tw >= 24 and th >= 24:
        h_gray = haystack_gray if haystack_gray is not None else ensure_gray(haystack_bgr)
        t_gray = tpl_gray if tpl_gray is not None else ensure_gray(tpl_bgr)
        hs = cv2.resize(h_gray, (hw // 2, hh // 2), interpolation=cv2.INTER_AREA)
        ts = cv2.resize(t_gray, (tw // 2, th // 2), interpolation=cv2.INTER_AREA)
        if hs.shape[1] >= ts.shape[1] and hs.shape[0] >= ts.shape[0]:
            res_coarse = cv2.matchTemplate(hs, ts, cv2.TM_CCOEFF_NORMED)
            _, coarse_max, _, coarse_loc = cv2.minMaxLoc(res_coarse)
            if coarse_max >= max(0.45, threshold - 0.18):
                cx, cy = coarse_loc[0] * 2, coarse_loc[1] * 2
                pad = 24
                rx1 = max(0, cx - pad)
                ry1 = max(0, cy - pad)
                rx2 = min(hw, cx + tw + pad)
                ry2 = min(hh, cy + th + pad)
                sub = haystack_bgr[ry1:ry2, rx1:rx2]
                if sub.shape[1] >= tw and sub.shape[0] >= th:
                    res_fine = cv2.matchTemplate(sub, tpl_bgr, cv2.TM_CCOEFF_NORMED)
                    _, fine_max, _, fine_loc = cv2.minMaxLoc(res_fine)
                    if fine_max >= threshold:
                        return (rx1 + fine_loc[0], ry1 + fine_loc[1], float(fine_max))
            # If coarse score is clearly low, skip expensive full-res scan
            if coarse_max < threshold - 0.25:
                return None

    res = cv2.matchTemplate(haystack_bgr, tpl_bgr, cv2.TM_CCOEFF_NORMED)
    _, max_val, _, max_loc = cv2.minMaxLoc(res)
    if max_val >= threshold:
        return (int(max_loc[0]), int(max_loc[1]), float(max_val))
    return None


class ImageMatcher:
    """Port of Hauto.Services.ImageMatchingService with .meta.json + spatial cache."""

    def __init__(self, images_dir: Path = IMAGES_DIR):
        self._root = images_dir
        self._lock = threading.Lock()
        self._path_cache: dict[str, Optional[Path]] = {}
        self._bgr_cache: dict[str, Optional[np.ndarray]] = {}
        self._gray_cache: dict[str, Optional[np.ndarray]] = {}
        self._region_cache: dict[str, Optional[tuple[int, int, int, int]]] = {}
        self._last_found: dict[str, tuple[int, int]] = {}

    def invalidate(self) -> None:
        with self._lock:
            self._path_cache.clear()
            self._bgr_cache.clear()
            self._gray_cache.clear()
            self._region_cache.clear()
            self._last_found.clear()

    def resolve_image_path(self, name: str, workflow_ctx: Optional[str] = None) -> Optional[Path]:
        if not name or not name.strip():
            return None
        key = f"{workflow_ctx or ''}::{name.strip()}".lower()
        with self._lock:
            if key in self._path_cache:
                p = self._path_cache[key]
                if p is None or p.exists():
                    return p

        clean = name.strip().replace("\\", "/")
        fname = clean if clean.lower().endswith(".png") else f"{clean}.png"
        found: Optional[Path] = None

        if "/" in fname:
            candidate = self._root / fname
            if candidate.exists():
                found = candidate
            else:
                # Case-insensitive path lookup
                parts = fname.split("/")
                cur = self._root
                for seg in parts:
                    if not cur.exists() or not cur.is_dir():
                        cur = Path("__missing__")
                        break
                    match_child = next((c for c in cur.iterdir() if c.name.lower() == seg.lower()), None)
                    if match_child is None:
                        cur = Path("__missing__")
                        break
                    cur = match_child
                if cur.exists() and cur.is_file():
                    found = cur

        if found is None:
            base = Path(fname).name.lower()
            folders: list[Path] = []
            if workflow_ctx:
                folders.append(self._root / workflow_ctx.strip())
            folders.append(self._root / "Common")
            folders.append(self._root)
            for folder in folders:
                if not folder.exists() or not folder.is_dir():
                    continue
                for child in folder.iterdir():
                    if child.is_file() and child.name.lower() == base:
                        found = child
                        break
                if found is not None:
                    break

        if found is None and self._root.exists():
            base = Path(fname).name.lower()
            for child in self._root.rglob("*.png"):
                if child.name.lower() == base:
                    found = child
                    break

        with self._lock:
            self._path_cache[key] = found
        return found

    def get_template_bgr(self, name: str, workflow_ctx: Optional[str] = None) -> Optional[np.ndarray]:
        key = f"{workflow_ctx or ''}::{name.strip()}".lower()
        with self._lock:
            if key in self._bgr_cache:
                return self._bgr_cache[key]
        path = self.resolve_image_path(name, workflow_ctx)
        img = cv2.imread(str(path), cv2.IMREAD_COLOR) if path is not None else None
        if img is not None and img.size == 0:
            img = None
        with self._lock:
            self._bgr_cache[key] = img
        return img

    def get_template_gray(self, name: str, workflow_ctx: Optional[str] = None) -> Optional[np.ndarray]:
        key = f"{workflow_ctx or ''}::{name.strip()}".lower()
        with self._lock:
            if key in self._gray_cache:
                return self._gray_cache[key]
        bgr = self.get_template_bgr(name, workflow_ctx)
        gray = ensure_gray(bgr) if bgr is not None else None
        with self._lock:
            self._gray_cache[key] = gray
        return gray

    def get_meta_region(self, name: str, workflow_ctx: Optional[str] = None) -> Optional[tuple[int, int, int, int]]:
        key = f"{workflow_ctx or ''}::{name.strip()}".lower()
        with self._lock:
            if key in self._region_cache:
                return self._region_cache[key]

        img_path = self.resolve_image_path(name, workflow_ctx)
        meta_path: Optional[Path] = None
        if img_path is not None:
            candidate = img_path.with_suffix(".meta.json")
            if candidate.exists():
                meta_path = candidate

        region: Optional[tuple[int, int, int, int]] = None
        if meta_path is not None:
            try:
                data = json.loads(meta_path.read_text(encoding="utf-8-sig"))
                crop = data.get("crop") or data.get("Crop") or {}
                x1 = int(crop.get("x1", crop.get("X1", 0)))
                y1 = int(crop.get("y1", crop.get("Y1", 0)))
                x2 = int(crop.get("x2", crop.get("X2", 0)))
                y2 = int(crop.get("y2", crop.get("Y2", 0)))
                if x2 > x1 and y2 > y1:
                    pad = int(data.get("searchPadding", data.get("SearchPadding", DEFAULT_META_PADDING)) or DEFAULT_META_PADDING)
                    region = (
                        max(0, min(x1, x2) - pad),
                        max(0, min(y1, y2) - pad),
                        max(x1, x2) + pad + 1,
                        max(y1, y2) + pad + 1,
                    )
            except Exception:
                region = None

        with self._lock:
            self._region_cache[key] = region
        return region

    def match(
        self,
        screen_bgr: Optional[np.ndarray],
        name: str,
        region: str | tuple[int, int, int, int] = "auto",
        percent: float = 0.9,
        workflow_ctx: Optional[str] = None,
        profile_key: Optional[str] = None,
        random_click: bool = False,
        screen_gray: Optional[np.ndarray] = None,
    ) -> Optional[tuple[int, int, float]]:
        if screen_bgr is None or screen_bgr.size == 0:
            return None
        tpl = self.get_template_bgr(name, workflow_ctx)
        if tpl is None:
            return None
        tpl_gray = self.get_template_gray(name, workflow_ctx)
        sh, sw = screen_bgr.shape[:2]
        th, tw = tpl.shape[:2]

        # Scale template automatically if screen is not 1600x900
        if sw != BASE_WIDTH or sh != BASE_HEIGHT:
            sx = sw / float(BASE_WIDTH)
            sy = sh / float(BASE_HEIGHT)
            stw = max(4, int(round(tw * sx)))
            sth = max(4, int(round(th * sy)))
            tpl = cv2.resize(tpl, (stw, sth), interpolation=cv2.INTER_AREA)
            tpl_gray = ensure_gray(tpl)
            th, tw = sth, stw

        def scale_box(box: tuple[int, int, int, int]) -> tuple[int, int, int, int]:
            if sw == BASE_WIDTH and sh == BASE_HEIGHT:
                return clamp_rect(box[0], box[1], box[2], box[3], sw, sh)
            sx = sw / float(BASE_WIDTH)
            sy = sh / float(BASE_HEIGHT)
            return clamp_rect(
                int(round(box[0] * sx)),
                int(round(box[1] * sy)),
                int(round(box[2] * sx)),
                int(round(box[3] * sy)),
                sw,
                sh,
            )

        found_xy: Optional[tuple[int, int, float]] = None
        cache_key = f"{profile_key or ''}::{workflow_ctx or ''}::{name.strip()}".lower()

        if isinstance(region, tuple) and len(region) == 4:
            lx, ty, rx, by = scale_box(region)
            if rx - lx >= tw and by - ty >= th:
                sub = screen_bgr[ty:by, lx:rx]
                sub_g = screen_gray[ty:by, lx:rx] if screen_gray is not None else None
                m = _pyramid_match(sub, tpl, percent, tpl_gray, sub_g)
                if m is not None:
                    found_xy = (m[0] + lx, m[1] + ty, m[2])
        else:
            use_meta = str(region).lower() != "full"
            # 1. Metadata crop region
            if use_meta:
                meta_box = self.get_meta_region(name, workflow_ctx)
                if meta_box is not None:
                    lx, ty, rx, by = scale_box(meta_box)
                    if rx - lx >= tw and by - ty >= th:
                        sub = screen_bgr[ty:by, lx:rx]
                        m = _pyramid_match(sub, tpl, percent, tpl_gray)
                        if m is not None:
                            found_xy = (m[0] + lx, m[1] + ty, m[2])

            # 2. Spatial locality cache
            if found_xy is None:
                last = self._last_found.get(cache_key)
                if last is not None:
                    pad_x = max(50, tw // 2)
                    pad_y = max(50, th // 2)
                    lx, ty, rx, by = clamp_rect(
                        last[0] - tw // 2 - pad_x,
                        last[1] - th // 2 - pad_y,
                        last[0] + tw // 2 + pad_x,
                        last[1] + th // 2 + pad_y,
                        sw,
                        sh,
                    )
                    if rx - lx >= tw and by - ty >= th:
                        sub = screen_bgr[ty:by, lx:rx]
                        m = _pyramid_match(sub, tpl, percent, tpl_gray)
                        if m is not None:
                            found_xy = (m[0] + lx, m[1] + ty, m[2])

            # 3. Full screen scan
            if found_xy is None:
                found_xy = _pyramid_match(screen_bgr, tpl, percent, tpl_gray, screen_gray)

        if found_xy is None:
            return None

        cx = found_xy[0] + tw // 2
        cy = found_xy[1] + th // 2
        self._last_found[cache_key] = (cx, cy)

        if random_click:
            jx = max(2, int(tw * 0.25))
            jy = max(2, int(th * 0.25))
            cx += random.randint(-jx, jx)
            cy += random.randint(-jy, jy)

        return (cx, cy, found_xy[2])


class ScreenStateDetector:
    """Exact port of Hauto.Services.ScreenStateDetector (12 Epic Seven screens + 0/5 flags)."""

    TOP_LEFT_ROI = (0, 0, 360, 95)
    PROFILE_CARD_ROI = (700, 700, 990, 810)
    QUICKMENU_BEER_ROI = (1350, 685, 1465, 795)
    SANCTUARY_FOREST_ROI = (1310, 175, 1590, 290)
    LOBBY_MENU_ROI = (1420, 185, 1600, 290)
    TOP_BAR_FLAGS_ROI = (640, 8, 980, 76)

    def __init__(self, screens_dir: Path = IMAGES_DIR / "Screens"):
        self._dir = screens_dir
        self._lock = threading.Lock()
        self._cache: dict[str, Optional[np.ndarray]] = {}

    def _get_gray_tpl(self, name: str) -> Optional[np.ndarray]:
        key = name.lower()
        with self._lock:
            if key in self._cache:
                return self._cache[key]
        fname = f"{name}.png" if not name.lower().endswith(".png") else name
        p = self._dir / fname
        tpl: Optional[np.ndarray] = None
        if p.exists():
            img = cv2.imread(str(p), cv2.IMREAD_COLOR)
            if img is not None and img.size > 0:
                tpl = ensure_gray(img)
        with self._lock:
            self._cache[key] = tpl
        return tpl

    def _normalize_gray(self, screen_bgr: np.ndarray) -> np.ndarray:
        if screen_bgr.shape[1] != BASE_WIDTH or screen_bgr.shape[0] != BASE_HEIGHT:
            resized = cv2.resize(screen_bgr, (BASE_WIDTH, BASE_HEIGHT), interpolation=cv2.INTER_AREA)
            return ensure_gray(resized)
        return ensure_gray(screen_bgr)

    def _match_roi(self, gray: np.ndarray, tpl_name: str, roi: tuple[int, int, int, int], threshold: float) -> bool:
        tpl = self._get_gray_tpl(tpl_name)
        if tpl is None:
            return False
        x1, y1, x2, y2 = clamp_rect(roi[0], roi[1], roi[2], roi[3], gray.shape[1], gray.shape[0])
        patch = gray[y1:y2, x1:x2]
        if patch.shape[1] < tpl.shape[1] or patch.shape[0] < tpl.shape[0]:
            return False
        if float(patch.max()) < 120.0:
            return False
        res = cv2.matchTemplate(patch, tpl, cv2.TM_CCOEFF_NORMED)
        _, max_val, _, _ = cv2.minMaxLoc(res)
        return float(max_val) >= threshold

    def detect_screen(self, screen_bgr: Optional[np.ndarray]) -> str:
        if screen_bgr is None or screen_bgr.size == 0:
            return "Unknown"
        gray = self._normalize_gray(screen_bgr)

        if self._match_roi(gray, "profile_card_marker", self.PROFILE_CARD_ROI, 0.84):
            return "ProfileCard"
        if self._match_roi(gray, "quickmenu_beer", self.QUICKMENU_BEER_ROI, 0.84):
            return "QuickMenu"
        if self._match_roi(gray, "rookie_arena_header", self.TOP_LEFT_ROI, 0.82):
            return "RookieArena"
        if self._match_roi(gray, "forest_header", self.TOP_LEFT_ROI, 0.82):
            return "ForestOfSouls"
        if self._match_roi(gray, "reputation_header", self.TOP_LEFT_ROI, 0.82):
            return "Reputation"
        if self._match_roi(gray, "pethouse_header", self.TOP_LEFT_ROI, 0.80):
            return "PetHouse"
        if self._match_roi(gray, "mailbox_header", self.TOP_LEFT_ROI, 0.82):
            return "Mailbox"
        if self._match_roi(gray, "sanctuary_header", self.TOP_LEFT_ROI, 0.82):
            return "Sanctuary" if self._match_roi(gray, "sanctuary_forest_menu", self.SANCTUARY_FOREST_ROI, 0.80) else "Unknown"
        if self._match_roi(gray, "arena_mode_header", self.TOP_LEFT_ROI, 0.82):
            return "ArenaMode"
        if self._match_roi(gray, "shop_header", self.TOP_LEFT_ROI, 0.82):
            return "Shop"
        if self._match_roi(gray, "guild_header", self.TOP_LEFT_ROI, 0.82):
            return "Guild"
        if self._match_roi(gray, "lobby_menu", self.LOBBY_MENU_ROI, 0.80):
            return "Lobby"
        return "Unknown"

    def is_arena_flags_zero(self, lobby_bgr: Optional[np.ndarray]) -> bool:
        if lobby_bgr is None or lobby_bgr.size == 0:
            return False
        tpl = self._get_gray_tpl("arena_flag_0of5")
        if tpl is None:
            return False
        gray = self._normalize_gray(lobby_bgr)
        x1, y1, x2, y2 = self.TOP_BAR_FLAGS_ROI
        roi = gray[y1:y2, x1:x2]
        th, tw = tpl.shape[:2]
        if roi.shape[1] < tw or roi.shape[0] < th or float(roi.max()) < 120.0:
            return False

        res = cv2.matchTemplate(roi, tpl, cv2.TM_CCOEFF_NORMED)
        _, max_val, _, max_loc = cv2.minMaxLoc(res)
        if max_val < 0.65:
            return False

        # Verify "0/5" counter sub-box
        sx1, sy1 = min(36, max(0, tw - 2)), min(4, max(0, th - 2))
        sw, sh = min(48, tw - sx1), min(30, th - sy1)
        px, py = max_loc[0] + sx1, max_loc[1] + sy1
        if px + sw > roi.shape[1] or py + sh > roi.shape[0]:
            return False
        sub_res = cv2.matchTemplate(roi[py : py + sh, px : px + sw], tpl[sy1 : sy1 + sh, sx1 : sx1 + sw], cv2.TM_CCOEFF_NORMED)
        if float(sub_res.max()) < 0.80:
            return False

        # Verify leading digit '0'
        dx1, dy1 = min(38, max(0, tw - 2)), min(4, max(0, th - 2))
        dw, dh = min(18, tw - dx1), min(30, th - dy1)
        dpx, dpy = max_loc[0] + dx1, max_loc[1] + dy1
        if dpx + dw > roi.shape[1] or dpy + dh > roi.shape[0]:
            return False
        d_res = cv2.matchTemplate(roi[dpy : dpy + dh, dpx : dpx + dw], tpl[dy1 : dy1 + dh, dx1 : dx1 + dw], cv2.TM_CCOEFF_NORMED)
        return float(d_res.max()) >= 0.90
