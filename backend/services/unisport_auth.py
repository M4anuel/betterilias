"""Companion-assisted SWITCH prototype. No ILIAS credentials stored.

Transactions and connections share the local coordination volume across workers.
Only hashes of browser capabilities are stored; provider tokens stay server-side
and OIDC refresh tokens are encrypted at rest with a local Fernet key.
"""
import base64
from contextlib import contextmanager
import hashlib
import hmac
import json
import os
import secrets
import sqlite3
import time
from urllib.parse import urlencode, urlsplit, parse_qsl

from cryptography.fernet import Fernet, InvalidToken
import httpx
import jwt

from backend.config import settings
from backend.coordination import SharedLock
from backend.outbound_budget import OutboundBudget
from backend.outbound_network import EgressTransport
from backend.outbound_targets import TargetPolicy

ISSUER = 'https://login.eduid.ch/'
AUTHORIZE = ISSUER + 'idp/profile/oidc/authorize'
TOKEN = ISSUER + 'idp/profile/oidc/token'
REVOCATION = ISSUER + 'idp/profile/oauth2/revocation'
JWKS = ISSUER + 'idp/profile/oidc/keyset'
CLIENT = 'unibe-campusapp'
CALLBACK = 'ch.unibe.campusapp://campusapp.unibe.ch'
UNIAPP = 'https://api.uniapp-backend.unibe.ch'
TTL = 600
REFRESH_TTL = 30 * 86400
REFRESH_WINDOW = 60


class LoginError(Exception):
    """Never propagate provider bodies, codes, keys or claims to diagnostics."""


class CredentialRejected(LoginError):
    """The protected UniApp endpoint explicitly rejected these credentials."""


def _fernet():
    directory = settings.coordination_path / 'unisport'
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    path = directory / 'refresh.key'
    try:
        fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    except FileExistsError:
        with open(path, 'rb') as handle:
            return Fernet(handle.read().strip())
    try:
        key = Fernet.generate_key()
        os.write(fd, key)
    finally:
        os.close(fd)
    return Fernet(key)


def _encrypt_refresh(token):
    return _fernet().encrypt(token.encode('utf-8')).decode('ascii')


def _decrypt_refresh(blob):
    if not isinstance(blob, str) or not blob:
        return None
    try:
        return _fernet().decrypt(blob.encode('ascii')).decode('utf-8')
    except (InvalidToken, ValueError):
        return None


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


@contextmanager
def database():
    directory = settings.coordination_path / 'unisport'
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(directory, 0o700)
    path = directory / 'connections.sqlite3'
    # Create privately before SQLite opens it (including on first concurrent use).
    fd = os.open(path, os.O_CREAT | os.O_RDWR, 0o600)
    os.close(fd)
    os.chmod(path, 0o600)
    db = sqlite3.connect(path, timeout=5)
    try:
        db.execute('PRAGMA secure_delete=ON')
        db.execute('CREATE TABLE IF NOT EXISTS connections (owner TEXT PRIMARY KEY, state TEXT, expires REAL, data TEXT)')
        db.execute('CREATE TABLE IF NOT EXISTS starts (identity TEXT PRIMARY KEY, since REAL, count INTEGER)')
        with db:
            yield db
    finally:
        db.close()


