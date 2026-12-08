import asyncio
import json
from datetime import datetime, timezone
import time

from fastapi.testclient import TestClient
import pytest

from backend.config import Settings, settings
from backend.main import app
from backend.services import unisport_auth as auth
from backend.services import unisport_autosign as autosign
from backend.services import unisport_booking as booking
from backend.services import unisport_client as client_mod

BEGIN = '2028-12-01T18:00:00+01:00'
OPENS = '2020-01-01T10:00:00+00:00'


@pytest.fixture(autouse=True)
def isolated_unisport(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, 'coordination_dir', str(tmp_path / 'coordination'))
    monkeypatch.setattr(settings, 'unisport_enabled', True)


def _seed_account(session_token: str = 'a' * 43, subject: str = 'sub-1', affiliation: str = 'student@unibe.ch', *, expired: bool = False, with_refresh: bool = False):
    owner = auth.digest(session_token)
    state = 'state-' + subject
    now = time.time()
    data = {
        'phase': 'connected',
        'token': 'id-tok-' + subject,
        'subject': subject,
        'affiliation': affiliation,
        'name': 'Student',
        'expires_at': (now - 10) if expired else (now + 3600),
    }
    if with_refresh:
        data['refresh_token_enc'] = auth._encrypt_refresh('rt-' + subject)
    row_expires = now + (auth.REFRESH_TTL if with_refresh else 3600)
    with auth.database() as db:
        db.execute('INSERT OR REPLACE INTO connections VALUES (?, ?, ?, ?)', (owner, state, row_expires, json.dumps(data)))
    return session_token, owner, auth.digest(state + ':' + subject), affiliation


def _offer_payload(cost='None'):
    return {
        'id': 42,
        'title': 'Tennis Individual game',
        'sportName': 'Tennis',
        'offerNextDate': {'begin': BEGIN, 'end': '2028-12-01T19:00:00+01:00'},
        'registrationTimeSlot': {'begin': OPENS, 'end': BEGIN},
        'status': 1,
        'registration': 'Open',
        'requiresConfirmation': False,
        'generalInfos': [{'title': 'Costs', 'content': cost}],
        'dateString': '01.12.2026',
    }


def test_autosign_http_crud_and_tenant_isolation():
    tok1, _, scope1, aff1 = _seed_account('a' * 43, 'sub-1', 'student@unibe.ch')
    tok2, _, scope2, aff2 = _seed_account('b' * 43, 'sub-2', 'staff@unibe.ch')
    client = TestClient(app)
    h1 = {'X-Unisport-Session': tok1, 'X-Unisport-Scope': scope1, 'X-Unisport-Affiliation': aff1}
    h2 = {'X-Unisport-Session': tok2, 'X-Unisport-Scope': scope2, 'X-Unisport-Affiliation': aff2}

    res = client.post('/api/unisport/autosign', headers=h1, json={
        'offer_id': 42, 'begin': BEGIN, 'mode': 'once', 'opens': OPENS, 'title': 'Tennis',
    })
    assert res.status_code == 200
    rule = res.json()['rule']
    assert rule['status'] == 'scheduled' and rule['offer_id'] == 42

    assert len(client.get('/api/unisport/autosign', headers=h1).json()['items']) == 1
    assert client.get('/api/unisport/autosign', headers=h2).json()['items'] == []

    # Account 2 cannot delete Account 1's rule.
    assert client.delete('/api/unisport/autosign', headers=h2, params={'offer_id': 42, 'begin': BEGIN, 'mode': 'once'}).json()['deleted'] == 0
    assert len(client.get('/api/unisport/autosign', headers=h1).json()['items']) == 1

    assert client.delete('/api/unisport/autosign', headers=h1, params={'offer_id': 42, 'begin': BEGIN, 'mode': 'once'}).json()['deleted'] == 1
    assert client.get('/api/unisport/autosign', headers=h1).json()['items'] == []


