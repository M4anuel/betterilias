import json

from fastapi.testclient import TestClient

from backend.auth.session import SessionManager, compute_user_key
from backend.config import settings
from backend.main import app


def _create_session_for_user(user_key: str, php_sess_id: str) -> str:
    sid = SessionManager.generate_session_id()
    SessionManager(sid).save_cookies(
        {"PHPSESSID": php_sess_id},
        metadata={"user_key": user_key, "user_name": "Test User"},
    )
    return sid


def test_mandatory_autologins_persist_across_browsers_and_ignore_sync_toggle(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, "sessions_dir", str(tmp_path / "sessions"))
    monkeypatch.setattr(settings, "users_dir", str(tmp_path / "users"))

    user_key = compute_user_key(user_email="alice@students.unibe.ch")
    chrome_sid = _create_session_for_user(user_key, "chrome-php")
    firefox_sid = _create_session_for_user(user_key, "firefox-php")
    client = TestClient(app)

    # Even with customization sync explicitly disabled, autologin storage is mandatory
    dis = client.put(
        "/api/user/customizations",
        headers={"X-Session-Id": chrome_sid},
        json={"sync_decision": "disabled"},
    )
    assert dis.status_code == 200
    assert dis.json()["sync_decision"] == "disabled"

    put_res = client.put(
        "/api/user/autologins/unisport",
        headers={"X-Session-Id": chrome_sid},
        json={"enabled": True, "metadata": {"reminder": True}},
    )
    assert put_res.status_code == 200
    assert put_res.json()["autologins"]["unisport"]["enabled"] is True

    # Visible immediately from another browser for the same user_key
    get_res = client.get("/api/user/autologins", headers={"X-Session-Id": firefox_sid})
    assert get_res.status_code == 200
    assert get_res.json()["autologins"]["unisport"]["enabled"] is True

    del_res = client.delete("/api/user/autologins/unisport", headers={"X-Session-Id": firefox_sid})
    assert del_res.status_code == 200
    assert "unisport" not in del_res.json()["autologins"]


def test_customization_sync_cross_device_and_disable_conflict(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, "sessions_dir", str(tmp_path / "sessions"))
    monkeypatch.setattr(settings, "users_dir", str(tmp_path / "users"))

    user_key = compute_user_key(user_email="bob@students.unibe.ch")
    browser_a = _create_session_for_user(user_key, "php-a")
    browser_b = _create_session_for_user(user_key, "php-b")
    client = TestClient(app)

    # Initially unset
    init_a = client.get("/api/user/customizations", headers={"X-Session-Id": browser_a})
    assert init_a.status_code == 200
    assert init_a.json()["sync_decision"] == "unset"
    assert init_a.json()["settings"] == {}

    # Browser A enables sync with initial customizations
    en_a = client.put(
        "/api/user/customizations",
        headers={"X-Session-Id": browser_a},
        json={
            "sync_decision": "enabled",
            "settings": {"ilias_sidebar_order_HS2026": '["101","divider_1","102"]'},
        },
    )
    assert en_a.status_code == 200
    assert en_a.json()["sync_decision"] == "enabled"

    # Browser B logs in and sees sync is already enabled + receives settings
    get_b = client.get("/api/user/customizations", headers={"X-Session-Id": browser_b})
    assert get_b.status_code == 200
    assert get_b.json()["sync_decision"] == "enabled"
    assert get_b.json()["settings"]["ilias_sidebar_order_HS2026"] == '["101","divider_1","102"]'

    # Browser A disables sync
    dis_a = client.put(
        "/api/user/customizations",
        headers={"X-Session-Id": browser_a},
        json={"sync_decision": "disabled"},
    )
    assert dis_a.status_code == 200
    assert dis_a.json()["sync_decision"] == "disabled"
    assert dis_a.json()["settings"] == {}

    # Browser B tries to push a change while still thinking sync is enabled -> conflict_disabled
    push_b = client.put(
        "/api/user/customizations",
        headers={"X-Session-Id": browser_b},
        json={
            "expected_decision": "enabled",
            "settings": {"betterilias_theme_mode": "dark"},
        },
    )
    assert push_b.status_code == 200
    body_b = push_b.json()
    assert body_b["sync_decision"] == "disabled"
    assert body_b["conflict_disabled"] is True
    assert body_b["settings"] == {}


