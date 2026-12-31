"""Persistent storage for Workflows, DailyHistory, ArenaMetaRules, and Engine Settings."""

from __future__ import annotations

import json
import os
import threading
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any

DATA_ROOT = Path(os.environ.get("HAUTO_DATA_DIR", "/data"))
WORKFLOWS_DIR = DATA_ROOT / "Workflows"
IMAGES_DIR = DATA_ROOT / "Images"
HERO_ICONS_DIR = DATA_ROOT / "Data" / "HeroIcons"
BASE_CACHE_DIR = DATA_ROOT / "Data" / "BaseCache"
DAILY_HISTORY_PATH = DATA_ROOT / "DailyHistory.json"
ARENA_RULES_PATH = DATA_ROOT / "ArenaMetaRules.json"
SETTINGS_PATH = DATA_ROOT / "Settings.json"


def _atomic_write_json(path: Path, payload: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(payload, indent=2, ensure_ascii=False), encoding="utf-8")
    tmp.replace(path)


def get_cycle_key(now_local: datetime, reset_hour: int = 17) -> str:
    h = max(0, min(23, int(reset_hour)))
    cycle_date = now_local.date() if now_local.hour >= h else (now_local.date() - timedelta(days=1))
    return cycle_date.strftime("%Y-%m-%d")


class DailyHistoryStore:
    MAX_RETENTION_DAYS = 7

    def __init__(self, file_path: Path = DAILY_HISTORY_PATH):
        self._path = file_path
        self._lock = threading.Lock()
        self._entries: dict[str, dict[str, Any]] = {}
        self._load()

    def _load(self) -> None:
        with self._lock:
            if not self._path.exists():
                self._entries = {}
                return
            try:
                raw = json.loads(self._path.read_text(encoding="utf-8-sig"))
                entries = raw.get("Entries") or raw.get("entries") or {}
                if isinstance(entries, dict):
                    self._entries = entries
            except Exception:
                self._entries = {}

    def _save_locked(self) -> None:
        _atomic_write_json(self._path, {"Version": 1, "Entries": self._entries})

    def _prune_locked(self, today: datetime) -> None:
        cutoff = (today - timedelta(days=self.MAX_RETENTION_DAYS)).strftime("%Y-%m-%d")
        stale = [k for k, v in self._entries.items() if str(v.get("CycleKey", "")) < cutoff]
        for k in stale:
            self._entries.pop(k, None)

    @staticmethod
    def _key(profile_name: str, task_key: str) -> str:
        return f"{profile_name.strip()}::{task_key.strip()}"

    def is_task_done(self, profile_name: str, task_key: str, reset_hour: int = 17) -> bool:
        if not profile_name.strip() or not task_key.strip():
            return False
        now = datetime.now()
        cycle = get_cycle_key(now, reset_hour)
        key = self._key(profile_name, task_key).lower()
        with self._lock:
            for k, rec in self._entries.items():
                if k.lower() == key and rec.get("CycleKey") == cycle:
                    return True
        return False

    def mark_task_done(self, profile_name: str, task_key: str, reset_hour: int = 17, note: str = "") -> None:
        if not profile_name.strip() or not task_key.strip():
            return
        now = datetime.now()
        cycle = get_cycle_key(now, reset_hour)
        key = self._key(profile_name, task_key)
        with self._lock:
            # Remove case-variant duplicate if any
            for existing in list(self._entries.keys()):
                if existing.lower() == key.lower() and existing != key:
                    self._entries.pop(existing, None)
            self._entries[key] = {
                "ProfileName": profile_name.strip(),
                "TaskKey": task_key.strip(),
                "CycleKey": cycle,
                "CompletedAtLocal": now.isoformat(timespec="seconds"),
                "Note": (note or "").strip(),
            }
            self._prune_locked(now)
            self._save_locked()

    def clear_all(self) -> int:
        with self._lock:
            count = len(self._entries)
            self._entries.clear()
            self._save_locked()
            return count

    def clear_task_today(self, task_key: str, reset_hour: int = 17) -> int:
        now = datetime.now()
        cycle = get_cycle_key(now, reset_hour)
        removed = 0
        with self._lock:
            for k in list(self._entries.keys()):
                rec = self._entries[k]
                if rec.get("CycleKey") == cycle and str(rec.get("TaskKey", "")).lower() == task_key.strip().lower():
                    self._entries.pop(k, None)
                    removed += 1
            if removed > 0:
                self._save_locked()
        return removed

    def get_overview(self, reset_hour: int = 17) -> dict[str, Any]:
        now = datetime.now()
        cycle = get_cycle_key(now, reset_hour)
        with self._lock:
            today_records = [r for r in self._entries.values() if r.get("CycleKey") == cycle]

        def names_for(task_key: str) -> list[str]:
            found = {
                str(r.get("ProfileName", "")).strip()
                for r in today_records
                if str(r.get("TaskKey", "")).lower() == task_key
            }
            return sorted(n for n in found if n)

        shop = names_for("shop_daily_energy")
        pet = names_for("pet_summon")
        guild = names_for("guild_daily")
        summary = (
            f"Chu kỳ {cycle} (reset {reset_hour:02d}:00) • "
            f"Shop: {len(shop)} | Pet: {len(pet)} | Guild: {len(guild)}"
        )
        return {
            "cycleKey": cycle,
            "resetHour": reset_hour,
            "summary": summary,
            "tasks": {
                "shop_daily_energy": shop,
                "pet_summon": pet,
                "guild_daily": guild,
            },
            "records": today_records,
        }