def test_autosign_concurrency_setting_reads_environment(monkeypatch):
    monkeypatch.setenv('UNISPORT_AUTOSIGN_MAX_CONCURRENT_RULES', '3')

    configured = Settings(_env_file=None)

    assert configured.unisport_autosign_max_concurrent_rules == 3


@pytest.mark.anyio
@pytest.mark.parametrize('precondition_failed', [False, True])
async def test_execute_rule_books_free_daily_and_skips_paid(monkeypatch, precondition_failed):
    _, owner, scope, aff = _seed_account('c' * 43, 'sub-3', 'student@unibe.ch')
    past_opens = '2020-01-01T10:00:00+00:00'
    rule = autosign.upsert_rule(owner, scope, aff, offer_id=42, begin=BEGIN, mode='once', opens=past_opens, title='Tennis')

    cost = {'value': 'None'}
    writes = []
    application_reads = []

    class FakeClient:
        def __init__(self, account):
            self.registered = False
        async def __aenter__(self): return self
        async def __aexit__(self, *args): pass
        async def offer(self, offer_id, locale):
            raw = _offer_payload(cost['value'])
            if self.registered:
                raw['status'] = 8
            return raw
        async def applications(self, locale):
            application_reads.append(self.registered)
            if self.registered:
                return [{'id': 42, 'offerNextDate': {'begin': BEGIN}, 'status': 9, 'registration': 'Registered'}]
            return []
        async def mutate(self, operation, identifier, locale, **kwargs):
            writes.append(operation)
            self.registered = True
            if precondition_failed:
                raise booking.UnisportReadError('upstream_unavailable', status_code=412)
            return {'status': 'success'}

    fake = FakeClient(None)
    monkeypatch.setattr(booking, 'UnisportClient', lambda account: fake)

    # Paid offer is skipped without mutating.
    cost['value'] = 'CHF 15'
    assert await autosign.execute_rule(rule['id']) == 'skipped'
    assert writes == []

    # Re-arm as free and execute -> confirmed.
    cost['value'] = 'None'
    application_reads.clear()
    rule2 = autosign.upsert_rule(owner, scope, aff, offer_id=42, begin=BEGIN, mode='once', opens=past_opens, title='Tennis')
    assert await autosign.execute_rule(rule2['id']) == 'confirmed'
    assert writes == ['apply']
    assert application_reads == [False, True]


@pytest.mark.anyio
async def test_execute_rule_refreshes_expired_id_token_before_booking(monkeypatch):
    _, owner, scope, aff = _seed_account('d' * 43, 'sub-4', 'student@unibe.ch', expired=True, with_refresh=True)
    past_opens = '2020-01-01T10:00:00+00:00'
    rule = autosign.upsert_rule(owner, scope, aff, offer_id=42, begin=BEGIN, mode='once', opens=past_opens, title='Tennis')

    async def fake_provider(url, own, **kwargs):
        if url == auth.TOKEN:
            assert kwargs['data']['grant_type'] == 'refresh_token'
            return {'id_token': 'new-id-token', 'refresh_token': 'rt-new'}
        return {'keys': []}

    monkeypatch.setattr(auth, 'provider_json', fake_provider)
    monkeypatch.setattr(auth, 'validate_id_token', lambda tok, keys: {'sub': 'sub-4', 'exp': int(time.time()) + 3600})

    class FakeClient:
        def __init__(self, account):
            self.account = account
            self.registered = False
        async def __aenter__(self): return self
        async def __aexit__(self, *args): pass
        async def offer(self, offer_id, locale):
            assert self.account.id_token.get_secret_value() == 'new-id-token'
            raw = _offer_payload('None')
            if self.registered:
                raw['status'] = 8
            return raw
        async def applications(self, locale):
            if self.registered:
                return [{'id': 42, 'offerNextDate': {'begin': BEGIN}, 'status': 8, 'registration': 'Registered'}]
            return []
        async def mutate(self, operation, identifier, locale, **kwargs):
            self.registered = True
            return {'status': 'success'}

    fake_holder = {}
    def make_client(account):
        fake_holder['c'] = FakeClient(account)
        return fake_holder['c']
    monkeypatch.setattr(booking, 'UnisportClient', make_client)

    assert await autosign.execute_rule(rule['id']) == 'confirmed'


