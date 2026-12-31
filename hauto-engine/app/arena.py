"""Arena opponent evaluation, hero portrait matching, and ArenaMetaRules store."""

from __future__ import annotations

import json
import re
import threading
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Optional

import cv2
import numpy as np

from .storage import ARENA_RULES_PATH, BASE_CACHE_DIR, HERO_ICONS_DIR, _atomic_write_json
from .vision import ImageMatcher, clamp_rect, ensure_gray

EMPTY_SLOT_STD_THRESHOLD = 25.0
EMPTY_SLOT_BRIGHTNESS_THRESHOLD = 30.0
SKIN_SUFFIX_RE = re.compile(r"^(c\d+)[_-]s\d+$", re.IGNORECASE)

BUILT_IN_ALIASES: dict[str, str] = {
    "rl": "Rhianna and Luciella",
    "r&l": "Rhianna and Luciella",
    "rnl": "Rhianna and Luciella",
    "arby": "Arbiter Vildred",
    "avildred": "Arbiter Vildred",
    "a.vildred": "Arbiter Vildred",
    "ml luna": "New Moon Luna",
    "nm luna": "New Moon Luna",
    "nmluna": "New Moon Luna",
    "ml ilynav": "Empyrean Ilynav",
    "e.ilynav": "Empyrean Ilynav",
    "lots": "Lady of the Scales",
    "lady": "Lady of the Scales",
    "ml politis": "Sea Phantom Politis",
    "spolitis": "Sea Phantom Politis",
    "s.politis": "Sea Phantom Politis",
}


def _norm_token(s: str) -> str:
    return re.sub(r"[^a-z0-9]", "", (s or "").strip().lower())


class HeroCatalog:
    def __init__(self, herodata_path: Path = BASE_CACHE_DIR / "herodata.json"):
        self._by_code: dict[str, str] = {}
        self._by_norm: dict[str, tuple[str, str]] = {}
        self._heroes_list: list[dict[str, str]] = []
        if herodata_path.exists():
            try:
                raw = json.loads(herodata_path.read_text(encoding="utf-8-sig"))
                if isinstance(raw, dict):
                    for key, item in raw.items():
                        if not isinstance(item, dict):
                            continue
                        code = str(item.get("code") or "").strip().lower()
                        name = str(item.get("name") or key).strip()
                        if not code or not name:
                            continue
                        self._by_code[code] = name
                        self._by_norm[_norm_token(code)] = (code, name)
                        self._by_norm[_norm_token(name)] = (code, name)
                        if item.get("_id"):
                            self._by_norm[_norm_token(str(item["_id"]))] = (code, name)
                        self._heroes_list.append({"code": code, "name": name})
                self._heroes_list.sort(key=lambda h: h["name"].lower())
            except Exception:
                pass

    def resolve(self, token: str) -> tuple[str, str]:
        clean = (token or "").strip()
        if not clean:
            return ("", "")
        alias = BUILT_IN_ALIASES.get(clean.lower())
        if alias:
            clean = alias
        low = clean.lower()
        if low in self._by_code:
            return (low, self._by_code[low])
        nk = _norm_token(clean)
        if nk in self._by_norm:
            return self._by_norm[nk]
        return (low, clean)

    def list_heroes(self) -> list[dict[str, str]]:
        return self._heroes_list


def _composite_to_neutral_bgr(img: np.ndarray) -> np.ndarray:
    if img.ndim == 2:
        return cv2.cvtColor(img, cv2.COLOR_GRAY2BGR)
    if img.shape[2] == 3:
        return img.copy()
    if img.shape[2] == 4:
        alpha = img[:, :, 3:4].astype(np.float32) / 255.0
        fg = img[:, :, :3].astype(np.float32)
        blended = fg * alpha + 40.0 * (1.0 - alpha)
        return np.clip(blended, 0, 255).astype(np.uint8)
    return img[:, :, :3].copy()


def _compute_masked_hs_hist(bgr: np.ndarray) -> np.ndarray:
    bgr48 = cv2.resize(bgr, (48, 48), interpolation=cv2.INTER_AREA)
    hsv = cv2.cvtColor(bgr48, cv2.COLOR_BGR2HSV)
    mask = np.zeros((48, 48), dtype=np.uint8)
    cv2.circle(mask, (24, int(round(48 * 0.46))), int(round(48 * 0.36)), 255, -1)
    hist = cv2.calcHist([hsv], [0, 1], mask, [16, 16], [0, 180, 0, 256])
    cv2.normalize(hist, hist, 0, 1, cv2.NORM_MINMAX)
    return hist