class WorkflowFileStore:
    def __init__(self, workflows_dir: Path = WORKFLOWS_DIR):
        self._dir = workflows_dir

    def list_workflows(self) -> list[dict[str, Any]]:
        if not self._dir.exists():
            return []
        items: list[dict[str, Any]] = []
        for path in sorted(self._dir.glob("*.txt")):
            stat = path.stat()
            items.append({
                "name": path.stem,
                "filename": path.name,
                "sizeBytes": stat.st_size,
                "updatedAt": datetime.fromtimestamp(stat.st_mtime).isoformat(timespec="seconds"),
            })
        return items

    def resolve_path(self, name: str) -> Path:
        clean = name.strip()
        if clean.lower().endswith(".txt"):
            clean = clean[:-4]
        if not clean or "/" in clean or "\\" in clean or ".." in clean:
            raise ValueError(f"Invalid workflow name: {name!r}")
        # Case-insensitive match existing file first
        if self._dir.exists():
            for p in self._dir.glob("*.txt"):
                if p.stem.lower() == clean.lower():
                    return p
        return self._dir / f"{clean}.txt"

    def read_workflow(self, name: str) -> str:
        p = self.resolve_path(name)
        if not p.exists():
            raise FileNotFoundError(f"Workflow not found: {name}")
        return p.read_text(encoding="utf-8-sig")

    def save_workflow(self, name: str, content: str) -> Path:
        self._dir.mkdir(parents=True, exist_ok=True)
        p = self.resolve_path(name)
        p.write_text(content, encoding="utf-8")
        return p


class SettingsStore:
    DEFAULT_SETTINGS: dict[str, Any] = {
        "enableVisionAi": False,
        "visionApiBaseUrl": "",
        "visionModel": "",
        "visionApiKey": "",
        "visionTimeoutSec": 25,
    }

    def __init__(self, file_path: Path = SETTINGS_PATH):
        self._path = file_path
        self._lock = threading.Lock()
        self._data = dict(self.DEFAULT_SETTINGS)
        self._load()

    def _load(self) -> None:
        with self._lock:
            if not self._path.exists():
                return
            try:
                loaded = json.loads(self._path.read_text(encoding="utf-8-sig"))
                if isinstance(loaded, dict):
                    merged = dict(self.DEFAULT_SETTINGS)
                    merged.update(loaded)
                    self._data = merged
            except Exception:
                pass

    def get(self, redact_key: bool = False) -> dict[str, Any]:
        with self._lock:
            out = dict(self._data)
        if redact_key and out.get("visionApiKey"):
            out["visionApiKeySet"] = True
            out["visionApiKey"] = ""
        elif redact_key:
            out["visionApiKeySet"] = False
        return out

    def save(self, patch: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            next_data = dict(self._data)
            for k in ("enableVisionAi", "visionApiBaseUrl", "visionModel", "visionTimeoutSec"):
                if k in patch:
                    next_data[k] = patch[k]
            if "visionApiKey" in patch and patch["visionApiKey"]:
                next_data["visionApiKey"] = str(patch["visionApiKey"]).strip()
            elif patch.get("clearVisionApiKey"):
                next_data["visionApiKey"] = ""
            self._data = next_data
            _atomic_write_json(self._path, self._data)
        return self.get(redact_key=True)