@pytest.mark.anyio
@pytest.mark.parametrize('submission', ['success', 'filled_before_post', 'precondition_failed'])
async def test_execute_series_rule_rearms_for_next_week(monkeypatch, submission):
    _, owner, scope, aff = _seed_account('e' * 43, 'sub-5', 'student@unibe.ch')
    past_opens = '2020-01-01T10:00:00+00:00'
    rule = autosign.upsert_rule(owner, scope, aff, offer_id=42, begin='', mode='series', opens=past_opens, title='Tennis')
    assert rule['opens_at'] is None

    class FakeClient:
        registered = False
        offer_reads = 0
        def __init__(self, account): pass
        async def __aenter__(self): return self
        async def __aexit__(self, *args): pass
        async def offer(self, offer_id, locale):
            FakeClient.offer_reads += 1
            raw = _offer_payload('None')
            if FakeClient.registered:
                raw['status'] = 8
            elif submission == 'filled_before_post' and FakeClient.offer_reads >= 3:
                raw['status'] = 6
            return raw
        async def applications(self, locale):
            if FakeClient.registered:
                return [{'id': 42, 'offerNextDate': {'begin': BEGIN}, 'status': 8, 'registration': 'Registered'}]
            return []
        async def mutate(self, operation, identifier, locale, **kwargs):
            if submission == 'precondition_failed':
                raise booking.UnisportReadError('upstream_unavailable', status_code=412)
            assert submission == 'success'
            FakeClient.registered = True
            return {'status': 'success'}

    monkeypatch.setattr(booking, 'UnisportClient', FakeClient)
    assert await autosign.execute_rule(rule['id']) == 'scheduled'
    saved = autosign.list_rules(owner, scope, aff)[0]
    assert saved['status'] == 'scheduled' and saved['opens_at'] is None
    assert saved['last_error'] == ('' if submission == 'success' else 'booking_unavailable')

    # A provider still advertising the just-booked occurrence cannot trigger
    # another booking. Then a newer authenticated window arms the same rule.
    with auth.database() as db:
        db.execute('UPDATE sport_autosign_rules SET next_attempt_at=0 WHERE id=?', (rule['id'],))
    await autosign.run_due_rules()
    assert autosign.list_rules(owner, scope, aff)[0]['opens_at'] is None

    next_begin = '2028-12-08T18:00:00+01:00'
    next_open = '2028-12-07T20:00:00+01:00'

    async def next_offer(self, offer_id, locale):
        return {**_offer_payload(), 'status': 2, 'offerNextDate': {'begin': next_begin},
                'registrationTimeSlot': {'begin': next_open, 'end': next_begin}}

    monkeypatch.setattr(FakeClient, 'offer', next_offer)
    with auth.database() as db:
        db.execute('UPDATE sport_autosign_rules SET next_attempt_at=0 WHERE id=?', (rule['id'],))
    await autosign.run_due_rules()
    assert autosign.list_rules(owner, scope, aff)[0]['opens_at'] == datetime.fromisoformat(next_open).timestamp()