def start(owner, address):
    now = time.time()
    state, nonce, verifier = (secrets.token_urlsafe(32) for _ in range(3))
    data = dict(phase='pending', nonce=nonce, verifier=verifier)
    with database() as db:
        db.execute('BEGIN IMMEDIATE')
        db.execute('DELETE FROM connections WHERE expires < ?', (now,))
        db.execute('DELETE FROM starts WHERE since < ?', (now - TTL,))
        identity = digest(address)
        count = db.execute('SELECT count FROM starts WHERE identity=?', (identity,)).fetchone()
        if (count and count[0] >= 10) or db.execute('SELECT count(*) FROM connections').fetchone()[0] >= 1000:
            raise LoginError()
        db.execute('INSERT INTO starts VALUES (?, ?, 1) ON CONFLICT(identity) DO UPDATE SET count=count+1', (identity, now))
        db.execute('INSERT OR REPLACE INTO connections VALUES (?, ?, ?, ?)', (owner, state, now + TTL, json.dumps(data)))
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip('=')
    url = AUTHORIZE + '?' + urlencode(dict(client_id=CLIENT, redirect_uri=CALLBACK, response_type='code',
        response_mode='form_post',
        scope='openid offline_access swissEduIDBase swissEduIDExtended profile email https://login.eduid.ch/authz/User.Read',
        state=state, nonce=nonce, code_challenge=challenge, code_challenge_method='S256', prompt='login'))
    return dict(authorization_url=url, state=state, expires_at=now + TTL)


def _raw_record(owner):
    with database() as db:
        row = db.execute('SELECT state, expires, data FROM connections WHERE owner=?', (owner,)).fetchone()
        if row and row[1] <= time.time():
            db.execute('DELETE FROM connections WHERE owner=?', (owner,))
            return None
    return (row[0], row[1], json.loads(row[2])) if row else None


def record(owner):
    row = _raw_record(owner)
    if not row:
        return None
    state, row_expires, data = row
    if data.get('phase') == 'connected' and data.get('expires_at', row_expires) <= time.time():
        return None
    return (state, data)


def disconnect(owner):
    with database() as db:
        db.execute('DELETE FROM connections WHERE owner=?', (owner,))


async def revoke(owner, *, transport=None) -> bool | None:
    """Revoke the stored SWITCH refresh token via RFC 7009 and delete the local connection."""
    row = _raw_record(owner)
    refresh_token = _decrypt_refresh(row[2].get('refresh_token_enc')) if row else None
    revoked = None
    try:
        if refresh_token:
            origin = ISSUER.rstrip('/')
            policy = TargetPolicy(native_url=origin, media_origins=[], allow_local=False)
            permit = await OutboundBudget().acquire('unisport:' + owner)
            try:
                async with httpx.AsyncClient(transport=EgressTransport(policy=policy, inner=transport),
                        timeout=15, follow_redirects=False, trust_env=False) as client:
                    response = await client.post(REVOCATION, data={
                        'token': refresh_token,
                        'token_type_hint': 'refresh_token',
                        'client_id': CLIENT,
                    })
                    revoked = response.status_code == 200
            except (httpx.HTTPError, ValueError):
                revoked = False
            finally:
                await permit.close()
    finally:
        disconnect(owner)
    return revoked


def clone_connection_for_handoff(source_owner: str) -> str | None:
    """Issue a new independent UniSport credential cloning a connected account (including refresh_token_enc)."""
    row = _raw_record(source_owner)
    if not row:
        return None
    state, row_expires, data = row
    if data.get('phase') != 'connected':
        return None
    if row_expires <= time.time():
        return None
    if data.get('expires_at', row_expires) <= time.time() and not data.get('refresh_token_enc'):
        return None
    new_credential = secrets.token_urlsafe(32)
    new_owner = digest(new_credential)
    with database() as db:
        db.execute('INSERT OR REPLACE INTO connections VALUES (?, ?, ?, ?)',
                   (new_owner, state, row_expires, json.dumps(data)))
    return new_credential


async def provider_json(url, owner, *, method='GET', data=None, headers=None, transport=None):
    """Pinned origins, bounded bodies, no ambient cookies/proxies/redirects/retries."""
    origin = ISSUER.rstrip('/') if url.startswith(ISSUER) else UNIAPP
    policy = TargetPolicy(native_url=origin, media_origins=[], allow_local=False)
    permit = await OutboundBudget().acquire('unisport:' + owner)
    try:
        async with httpx.AsyncClient(transport=EgressTransport(policy=policy, inner=transport),
                timeout=20, follow_redirects=False, trust_env=False) as client:
            async with client.stream(method, url, data=data, headers=headers) as response:
                if origin == UNIAPP and response.status_code in (401, 403):
                    raise CredentialRejected()
                if response.status_code != 200:
                    raise LoginError()
                body = bytearray()
                async for chunk in response.aiter_bytes():
                    body.extend(chunk)
                    if len(body) > 1_000_000:
                        raise LoginError()
                return json.loads(body)
    except (httpx.HTTPError, ValueError, UnicodeError):
        raise LoginError() from None
    finally:
        await permit.close()