class HeroPortraitMatcher:
    """Exact port of Hauto.Epic7.TeamAdvisor.HeroPortraitMatcher."""

    def __init__(self, catalog: HeroCatalog, icons_dir: Path = HERO_ICONS_DIR):
        self._catalog = catalog
        self._dir = icons_dir
        self._lock = threading.Lock()
        self._loaded = False
        self._templates: list[dict[str, Any]] = []

    def _ensure_loaded(self) -> None:
        if self._loaded:
            return
        with self._lock:
            if self._loaded:
                return
            self._load_all()
            self._loaded = True

    def _add_file(self, path: Path, code: str, name: str) -> None:
        raw = cv2.imread(str(path), cv2.IMREAD_UNCHANGED)
        if raw is None or raw.size == 0:
            return
        bgr = _composite_to_neutral_bgr(raw)
        h, w = bgr.shape[:2]
        if w < 12 or h < 12:
            return
        x1 = max(0, int(round(w * 0.20)))
        y1 = max(0, int(round(h * 0.16)))
        fw = max(8, min(w - x1, int(round(w * 0.60))))
        fh = max(8, min(h - y1, int(round(h * 0.60))))
        face = bgr[y1 : y1 + fh, x1 : x1 + fw]
        face32 = cv2.resize(face, (32, 32), interpolation=cv2.INTER_AREA)
        face38 = cv2.resize(face, (38, 38), interpolation=cv2.INTER_AREA)
        face34_flip = cv2.flip(cv2.resize(face, (34, 34), interpolation=cv2.INTER_AREA), 1)
        hist = _compute_masked_hs_hist(bgr)
        self._templates.append({
            "code": code,
            "name": name,
            "face32": face32,
            "face38": face38,
            "face34_flip": face34_flip,
            "hist": hist,
        })

    def _load_all(self) -> None:
        if not self._dir.exists():
            return
        for p in self._dir.glob("*.png"):
            stem = p.stem
            low = stem.lower()
            if low.endswith("_s"):
                token = stem[:-2]
            elif low.endswith("portrait"):
                token = stem[:-8]
            else:
                continue
            m = SKIN_SUFFIX_RE.match(token)
            base_token = m.group(1) if m else token
            code, name = self._catalog.resolve(base_token)
            if code:
                self._add_file(p, code, name or code)

        learned = self._dir / "learned"
        if learned.exists() and learned.is_dir():
            for sub in learned.iterdir():
                if not sub.is_dir():
                    continue
                code, name = self._catalog.resolve(sub.name)
                if not code:
                    continue
                for p in sub.glob("*.png"):
                    self._add_file(p, code, name or code)

    def match_crop(self, crop_bgr: np.ndarray) -> dict[str, Any]:
        if crop_bgr is None or crop_bgr.size == 0 or crop_bgr.shape[1] < 12 or crop_bgr.shape[0] < 12:
            return {"isEmpty": True}
        mean, std = cv2.meanStdDev(crop_bgr)
        avg_std = float(std[:3].mean())
        avg_luma = float(mean[:3].mean())
        if avg_std < 11.5 or (avg_std < 16.0 and avg_luma < 32.0):
            return {"isEmpty": True}

        self._ensure_loaded()
        if not self._templates:
            return {"isEmpty": False, "bestCode": "", "bestName": "", "bestScore": 0.0, "margin": 0.0}

        clean = _composite_to_neutral_bgr(crop_bgr)
        h, w = clean.shape[:2]
        ix = max(1, int(round(w * 0.06)))
        iy = max(1, int(round(h * 0.06)))
        trimmed = clean[iy : max(iy + 12, h - iy), ix : max(ix + 12, w - ix)]
        probe52 = cv2.resize(trimmed, (52, 52), interpolation=cv2.INTER_AREA)
        probe_hist = _compute_masked_hs_hist(clean)

        best_by_code: dict[str, tuple[str, float]] = {}
        for tpl in self._templates:
            s32 = float(cv2.matchTemplate(probe52, tpl["face32"], cv2.TM_CCOEFF_NORMED).max())
            s38 = float(cv2.matchTemplate(probe52, tpl["face38"], cv2.TM_CCOEFF_NORMED).max())
            sflip = float(cv2.matchTemplate(probe52, tpl["face34_flip"], cv2.TM_CCOEFF_NORMED).max())
            best_tm = max(s32, s38, sflip)
            hist_s = float(cv2.compareHist(probe_hist, tpl["hist"], cv2.HISTCMP_CORREL))
            combined = max(0.0, min(1.0, 0.72 * max(-1.0, min(1.0, best_tm)) + 0.28 * max(-1.0, min(1.0, hist_s))))
            code = tpl["code"]
            prev = best_by_code.get(code)
            if prev is None or combined > prev[1]:
                best_by_code[code] = (tpl["name"], round(combined, 4))

        ranked = sorted(best_by_code.items(), key=lambda kv: kv[1][1], reverse=True)
        if not ranked:
            return {"isEmpty": False, "bestCode": "", "bestName": "", "bestScore": 0.0, "margin": 0.0}
        best_code, (best_name, best_score) = ranked[0]
        second_score = ranked[1][1][1] if len(ranked) > 1 else 0.0
        return {
            "isEmpty": False,
            "bestCode": best_code,
            "bestName": best_name,
            "bestScore": best_score,
            "margin": max(0.0, best_score - second_score),
        }