def test_unisport_preferences_persist_across_browser_sessions(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, "sessions_dir", str(tmp_path / "sessions"))
    monkeypatch.setattr(settings, "users_dir", str(tmp_path / "users"))

    user_key = compute_user_key(user_email="unisport@students.unibe.ch")
    browser_a = _create_session_for_user(user_key, "unisport-browser-a")
    browser_b = _create_session_for_user(user_key, "unisport-browser-b")
    client = TestClient(app)
    preferences = {
        "sports": [{"name": "Beachvolleyball", "offerIds": [5778, 5779]}],
        "offers": [5778],
        "reminders": [{"id": 5778, "title": "Beachvolleyball", "opens": "2026-12-02T14:30:00+01:00"}],
        "autoSignIn": ["5778:2026-12-03T18:00:00+01:00"],
    }

    saved = client.put("/api/user/unisport-preferences", headers={"X-Session-Id": browser_a}, json=preferences)
    assert saved.status_code == 200
    assert {key: saved.json()[key] for key in preferences} == preferences
    assert saved.json()["updated_at"]

    disabled = client.put(
        "/api/user/customizations",
        headers={"X-Session-Id": browser_a},
        json={"sync_decision": "disabled"},
    )
    assert disabled.status_code == 200

    loaded = client.get("/api/user/unisport-preferences", headers={"X-Session-Id": browser_b})
    assert loaded.status_code == 200
    assert {key: loaded.json()[key] for key in preferences} == preferences
    assert loaded.json()["updated_at"] == saved.json()["updated_at"]


def test_unisport_preferences_read_legacy_customization_value(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, "sessions_dir", str(tmp_path / "sessions"))
    monkeypatch.setattr(settings, "users_dir", str(tmp_path / "users"))

    user_key = compute_user_key(user_email="legacy-unisport@students.unibe.ch")
    session_id = _create_session_for_user(user_key, "legacy-unisport-browser")
    client = TestClient(app)
    legacy = {
        "sports": [{"name": "Tennis", "offerIds": [28119]}],
        "offers": [28119], "reminders": [], "autoSignIn": [],
    }
    enabled = client.put(
        "/api/user/customizations",
        headers={"X-Session-Id": session_id},
        json={"sync_decision": "enabled", "settings": {
            "betterilias_unisport_preferences_sync": json.dumps(legacy),
        }},
    )
    assert enabled.status_code == 200

    loaded = client.get("/api/user/unisport-preferences", headers={"X-Session-Id": session_id})
    assert loaded.status_code == 200
    assert {key: loaded.json()[key] for key in legacy} == legacy
    assert loaded.json()["updated_at"] is None


def test_user_state_requires_authenticated_session():
    client = TestClient(app)
    res = client.get("/api/user/customizations")
    assert res.status_code == 401


def test_calendar_custom_entries_sync_across_browsers_when_enabled(tmp_path, monkeypatch):
    from backend.services.calendar_service import calendar_service

    monkeypatch.setattr(settings, "sessions_dir", str(tmp_path / "sessions"))
    monkeypatch.setattr(settings, "users_dir", str(tmp_path / "users"))
    monkeypatch.setattr(calendar_service, "storage_dir", tmp_path / "calendar")
    monkeypatch.setattr(calendar_service, "tenants_dir", tmp_path / "calendar" / "tenants")
    (tmp_path / "calendar" / "tenants").mkdir(parents=True, exist_ok=True)

    user_key = compute_user_key(user_email="cal@students.unibe.ch")
    browser_a = _create_session_for_user(user_key, "php-cal-a")
    browser_b = _create_session_for_user(user_key, "php-cal-b")
    client = TestClient(app)

    # Create a custom schedule rule on Browser A before enabling sync
    create_a = client.post(
        "/api/calendar/rules",
        headers={"X-Session-Id": browser_a},
        json={
            "course_ref_id": "custom_unisport",
            "course_title": "Unisport Yoga",
            "semester": "HS2026",
            "title": "Yoga Session",
            "weekdays": [2],
            "start_time": "18:00",
            "end_time": "19:30",
            "start_date": "2026-09-21",
            "end_date": "2026-12-18",
        },
    )
    assert create_a.status_code == 200
    assert len(create_a.json()["rules"]) == 1

    # Browser B does not see it yet while sync is unset
    get_b_before = client.get("/api/calendar", headers={"X-Session-Id": browser_b})
    assert get_b_before.status_code == 200
    assert len(get_b_before.json()["rules"]) == 0

    # Browser A enables sync -> migrates Browser A's calendar state to user_<user_key>
    en = client.put(
        "/api/user/customizations",
        headers={"X-Session-Id": browser_a},
        json={"sync_decision": "enabled"},
    )
    assert en.status_code == 200

    # Browser B now sees the custom calendar rule automatically
    get_b_after = client.get("/api/calendar", headers={"X-Session-Id": browser_b})
    assert get_b_after.status_code == 200
    rules_b = get_b_after.json()["rules"]
    assert len(rules_b) == 1
    assert rules_b[0]["title"] == "Yoga Session"