def validate_id_token(token, keys, nonce=None):
    try:
        if not isinstance(keys, dict) or not isinstance(keys.get('keys'), list) or any(not isinstance(key, dict) for key in keys['keys']):
            raise LoginError()
        header = jwt.get_unverified_header(token)
        if header.get('alg') != 'RS256' or any(k in header for k in ('jku', 'x5u', 'crit')) or not header.get('kid'):
            raise LoginError()
        candidates = [key for key in keys['keys'] if key.get('kid') == header['kid'] and key.get('kty') == 'RSA'
            and key.get('use', 'sig') == 'sig' and key.get('alg', 'RS256') == 'RS256'
            and 'verify' in key.get('key_ops', ['verify'])]
        if len(candidates) != 1:
            raise LoginError()
        key = jwt.PyJWK.from_dict(candidates[0], algorithm='RS256').key
        required = ['iss', 'sub', 'aud', 'exp', 'iat'] + (['nonce'] if nonce is not None else [])
        claims = jwt.decode(token, key, algorithms=['RS256'], issuer=ISSUER, audience=CLIENT, leeway=5,
            options={'require': required})
        if nonce is not None and (not isinstance(claims.get('nonce'), str) or not hmac.compare_digest(claims['nonce'], nonce)):
            raise LoginError()
        if not isinstance(claims['sub'], str) or not claims['sub'].strip():
            raise LoginError()
        if any(type(claims[k]) is not int for k in ('exp', 'iat')) or claims['exp'] <= claims['iat']:
            raise LoginError()
        if ('azp' in claims and claims['azp'] != CLIENT) or (isinstance(claims['aud'], list) and len(claims['aud']) > 1 and claims.get('azp') != CLIENT):
            raise LoginError()
        if 'auth_time' in claims and type(claims['auth_time']) is not int:
            raise LoginError()
        return claims
    except (jwt.PyJWTError, KeyError, TypeError, ValueError):
        raise LoginError() from None


def callback_parameters(callback, expected_state):
    try:
        url = urlsplit(callback)
        if url.fragment or callback.split('?', 1)[0] != CALLBACK:
            raise LoginError()
        pairs = parse_qsl(url.query, keep_blank_values=True, strict_parsing=True, max_num_fields=16, errors='strict')
        values = dict(pairs)
        if len(values) != len(pairs) or not hmac.compare_digest(values.get('state', ''), expected_state):
            raise LoginError()
        if values.get('iss', ISSUER) != ISSUER or any(k in values for k in ('id_token', 'access_token')):
            raise LoginError()
        return values
    except (ValueError, UnicodeError, TypeError):
        raise LoginError() from None