DEFAULT_ARENA_CONFIG: dict[str, Any] = {
    "Version": 1,
    "Enabled": True,
    "DefaultTeamSlot": 0,
    "SkipTakesPriority": True,
    "HeroMatchThreshold": 0.72,
    "HeroMatchMinMargin": 0.04,
    "UseAiFallbackForUncertainHeroes": False,
    "OnlyFreeRefresh": True,
    "MaxRefreshesPerRun": 10,
    "Rules": [],
}


class ArenaMetaRuleStore:
    def __init__(self, catalog: HeroCatalog, path: Path = ARENA_RULES_PATH):
        self._catalog = catalog
        self._path = path
        self._lock = threading.Lock()
        self._cfg = dict(DEFAULT_ARENA_CONFIG)
        self._load()

    def _load(self) -> None:
        with self._lock:
            if not self._path.exists():
                return
            try:
                loaded = json.loads(self._path.read_text(encoding="utf-8-sig"))
                if isinstance(loaded, dict):
                    merged = dict(DEFAULT_ARENA_CONFIG)
                    merged.update(loaded)
                    self._cfg = merged
            except Exception:
                pass

    def get_config(self) -> dict[str, Any]:
        with self._lock:
            return json.loads(json.dumps(self._cfg))

    def save_config(self, cfg: dict[str, Any]) -> dict[str, Any]:
        sanitized = dict(DEFAULT_ARENA_CONFIG)
        sanitized.update(cfg or {})
        sanitized["Version"] = 1
        sanitized["Enabled"] = bool(sanitized.get("Enabled", True))
        sanitized["DefaultTeamSlot"] = max(0, min(9, int(sanitized.get("DefaultTeamSlot", 0))))
        sanitized["SkipTakesPriority"] = bool(sanitized.get("SkipTakesPriority", True))
        sanitized["HeroMatchThreshold"] = max(0.45, min(0.99, float(sanitized.get("HeroMatchThreshold", 0.72))))
        sanitized["HeroMatchMinMargin"] = max(0.0, min(0.50, float(sanitized.get("HeroMatchMinMargin", 0.04))))
        sanitized["OnlyFreeRefresh"] = bool(sanitized.get("OnlyFreeRefresh", True))
        sanitized["MaxRefreshesPerRun"] = max(0, min(50, int(sanitized.get("MaxRefreshesPerRun", 10))))

        clean_rules: list[dict[str, Any]] = []
        for r in sanitized.get("Rules") or []:
            if not isinstance(r, dict):
                continue
            heroes = []
            seen: set[str] = set()
            for h in r.get("Heroes") or []:
                s = str(h).strip()
                if not s:
                    continue
                _, resolved_name = self._catalog.resolve(s)
                if resolved_name.lower() not in seen:
                    seen.add(resolved_name.lower())
                    heroes.append(resolved_name)
            action = "UseTeam" if str(r.get("Action", "Skip")).lower() == "useteam" else "Skip"
            mode = "All" if str(r.get("MatchMode", "Any")).lower() == "all" else "Any"
            clean_rules.append({
                "Id": str(r.get("Id") or uuid.uuid4().hex[:8]),
                "Enabled": bool(r.get("Enabled", True)),
                "Name": str(r.get("Name") or "").strip(),
                "ProfileScope": str(r.get("ProfileScope") or "*").strip() or "*",
                "MatchMode": mode,
                "Heroes": heroes,
                "Action": action,
                "TeamSlot": max(1, min(9, int(r.get("TeamSlot", 1)))),
            })
        sanitized["Rules"] = clean_rules
        with self._lock:
            _atomic_write_json(self._path, sanitized)
            self._cfg = sanitized
        return self.get_config()

    @staticmethod
    def _scope_matches(scope: str, profile_name: str) -> bool:
        s = (scope or "*").strip()
        if not s or s == "*":
            return True
        if not profile_name:
            return False
        tokens = [t.strip().lower() for t in re.split(r"[,;|]", s) if t.strip()]
        return "*" in tokens or profile_name.strip().lower() in tokens

    def evaluate_heroes(
        self,
        detected_heroes: list[dict[str, Any]],
        profile_name: str,
        cfg: Optional[dict[str, Any]] = None,
    ) -> dict[str, Any]:
        c = cfg or self.get_config()
        if not c.get("Enabled", True):
            return {"shouldSkip": False, "teamSlot": 0, "summary": ""}

        detected_by_code = {
            h["heroCode"].lower(): h["heroName"]
            for h in detected_heroes
            if not h.get("isUncertain") and h.get("heroCode")
        }

        active_rules = [
            r
            for r in (c.get("Rules") or [])
            if r.get("Enabled") and r.get("Heroes") and self._scope_matches(r.get("ProfileScope", "*"), profile_name)
        ]

        def match_rule(rule: dict[str, Any]) -> Optional[list[str]]:
            resolved = [self._catalog.resolve(h) for h in rule["Heroes"] if str(h).strip()]
            resolved = [(code, name) for code, name in resolved if code]
            if not resolved:
                return None
            matched: list[str] = []
            for code, _ in resolved:
                if code.lower() in detected_by_code:
                    nm = detected_by_code[code.lower()]
                    if nm not in matched:
                        matched.append(nm)
                elif rule.get("MatchMode") == "All":
                    return None
            return matched if matched else None

        def build(rule: dict[str, Any], matched_names: list[str]) -> dict[str, Any]:
            label = rule.get("Name") or "Luật"
            joined = ", ".join(matched_names)
            if rule.get("Action") == "Skip":
                return {"shouldSkip": True, "teamSlot": 0, "summary": f"Skip ({label}: {joined})"}
            slot = max(1, min(9, int(rule.get("TeamSlot", 1))))
            return {"shouldSkip": False, "teamSlot": slot, "summary": f"Team {slot} ({label}: {joined})"}

        if c.get("SkipTakesPriority", True):
            for r in active_rules:
                if r.get("Action") == "Skip":
                    m = match_rule(r)
                    if m:
                        return build(r, m)

        for r in active_rules:
            m = match_rule(r)
            if m:
                return build(r, m)

        default_slot = max(0, min(9, int(c.get("DefaultTeamSlot", 0))))
        return {
            "shouldSkip": False,
            "teamSlot": default_slot,
            "summary": f"Team {default_slot} (Mặc định)" if default_slot > 0 else "",
        }


