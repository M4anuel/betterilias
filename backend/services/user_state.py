import json
import re
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, Literal, Optional

from backend.config import settings
from backend.coordination import atomic_json, coordinated

SyncDecision = Literal["unset", "enabled", "disabled"]
_MAX_CUSTOMIZATION_KEYS = 250
_MAX_PAYLOAD_BYTES = 262_144  # 256 KiB


def sanitize_user_key(user_key: str) -> str:
    """Validate an opaque user_key to prevent path traversal."""
    if not user_key or not re.fullmatch(r"[a-zA-Z0-9_-]{8,128}", str(user_key)):
        raise ValueError("Invalid user_key")
    return str(user_key)


class UserStateStore:
    """
    Per-user persistent state keyed by canonical `user_key`.
    Stores:
      - `autologins`: mandatory per-user autologin entries (always persisted).
      - `customizations`: opt-in cross-device UI customization sync state.
      - `unisport_preferences`: account-owned UniSport preferences, always persisted.
    """

    def _user_file(self, user_key: str) -> Path:
        safe_key = sanitize_user_key(user_key)
        return settings.users_path / f"{safe_key}.json"

    def _read_raw(self, path: Path) -> Dict[str, Any]:
        if not path.exists():
            return {}
        try:
            return json.loads(path.read_text(encoding="utf-8"))
        except Exception:
            return {}

    def _default_record(self, user_key: str) -> Dict[str, Any]:
        return {
            "user_key": user_key,
            "autologins": {},
            "customizations": {
                "sync_decision": "unset",
                "updated_at": None,
                "settings": {},
            },
        }

    # ---------------------------------------------------------
    # Opt-in Cross-Device Customizations
    # ---------------------------------------------------------
    def get_customizations(self, user_key: str) -> Dict[str, Any]:
        path = self._user_file(user_key)
        data = self._read_raw(path)
        cust = data.get("customizations") or {}
        decision = cust.get("sync_decision")
        if decision not in ("unset", "enabled", "disabled"):
            decision = "unset"
        return {
            "sync_decision": decision,
            "updated_at": cust.get("updated_at"),
            "settings": dict(cust.get("settings") or {}) if decision == "enabled" else {},
            "conflict_disabled": False,
        }

    def get_unisport_preferences(self, user_key: str) -> Dict[str, Any]:
        data = self._read_raw(self._user_file(user_key))
        preferences = data.get("unisport_preferences") or {}
        if not isinstance(preferences, dict):
            preferences = {}
        if not preferences.get("updated_at"):
            # Migrate preferences saved by the earlier opt-in customization-sync implementation.
            legacy_raw = ((data.get("customizations") or {}).get("settings") or {}).get(
                "betterilias_unisport_preferences_sync"
            )
            if isinstance(legacy_raw, str):
                try:
                    legacy = json.loads(legacy_raw)
                    if isinstance(legacy, dict):
                        preferences = {**legacy, "updated_at": None}
                except (TypeError, ValueError):
                    pass
        return {
            "sports": preferences.get("sports", []),
            "offers": preferences.get("offers", []),
            "reminders": preferences.get("reminders", []),
            "autoSignIn": preferences.get("autoSignIn", []),
            "updated_at": preferences.get("updated_at"),
        }

    @coordinated(lambda self, user_key, **_: "user_state:" + sanitize_user_key(user_key))
    def set_unisport_preferences(self, user_key: str, *, preferences: Dict[str, Any]) -> Dict[str, Any]:
        path = self._user_file(user_key)
        path.parent.mkdir(parents=True, exist_ok=True)
        record = self._read_raw(path) or self._default_record(user_key)
        record["unisport_preferences"] = {
            **preferences,
            "updated_at": datetime.now(timezone.utc).isoformat(),
        }
        atomic_json(path, record)
        return dict(record["unisport_preferences"])

    @coordinated(lambda self, user_key, **_: "user_state:" + sanitize_user_key(user_key))
    def update_customizations(
        self,
        user_key: str,
        *,
        sync_decision: Optional[SyncDecision] = None,
        settings_patch: Optional[Dict[str, Any]] = None,
        replace: bool = False,
        expected_decision: Optional[SyncDecision] = None,
    ) -> Dict[str, Any]:
        path = self._user_file(user_key)
        path.parent.mkdir(parents=True, exist_ok=True)
        record = self._read_raw(path) or self._default_record(user_key)
        cust = record.setdefault("customizations", {"sync_decision": "unset", "updated_at": None, "settings": {}})
        current_decision = cust.get("sync_decision")
        if current_decision not in ("unset", "enabled", "disabled"):
            current_decision = "unset"

        # If another device turned sync off while this client was enabled, inform the client.
        if expected_decision == "enabled" and current_decision == "disabled" and sync_decision != "enabled":
            return {
                "sync_decision": "disabled",
                "updated_at": cust.get("updated_at"),
                "settings": {},
                "conflict_disabled": True,
            }

        next_decision = sync_decision if sync_decision in ("unset", "enabled", "disabled") else current_decision
        now = datetime.now(timezone.utc).isoformat()

        if next_decision == "disabled":
            cust["sync_decision"] = "disabled"
            cust["updated_at"] = now
            cust["settings"] = {}
        elif next_decision == "enabled":
            cust["sync_decision"] = "enabled"
            cust["updated_at"] = now
            current_settings = {} if replace else dict(cust.get("settings") or {})
            if settings_patch:
                for k, v in settings_patch.items():
                    if not isinstance(k, str) or len(k) > 160:
                        continue
                    if v is None:
                        current_settings.pop(k, None)
                    else:
                        current_settings[k] = v
            if len(current_settings) > _MAX_CUSTOMIZATION_KEYS:
                raise ValueError("Too many customization keys")
            if len(json.dumps(current_settings, ensure_ascii=False).encode("utf-8")) > _MAX_PAYLOAD_BYTES:
                raise ValueError("Customization payload too large")
            cust["settings"] = current_settings
        else:
            cust["sync_decision"] = "unset"

        atomic_json(path, record)
        return {
            "sync_decision": cust["sync_decision"],
            "updated_at": cust.get("updated_at"),
            "settings": dict(cust.get("settings") or {}) if cust["sync_decision"] == "enabled" else {},
            "conflict_disabled": False,
        }

    # ---------------------------------------------------------
    # Mandatory Per-User Autologin Storage
    # ---------------------------------------------------------
    def get_autologins(self, user_key: str) -> Dict[str, Any]:
        path = self._user_file(user_key)
        data = self._read_raw(path)
        return dict(data.get("autologins") or {})

    @coordinated(lambda self, user_key, *_, **__: "user_state:" + sanitize_user_key(user_key))
    def set_autologin(self, user_key: str, provider: str, entry: Dict[str, Any]) -> Dict[str, Any]:
        if not provider or not re.fullmatch(r"[a-zA-Z0-9_-]{1,64}", provider):
            raise ValueError("Invalid autologin provider")
        path = self._user_file(user_key)
        path.parent.mkdir(parents=True, exist_ok=True)
        record = self._read_raw(path) or self._default_record(user_key)
        autologins = record.setdefault("autologins", {})
        autologins[provider] = {
            **entry,
            "updated_at": datetime.now(timezone.utc).isoformat(),
        }
        atomic_json(path, record)
        return dict(autologins)

    @coordinated(lambda self, user_key, *_, **__: "user_state:" + sanitize_user_key(user_key))
    def delete_autologin(self, user_key: str, provider: str) -> Dict[str, Any]:
        path = self._user_file(user_key)
        if not path.exists():
            return {}
        record = self._read_raw(path) or self._default_record(user_key)
        autologins = record.setdefault("autologins", {})
        autologins.pop(provider, None)
        atomic_json(path, record)
        return dict(autologins)


user_state_store = UserStateStore()