async def complete(owner, callback, *, unisport_only=True):
    current = record(owner)
    if not current or current[1]['phase'] != 'pending':
        raise LoginError()
    state, data = current
    values = callback_parameters(callback, state)
    # Consume before dispatch. Never retry an uncertain code exchange.
    with database() as db:
        changed = db.execute('UPDATE connections SET data=? WHERE owner=? AND state=? AND data=? AND expires>?',
            (json.dumps(dict(phase='exchanging')), owner, state, json.dumps(data), time.time())).rowcount
    if not changed:
        raise LoginError()
    try:
        if 'error' in values or not values.get('code') or len(values['code']) > 8192:
            raise LoginError()
        tokens = await provider_json(TOKEN, owner, method='POST', data=dict(grant_type='authorization_code',
            client_id=CLIENT, redirect_uri=CALLBACK, code=values['code'], code_verifier=data['verifier']))
        token = tokens.get('id_token') if isinstance(tokens, dict) else None
        if not isinstance(token, str) or len(token) > 64000:
            raise LoginError()
        keys = await provider_json(JWKS, owner)
        claims = validate_id_token(token, keys, data['nonce'])
        name = claims.get('name')
        if not isinstance(name, str) or not name.strip():
            name = ' '.join(claims.get(key, '').strip() for key in ('given_name', 'family_name') if isinstance(claims.get(key), str))
        now = time.time()
        expires_at = min(claims['exp'], now + 3600)
        raw_refresh = tokens.get('refresh_token') if isinstance(tokens, dict) else None
        refresh_enc = _encrypt_refresh(raw_refresh) if isinstance(raw_refresh, str) and 0 < len(raw_refresh) <= 64000 else None
        connected = dict(phase='connected', token=token, subject=claims['sub'], affiliation=None, unisport_only=unisport_only,
            name=name.strip()[:300] or None, expires_at=expires_at)
        if refresh_enc:
            connected['refresh_token_enc'] = refresh_enc
        row_expires = now + REFRESH_TTL if refresh_enc else expires_at
        with database() as db:
            changed = db.execute('UPDATE connections SET data=?, expires=? WHERE owner=? AND state=? AND expires>?',
                (json.dumps(connected), row_expires, owner, state, now)).rowcount
        if not changed:
            raise LoginError()
    except LoginError:
        with database() as db:
            db.execute('DELETE FROM connections WHERE owner=? AND state=?', (owner, state))
        raise


async def refresh_with_encrypted_token(owner_hint: str, refresh_token_enc: str, expected_subject: str) -> tuple[str, float, str] | None:
    """Refresh an id_token using an encrypted refresh token without requiring a pre-existing row."""
    refresh_token = _decrypt_refresh(refresh_token_enc)
    if not refresh_token:
        return None
    tokens = await provider_json(TOKEN, owner_hint, method='POST', data=dict(
        grant_type='refresh_token', client_id=CLIENT, refresh_token=refresh_token))
    token = tokens.get('id_token') if isinstance(tokens, dict) else None
    if not isinstance(token, str) or len(token) > 64000:
        raise LoginError()
    keys = await provider_json(JWKS, owner_hint)
    claims = validate_id_token(token, keys)
    if claims['sub'] != expected_subject:
        raise LoginError()
    now = time.time()
    expires_at = min(claims['exp'], now + 3600)
    new_refresh = tokens.get('refresh_token') if isinstance(tokens, dict) else None
    new_enc = (_encrypt_refresh(new_refresh)
        if isinstance(new_refresh, str) and 0 < len(new_refresh) <= 64000
        else refresh_token_enc)
    return (token, expires_at, new_enc)


def create_connected_session(*, token: str, subject: str, affiliation: str | None, name: str | None,
        expires_at: float, refresh_token_enc: str | None, unisport_only: bool = False) -> str:
    """Create a fresh X-Unisport-Session capability from verified OIDC tokens."""
    credential = secrets.token_urlsafe(32)
    owner = digest(credential)
    state = secrets.token_urlsafe(32)
    now = time.time()
    connected = dict(phase='connected', token=token, subject=subject, affiliation=affiliation,
        unisport_only=unisport_only, name=(name or '').strip()[:300] or None, expires_at=expires_at)
    if refresh_token_enc:
        connected['refresh_token_enc'] = refresh_token_enc
    row_expires = now + REFRESH_TTL if refresh_token_enc else expires_at
    with database() as db:
        db.execute('INSERT OR REPLACE INTO connections VALUES (?, ?, ?, ?)',
            (owner, state, row_expires, json.dumps(connected)))
    return credential