@pytest.mark.anyio
async def test_dormant_series_waits_when_provider_window_is_stale(monkeypatch):
    _, owner, scope, aff = _seed_account()
    rule = autosign.upsert_rule(owner, scope, aff, offer_id=42, begin='', mode='series')
    calls = []

    class FakeClient:
        def __init__(self, account): pass
        async def __aenter__(self): return self
        async def __aexit__(self, *args): pass
        async def offer(self, offer_id, locale):
            calls.append(offer_id)
            return {**_offer_payload(), 'registrationTimeSlot': {'begin': OPENS, 'end': '2020-01-02T10:00:00Z'}}

    monkeypatch.setattr(booking, 'UnisportClient', FakeClient)
    await autosign.run_due_rules()
    await autosign.run_due_rules()
    saved = autosign.list_rules(owner, scope, aff)[0]
    assert calls == [42]
    assert saved['id'] == rule['id'] and saved['status'] == 'scheduled'
    assert saved['opens_at'] is None and saved['last_error'] == 'offer_changed'


@pytest.mark.anyio
async def test_due_rules_retry_fast_and_run_concurrently(monkeypatch):
    monkeypatch.setattr(settings, 'unisport_autosign_max_concurrent_rules', 2)
    _, owner, scope, aff = _seed_account('f' * 43, 'sub-6', 'student@unibe.ch')
    opens = datetime.fromtimestamp(time.time() - 1, timezone.utc).isoformat()
    rules = [
        autosign.upsert_rule(
            owner, scope, aff, offer_id=42 + index, begin=BEGIN,
            mode='once', opens=opens, title='Tennis',
        )
        for index in range(3)
    ]
    active = 0
    max_active = 0

    async def unavailable(rule_id):
        nonlocal active, max_active
        active += 1
        max_active = max(max_active, active)
        await asyncio.sleep(0.01)
        active -= 1
        assert autosign._schedule_open_retry(rule_id, 0) == autosign.OPEN_RETRY_DELAYS[0]
        return 'scheduled'

    monkeypatch.setattr(autosign, 'execute_rule', unavailable)
    wait = await autosign.run_due_rules()

    assert 0.2 <= wait <= autosign.OPEN_RETRY_DELAYS[0]
    assert max_active == 2


def test_open_retry_delay_sequence_is_persisted():
    _, owner, scope, aff = _seed_account('g' * 43, 'sub-7', 'student@unibe.ch')
    rule = autosign.upsert_rule(
        owner, scope, aff, offer_id=51, begin=BEGIN, mode='once',
        opens='2020-01-01T10:00:00+00:00', title='Tennis',
    )

    delays = []
    for retry_count in range(len(autosign.OPEN_RETRY_DELAYS)):
        delay = autosign._schedule_open_retry(rule['id'], retry_count)
        delays.append(delay)

    assert tuple(delays) == (0.5, 1.0, 3.0, 5.0, 10.0, 30.0)
    assert autosign._schedule_open_retry(rule['id'], len(delays)) is None
    with auth.database() as db:
        retry_count, next_attempt_at = db.execute(
            'SELECT retry_count, next_attempt_at FROM sport_autosign_rules WHERE id=?',
            (rule['id'],),
        ).fetchone()
    assert retry_count == len(delays)
    assert next_attempt_at is not None


def test_existing_autosign_table_migrates_retry_columns():
    with auth.database() as db:
        db.execute(
            '''CREATE TABLE sport_autosign_rules (
                id TEXT PRIMARY KEY, owner TEXT NOT NULL, scope TEXT NOT NULL,
                affiliation TEXT NOT NULL, offer_id INTEGER NOT NULL, begin TEXT NOT NULL,
                mode TEXT NOT NULL, opens_at REAL, locale TEXT NOT NULL DEFAULT 'en',
                title TEXT NOT NULL DEFAULT '', status TEXT NOT NULL,
                last_error TEXT NOT NULL DEFAULT '', last_run_at REAL,
                last_intent TEXT NOT NULL DEFAULT '', created_at REAL NOT NULL,
                updated_at REAL NOT NULL,
                UNIQUE(owner, scope, affiliation, offer_id, begin, mode)
            )'''
        )
        autosign._tables(db)
        columns = {row[1] for row in db.execute('PRAGMA table_info(sport_autosign_rules)')}

    assert {'retry_count', 'next_attempt_at'} <= columns
