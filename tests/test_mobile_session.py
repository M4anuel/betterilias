from unittest.mock import AsyncMock

from fastapi.testclient import TestClient

from backend.api.deps import get_ilias_client, get_session_manager
from backend.auth.session import SessionManager
from backend.config import settings
from backend.main import app
from backend.schemas import AuthStatus


def test_mobile_session_reuses_current_tenant_key(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, 'sessions_dir', str(tmp_path))
    manager = SessionManager(session_id='desktop-test-key')
    manager.save_cookies({'PHPSESSID': 'dummy-cookie'})
    before = manager.cookie_file.read_bytes()
    service = AsyncMock()
    service.get_auth_status.return_value = AuthStatus(authenticated=True, cookies_present=True)
    app.dependency_overrides[get_session_manager] = lambda: manager
    app.dependency_overrides[get_ilias_client] = lambda: service
    try:
        response = TestClient(app).post('/api/auth/mobile-session')
        assert response.status_code == 200
        assert response.headers['cache-control'] == 'no-store'
        assert response.json()['expires_in'] == 60
        assert 'session_id' not in response.json()
        token = response.json()['handoff_token']
        claimed = TestClient(app).post('/api/auth/claim', json={'token': token})
        assert claimed.json() == {'session_id': 'desktop-test-key'}
        assert TestClient(app).post('/api/auth/claim', json={'token': token}).status_code == 401
        assert manager.cookie_file.read_bytes() == before
        assert len(list(tmp_path.glob('*.json'))) == 1
    finally:
        app.dependency_overrides.pop(get_session_manager, None)
        app.dependency_overrides.pop(get_ilias_client, None)


def test_expired_session_cannot_be_shared(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, 'sessions_dir', str(tmp_path))
    manager = SessionManager(session_id='expired-test-key')
    service = AsyncMock()
    service.get_auth_status.return_value = AuthStatus(authenticated=False, cookies_present=False)
    app.dependency_overrides[get_session_manager] = lambda: manager
    app.dependency_overrides[get_ilias_client] = lambda: service
    try:
        response = TestClient(app).post('/api/auth/mobile-session')
        assert response.status_code == 401
        assert 'session_id' not in response.json()
        assert list(tmp_path.glob('*.json')) == []
    finally:
        app.dependency_overrides.pop(get_session_manager, None)
        app.dependency_overrides.pop(get_ilias_client, None)


def test_mobile_session_clones_unisport_refresh_token_independently(tmp_path, monkeypatch):
    import json
    import time
    from backend.services import unisport_auth as auth

    monkeypatch.setattr(settings, 'sessions_dir', str(tmp_path / 'sessions'))
    monkeypatch.setattr(settings, 'coordination_dir', str(tmp_path / 'coordination'))
    manager = SessionManager(session_id='desktop-unisport-key')
    manager.save_cookies({'PHPSESSID': 'dummy-cookie'})

    desktop_cred = 'A' * 43
    desktop_owner = auth.digest(desktop_cred)
    now = time.time()
    data = {
        'phase': 'connected',
        'token': 'id-tok',
        'subject': 'sub-mobile',
        'affiliation': 'student@unibe.ch',
        'expires_at': now + 3600,
        'refresh_token_enc': auth._encrypt_refresh('rt-mobile-test'),
    }
    with auth.database() as db:
        db.execute('INSERT OR REPLACE INTO connections VALUES (?, ?, ?, ?)',
                   (desktop_owner, 'state-1', now + auth.REFRESH_TTL, json.dumps(data)))

    service = AsyncMock()
    service.get_auth_status.return_value = AuthStatus(authenticated=True, cookies_present=True)
    app.dependency_overrides[get_session_manager] = lambda: manager
    app.dependency_overrides[get_ilias_client] = lambda: service
    try:
        res = TestClient(app).post('/api/auth/mobile-session', headers={'X-Unisport-Session': desktop_cred})
        assert res.status_code == 200
        claimed = TestClient(app).post('/api/auth/claim', json={'token': res.json()['handoff_token']})
        assert claimed.status_code == 200
        body = claimed.json()
        assert body['session_id'] == 'desktop-unisport-key'
        mobile_cred = body['unisport_session']
        assert len(mobile_cred) == 43
        assert mobile_cred != desktop_cred

        # Mobile credential has the offline refresh token and survives desktop disconnect
        auth.disconnect(desktop_owner)
        mobile_record = auth._raw_record(auth.digest(mobile_cred))
        assert mobile_record is not None
        assert mobile_record[2]['refresh_token_enc'] == data['refresh_token_enc']
    finally:
        app.dependency_overrides.pop(get_session_manager, None)
        app.dependency_overrides.pop(get_ilias_client, None)