async def ensure_fresh(owner):
    """Return the active connection, silently refreshing an expiring id_token when possible."""
    row = _raw_record(owner)
    if not row:
        return None
    state, row_expires, data = row
    if data.get('phase') != 'connected':
        return (state, data)
    now = time.time()
    id_expires = data.get('expires_at', row_expires)
    if id_expires > now + REFRESH_WINDOW:
        return (state, data)
    if not data.get('refresh_token_enc'):
        return (state, data) if id_expires > now else None
    async with SharedLock('unisport-refresh:' + owner).async_():
        row = _raw_record(owner)
        if not row:
            return None
        state, row_expires, data = row
        if data.get('phase') != 'connected':
            return (state, data)
        now = time.time()
        id_expires = data.get('expires_at', row_expires)
        if id_expires > now + REFRESH_WINDOW:
            return (state, data)
        refresh_token = _decrypt_refresh(data.get('refresh_token_enc'))
        if not refresh_token:
            return (state, data) if id_expires > now else None
        try:
            tokens = await provider_json(TOKEN, owner, method='POST', data=dict(
                grant_type='refresh_token', client_id=CLIENT, refresh_token=refresh_token))
            token = tokens.get('id_token') if isinstance(tokens, dict) else None
            if not isinstance(token, str) or len(token) > 64000:
                raise LoginError()
            keys = await provider_json(JWKS, owner)
            claims = validate_id_token(token, keys)
            if claims['sub'] != data.get('subject'):
                raise LoginError()
        except LoginError:
            with database() as db:
                db.execute('DELETE FROM connections WHERE owner=? AND state=?', (owner, state))
            return None
        now = time.time()
        expires_at = min(claims['exp'], now + 3600)
        new_refresh = tokens.get('refresh_token') if isinstance(tokens, dict) else None
        refresh_enc = (_encrypt_refresh(new_refresh)
            if isinstance(new_refresh, str) and 0 < len(new_refresh) <= 64000
            else data['refresh_token_enc'])
        updated = {**data, 'token': token, 'expires_at': expires_at, 'refresh_token_enc': refresh_enc}
        row_expires = now + REFRESH_TTL
        with database() as db:
            changed = db.execute(
                'UPDATE connections SET data=?, expires=? WHERE owner=? AND state=? AND data=?',
                (json.dumps(updated), row_expires, owner, state, json.dumps(data))).rowcount
        if not changed:
            refreshed = _raw_record(owner)
            return (refreshed[0], refreshed[2]) if refreshed and refreshed[2].get('expires_at', 0) > time.time() else None
        if isinstance(new_refresh, str) and 0 < len(new_refresh) <= 64000:
            from backend.services import passkey_auth
            passkey_auth.sync_refresh_token_for_owner(owner, refresh_enc)
        return (state, updated)


async def affiliations(owner, data):
    result = await provider_json(UNIAPP + '/api/v3/auth/openid/affiliations', owner,
        headers={'Authorization': 'Bearer ' + data['token'], 'Accept': 'application/json'})
    if not isinstance(result, list) or len(result) > 100:
        raise LoginError()
    choices = []
    for item in result:
        value = item.get('affiliation') if isinstance(item, dict) else None
        if not isinstance(value, str) or not value.strip() or len(value) > 512 or any(c in value for c in '\r\n'):
            raise LoginError()
        if value not in choices:
            choices.append(value)
    return choices


async def select_affiliation(owner, choice, expected_scope=None):
    current = await ensure_fresh(owner)
    if not current or current[1]['phase'] != 'connected':
        raise LoginError()
    state, data = current
    if expected_scope is not None and not hmac.compare_digest(expected_scope, digest(state + ':' + data['subject'])):
        raise LoginError()
    if choice not in await affiliations(owner, data):
        raise LoginError()
    updated = {**data, 'affiliation': choice}
    with database() as db:
        if not db.execute('UPDATE connections SET data=? WHERE owner=? AND state=? AND data=? AND expires>?',
            (json.dumps(updated), owner, state, json.dumps(data), time.time())).rowcount:
            raise LoginError()