@dataclass
class OpponentCard:
    index: int
    name: str
    tap_point: tuple[int, int]
    hero_count: int
    threat_score: float
    is_skipped: bool = False
    detected_heroes: list[dict[str, Any]] = field(default_factory=list)
    recommended_team_slot: int = 0
    matched_rule_summary: str = ""
    slot_empty_flags: list[bool] = field(default_factory=list)


class ArenaEvaluator:
    """Exact port of Hauto.Services.ArenaOpponentService."""

    def __init__(
        self,
        matcher: ImageMatcher,
        portrait_matcher: HeroPortraitMatcher,
        rules_store: ArenaMetaRuleStore,
    ):
        self._matcher = matcher
        self._portrait = portrait_matcher
        self._rules = rules_store

    @staticmethod
    def get_scaled_refresh_point(w: int, h: int) -> tuple[int, int]:
        return (int(round(1114 * w / 1600.0)), int(round(142 * h / 900.0)))

    @staticmethod
    def get_scaled_challenge_point(w: int, h: int) -> tuple[int, int]:
        return (int(round(826 * w / 1600.0)), int(round(836 * h / 900.0)))

    @staticmethod
    def get_scaled_team_slot_point(slot: int, w: int, h: int) -> tuple[int, int]:
        clamped = max(1, min(9, int(slot)))
        return (
            int(round(85.0 * w / 1600.0)),
            int(round((125.0 + (clamped - 1) * 75.0) * h / 900.0)),
        )

    @staticmethod
    def is_arena_lobby(screen_bgr: Optional[np.ndarray]) -> bool:
        if screen_bgr is None or screen_bgr.size == 0:
            return False
        h, w = screen_bgr.shape[:2]
        if w < 1280 or h < 720:
            return False
        x1 = int(w * 0.35)
        y1 = int(h * 0.20)
        x2 = min(w, x1 + int(w * 0.45))
        y2 = min(h, y1 + int(h * 0.60))
        gray = ensure_gray(screen_bgr[y1:y2, x1:x2])
        mean, std = cv2.meanStdDev(gray)
        return float(mean[0][0]) >= 25.0 and float(std[0][0]) >= 18.0

    @staticmethod
    def detect_active_team_slot(screen_bgr: Optional[np.ndarray]) -> int:
        if screen_bgr is None or screen_bgr.size == 0 or screen_bgr.ndim < 3:
            return 0
        h, w = screen_bgr.shape[:2]
        sx, sy = w / 1600.0, h / 900.0
        x1 = int(round(145.0 * sx))
        sw = max(4, int(round(31.0 * sx)))
        half_h = max(4, int(round(28.0 * sy)))
        best_slot = 0
        best_diff = 0.0
        for slot in range(1, 10):
            cy = int(round((125.0 + (slot - 1) * 75.0) * sy))
            lx, ty, rx, by = clamp_rect(x1, cy - half_h, x1 + sw, cy + half_h, w, h)
            strip = screen_bgr[ty:by, lx:rx]
            mean_bgr = strip.mean(axis=(0, 1))
            b, r = float(mean_bgr[0]), float(mean_bgr[2])
            diff = b - r
            if b >= 120.0 and diff >= 45.0 and diff > best_diff:
                best_diff = diff
                best_slot = slot
        return best_slot

    def is_free_refresh_available(self, screen_bgr: Optional[np.ndarray], threshold: float = 0.80) -> tuple[bool, float]:
        if screen_bgr is None or screen_bgr.size == 0:
            return (False, 0.0)
        tpl = self._matcher.get_template_gray("refresh", "Arena")
        if tpl is None:
            return (False, 0.0)
        h, w = screen_bgr.shape[:2]
        sx, sy = w / 1600.0, h / 900.0
        lx, ty, rx, by = clamp_rect(
            int(round(970 * sx)),
            int(round(100 * sy)),
            int(round(1255 * sx)),
            int(round(190 * sy)),
            w,
            h,
        )
        roi_g = ensure_gray(screen_bgr[ty:by, lx:rx])
        tw = max(1, int(round(tpl.shape[1] * sx)))
        th = max(1, int(round(tpl.shape[0] * sy)))
        stpl = cv2.resize(tpl, (tw, th), interpolation=cv2.INTER_AREA) if (tw != tpl.shape[1] or th != tpl.shape[0]) else tpl
        if roi_g.shape[1] < stpl.shape[1] or roi_g.shape[0] < stpl.shape[0]:
            return (False, 0.0)
        res = cv2.matchTemplate(roi_g, stpl, cv2.TM_CCOEFF_NORMED)
        score = float(res.max())
        return (score >= threshold, score)

    def evaluate_opponents(
        self,
        screen_bgr: np.ndarray,
        strategy: str = "weakest",
        challenge_tap: Optional[tuple[int, int]] = None,
        profile_name: str = "",
    ) -> dict[str, Any]:
        h, w = screen_bgr.shape[:2]
        sx, sy = w / 1600.0, h / 900.0
        gray = ensure_gray(screen_bgr)
        final_challenge = challenge_tap or self.get_scaled_challenge_point(w, h)

        rows_cfg = [
            (1, "Top", int(250 * sy), int(370 * sy), (int(800 * sx), int(310 * sy))),
            (2, "Middle", int(430 * sy), int(550 * sy), (int(800 * sx), int(485 * sy))),
            (3, "Bottom", int(605 * sy), int(725 * sy), (int(800 * sx), int(665 * sy))),
        ]
        slot_xs = [
            (int(730 * sx), int(825 * sx)),
            (int(830 * sx), int(925 * sx)),
            (int(930 * sx), int(1025 * sx)),
            (int(1030 * sx), int(1125 * sx)),
        ]

        opponents: list[OpponentCard] = []
        for idx, name, y1, y2, tap_pt in rows_cfg:
            hero_count = 0
            tot_b = 0.0
            tot_c = 0.0
            empty_flags: list[bool] = []
            for x1, x2 in slot_xs:
                lx, ty, rx, by = clamp_rect(x1, y1, x2, y2, w, h)
                roi = gray[ty:by, lx:rx]
                mean, std = cv2.meanStdDev(roi)
                bright = float(mean[0][0])
                contrast = float(std[0][0])
                is_empty = contrast < EMPTY_SLOT_STD_THRESHOLD or bright < EMPTY_SLOT_BRIGHTNESS_THRESHOLD
                empty_flags.append(is_empty)
                if not is_empty:
                    hero_count += 1
                tot_b += bright
                tot_c += contrast
            avg_b = tot_b / 4.0
            avg_c = tot_c / 4.0
            threat = hero_count * 1000.0 + avg_b * 0.5 + avg_c * 0.5
            opponents.append(
                OpponentCard(
                    index=idx,
                    name=name,
                    tap_point=tap_pt,
                    hero_count=hero_count,
                    threat_score=threat,
                    slot_empty_flags=empty_flags,
                )
            )

        # Apply ArenaMetaRules hero portrait recognition if enabled
        cfg = self._rules.get_config()
        has_active_rules = any(r.get("Enabled") and r.get("Heroes") for r in (cfg.get("Rules") or []))
        if cfg.get("Enabled", True) and (has_active_rules or int(cfg.get("DefaultTeamSlot", 0)) > 0):
            row_ys = [230, 392, 554]
            portrait_xs = [725, 828, 931, 1034]
            thresh = float(cfg.get("HeroMatchThreshold", 0.72))
            min_margin = float(cfg.get("HeroMatchMinMargin", 0.04))
            for card in opponents:
                if card.hero_count == 0:
                    continue
                detected: list[dict[str, Any]] = []
                ry = row_ys[card.index - 1]
                for s_idx in range(4):
                    if card.slot_empty_flags[s_idx]:
                        continue
                    lx, ty, rx, by = clamp_rect(
                        int(round(portrait_xs[s_idx] * sx)),
                        int(round(ry * sy)),
                        int(round((portrait_xs[s_idx] + 98) * sx)),
                        int(round((ry + 98) * sy)),
                        w,
                        h,
                    )
                    if rx - lx < 16 or by - ty < 16:
                        continue
                    m = self._portrait.match_crop(screen_bgr[ty:by, lx:rx])
                    if m.get("isEmpty") or not m.get("bestCode"):
                        continue
                    uncertain = m["bestScore"] < thresh or m["margin"] < min_margin
                    detected.append({
                        "slotIndex": s_idx,
                        "heroCode": m["bestCode"],
                        "heroName": m["bestName"],
                        "confidence": m["bestScore"],
                        "margin": m["margin"],
                        "isUncertain": uncertain,
                    })
                card.detected_heroes = detected
                decision = self._rules.evaluate_heroes(detected, profile_name, cfg)
                if decision["shouldSkip"]:
                    card.is_skipped = True
                    card.matched_rule_summary = decision["summary"]
                else:
                    card.recommended_team_slot = decision["teamSlot"]
                    card.matched_rule_summary = decision["summary"]

        valid = [o for o in opponents if not o.is_skipped]
        if not valid:
            return {
                "allSkipped": True,
                "bestIndex": 0,
                "tapPoint": None,
                "challengePoint": final_challenge,
                "opponents": opponents,
                "selectedTeamSlot": 0,
                "matchedRuleSummary": "",
                "reason": "Cả 3 đối thủ đều nằm trong danh sách Skip -> Cần làm mới danh sách.",
            }

        strat = (strategy or "weakest").strip().lower()
        direct_map = {"1": 0, "top": 0, "2": 1, "mid": 1, "middle": 1, "3": 2, "bot": 2, "bottom": 2}
        if strat in direct_map and not opponents[direct_map[strat]].is_skipped:
            picked = opponents[direct_map[strat]]
        else:
            min_heroes = min(o.hero_count for o in valid)
            cands = [o for o in valid if o.hero_count == min_heroes]
            min_threat = min(o.threat_score for o in cands)
            picked = sorted([c for c in cands if c.threat_score <= min_threat + 5.0], key=lambda c: c.index)[0]

        reason = f"Picked {picked.name} ({picked.hero_count}H, Threat {picked.threat_score:.1f})"
        if picked.matched_rule_summary:
            reason += f" | {picked.matched_rule_summary}"
        return {
            "allSkipped": False,
            "bestIndex": picked.index,
            "tapPoint": picked.tap_point,
            "challengePoint": final_challenge,
            "opponents": opponents,
            "selectedTeamSlot": picked.recommended_team_slot,
            "matchedRuleSummary": picked.matched_rule_summary,
            "reason": reason,
        }
