from unittest.mock import AsyncMock, patch

import pytest
from fastapi.testclient import TestClient

from backend.auth.session import SessionManager, compute_user_key, parse_ilias_user_identity
from backend.config import settings
from backend.main import app


def test_parse_ilias_user_identity_from_inputs():
    html = """
    <form>
      <input type="text" name="ext_account" value="1234567890@eduid.ch" />
      <input type="text" name="usr_login" value="m.fluckiger2" />
      <input type="email" name="usr_email" value="max.fluckiger@students.unibe.ch" />
      <input type="text" name="usr_firstname" value="Max" />
      <input type="text" name="usr_lastname" value="Fluckiger" />
    </form>
    """
    identity = parse_ilias_user_identity(html)
    assert identity["ext_account"] == "1234567890@eduid.ch"
    assert identity["user_login"] == "m.fluckiger2"
    assert identity["user_email"] == "max.fluckiger@students.unibe.ch"
    assert identity["display_name"] == "Max Fluckiger"
    assert identity["user_key"] == compute_user_key(user_email="MAX.FLUCKIGER@STUDENTS.UNIBE.CH")


def test_parse_ilias_user_identity_from_readonly_rows():
    html = """
    <div class="ilForm">
      <div class="form-group">
        <label class="control-label">Benutzername:</label>
        <div class="ilFormValue">a.student1</div>
      </div>
      <div class="form-group">
        <label class="control-label">E-Mail *</label>
        <div class="form-control-static">anna.student@students.unibe.ch</div>
      </div>
    </div>
    """
    identity = parse_ilias_user_identity(html)
    assert identity["user_login"] == "a.student1"
    assert identity["user_email"] == "anna.student@students.unibe.ch"
    assert identity["user_key"] == compute_user_key(user_email="ANNA.STUDENT@STUDENTS.UNIBE.CH")


def test_compute_user_key_priority_and_empty():
    assert compute_user_key() is None
    assert compute_user_key(user_id="not-a-number") is None
    k_uid = compute_user_key(user_id="42")
    k_login = compute_user_key(user_login="User1", user_id="42")
    k_ext = compute_user_key(ext_account="uid@eduid.ch", user_login="User1", user_id="42")
    k_email = compute_user_key(user_email="User@unibe.ch", ext_account="uid@eduid.ch", user_login="User1", user_id="42")
    assert len({k_uid, k_login, k_ext, k_email}) == 4
    assert k_email == compute_user_key(user_email="user@unibe.ch")


def test_cross_browser_sync_shares_user_key_and_rotates_on_same_initials(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, "sessions_dir", str(tmp_path))
    client = TestClient(app)

    alice_identity = {
        "user_key": compute_user_key(ext_account="alice@eduid.ch"),
        "display_name": "Alice Muster",
    }
    with (
        patch("backend.auth.session.SessionManager.verify_session", new_callable=AsyncMock, return_value=(True, "AM")),
        patch("backend.auth.session.SessionManager.resolve_user_identity", new_callable=AsyncMock, return_value=alice_identity),
    ):
        chrome = client.post("/api/auth/sync", json={"cookies": {"PHPSESSID": "chrome-sess"}, "source": "chrome"})
        firefox = client.post("/api/auth/sync", json={"cookies": {"PHPSESSID": "ff-sess"}, "source": "firefox"})

    assert chrome.status_code == 200
    assert firefox.status_code == 200
    c_data = chrome.json()
    f_data = firefox.json()
    assert c_data["session_id"] != f_data["session_id"]
    assert c_data["user_key"] == alice_identity["user_key"]
    assert f_data["user_key"] == alice_identity["user_key"]
    assert SessionManager(c_data["session_id"]).get_user_key() == alice_identity["user_key"]
    assert SessionManager(f_data["session_id"]).get_user_key() == alice_identity["user_key"]

    # Another user with identical initials ("AM") syncing on Chrome's session_id must rotate sid
    other_identity = {
        "user_key": compute_user_key(ext_account="anton@eduid.ch"),
        "display_name": None,
    }
    with (
        patch("backend.auth.session.SessionManager.verify_session", new_callable=AsyncMock, return_value=(True, "AM")),
        patch("backend.auth.session.SessionManager.resolve_user_identity", new_callable=AsyncMock, return_value=other_identity),
    ):
        other = client.post("/api/auth/sync", json={"cookies": {"PHPSESSID": "anton-sess"}, "session_id": c_data["session_id"]})

    assert other.status_code == 200
    o_data = other.json()
    assert o_data["session_id"] != c_data["session_id"]
    assert o_data["user_key"] == other_identity["user_key"]


def test_auth_status_returns_cached_and_lazy_user_key(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, "sessions_dir", str(tmp_path))
    sid = SessionManager.generate_session_id()
    SessionManager(sid).save_cookies({"PHPSESSID": "sess-1"})
    expected_key = compute_user_key(user_login="m.test")

    client = TestClient(app)
    with (
        patch("backend.auth.session.SessionManager.verify_session", new_callable=AsyncMock, return_value=(True, "MT")),
        patch(
            "backend.auth.session.SessionManager.resolve_user_identity",
            new_callable=AsyncMock,
            return_value={"user_key": expected_key, "display_name": "Max Test"},
        ) as mock_resolve,
    ):
        r1 = client.get("/api/auth/status", headers={"X-Session-Id": sid})
        r2 = client.get("/api/auth/status", headers={"X-Session-Id": sid})

    assert r1.status_code == 200
    assert r1.json()["user_key"] == expected_key
    assert r1.json()["user_name"] == "Max Test"
    assert r2.status_code == 200
    assert r2.json()["user_key"] == expected_key
    # Second /status call should use cached metadata without re-fetching profile
    assert mock_resolve.await_count == 1
