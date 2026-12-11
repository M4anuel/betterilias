"""WebAuthn Passkey registration and authentication backed by SQLite."""
import base64
from contextlib import contextmanager
import hashlib
import hmac
import json
import os
import secrets
import sqlite3
import struct
import time
from urllib.parse import urlsplit

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec, ed25519, padding, rsa

from backend.config import settings
from backend.coordination import SharedLock
from backend.services import unisport_auth

CHALLENGE_TTL = 120
MAX_PASSKEYS_PER_ACCOUNT = 10


class PasskeyError(Exception):
    """Safe domain error for passkey operations."""


class PasskeyRevokedError(PasskeyError):
    """The linked SWITCH/UniBE offline token is missing or was revoked."""


def b64u_encode(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b'=').decode('ascii')


def b64u_decode(value: str) -> bytes:
    if not isinstance(value, str) or not value:
        raise PasskeyError('invalid_encoding')
    padded = value + '=' * (-len(value) % 4)
    try:
        return base64.urlsafe_b64decode(padded.encode('ascii'))
    except ValueError:
        raise PasskeyError('invalid_encoding') from None


def _cbor_read(buf: bytes, pos: int, depth: int = 0):
    if depth > 8 or pos >= len(buf):
        raise PasskeyError('invalid_cbor')
    initial = buf[pos]
    pos += 1
    major = initial >> 5
    add = initial & 0x1F
    if add < 24:
        val = add
    elif add == 24:
        if pos + 1 > len(buf):
            raise PasskeyError('invalid_cbor')
        val = buf[pos]
        pos += 1
    elif add == 25:
        if pos + 2 > len(buf):
            raise PasskeyError('invalid_cbor')
        val = struct.unpack('>H', buf[pos:pos + 2])[0]
        pos += 2
    elif add == 26:
        if pos + 4 > len(buf):
            raise PasskeyError('invalid_cbor')
        val = struct.unpack('>I', buf[pos:pos + 4])[0]
        pos += 4
    elif add == 27:
        if pos + 8 > len(buf):
            raise PasskeyError('invalid_cbor')
        val = struct.unpack('>Q', buf[pos:pos + 8])[0]
        pos += 8
    else:
        raise PasskeyError('invalid_cbor')

    if major == 0:
        return val, pos
    if major == 1:
        return -1 - val, pos
    if major == 2:
        if pos + val > len(buf):
            raise PasskeyError('invalid_cbor')
        return buf[pos:pos + val], pos + val
    if major == 3:
        if pos + val > len(buf):
            raise PasskeyError('invalid_cbor')
        try:
            return buf[pos:pos + val].decode('utf-8'), pos + val
        except UnicodeDecodeError:
            raise PasskeyError('invalid_cbor') from None
    if major == 4:
        if val > 256:
            raise PasskeyError('invalid_cbor')
        items = []
        for _ in range(val):
            item, pos = _cbor_read(buf, pos, depth + 1)
            items.append(item)
        return items, pos
    if major == 5:
        if val > 256:
            raise PasskeyError('invalid_cbor')
        mapping = {}
        for _ in range(val):
            k, pos = _cbor_read(buf, pos, depth + 1)
            v, pos = _cbor_read(buf, pos, depth + 1)
            mapping[k] = v
        return mapping, pos
    if major == 7:
        if add == 20:
            return False, pos
        if add == 21:
            return True, pos
        if add == 22:
            return None, pos
    raise PasskeyError('invalid_cbor')


def _cose_to_pem(cose: dict) -> tuple[str, int]:
    if not isinstance(cose, dict):
        raise PasskeyError('invalid_cose')
    kty = cose.get(1)
    alg = cose.get(3)
    if kty == 2 and alg == -7 and cose.get(-1) == 1:
        x = cose.get(-2)
        y = cose.get(-3)
        if not isinstance(x, bytes) or not isinstance(y, bytes) or len(x) != 32 or len(y) != 32:
            raise PasskeyError('invalid_cose')
        nums = ec.EllipticCurvePublicNumbers(int.from_bytes(x, 'big'), int.from_bytes(y, 'big'), ec.SECP256R1())
        pub = nums.public_key()
    elif kty == 3 and alg == -257:
        n = cose.get(-1)
        e = cose.get(-2)
        if not isinstance(n, bytes) or not isinstance(e, bytes) or len(n) < 256:
            raise PasskeyError('invalid_cose')
        pub = rsa.RSAPublicNumbers(int.from_bytes(e, 'big'), int.from_bytes(n, 'big')).public_key()
    elif kty == 1 and alg == -8 and cose.get(-1) == 6:
        x = cose.get(-2)
        if not isinstance(x, bytes) or len(x) != 32:
            raise PasskeyError('invalid_cose')
        pub = ed25519.Ed25519PublicKey.from_public_bytes(x)
    else:
        raise PasskeyError('unsupported_algorithm')
    pem = pub.public_bytes(serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo).decode('ascii')
    return pem, int(alg)


def _verify_signature(pem: str, alg: int, signed_data: bytes, signature: bytes) -> None:
    pub = serialization.load_pem_public_key(pem.encode('ascii'))
    try:
        if alg == -7 and isinstance(pub, ec.EllipticCurvePublicKey):
            pub.verify(signature, signed_data, ec.ECDSA(hashes.SHA256()))
        elif alg == -257 and isinstance(pub, rsa.RSAPublicKey):
            pub.verify(signature, signed_data, padding.PKCS1v15(), hashes.SHA256())
        elif alg == -8 and isinstance(pub, ed25519.Ed25519PublicKey):
            pub.verify(signature, signed_data)
        else:
            raise PasskeyError('unsupported_algorithm')
    except InvalidSignature:
        raise PasskeyError('invalid_signature') from None


def resolve_rp(origin_header: str | None) -> tuple[str, str]:
    """Validate the browser Origin against configured origins and return (rp_id, origin)."""
    if not origin_header:
        raise PasskeyError('invalid_origin')
    origin = origin_header.strip().rstrip('/')
    allowed = {str(o).strip().rstrip('/') for o in settings.cors_origins if str(o).strip()}
    if settings.app_domain.strip():
        domain = settings.app_domain.strip().lower()
        allowed.add(f'https://{domain}')
    if origin not in allowed:
        raise PasskeyError('invalid_origin')
    parsed = urlsplit(origin)
    if not parsed.hostname:
        raise PasskeyError('invalid_origin')
    return parsed.hostname, origin


@contextmanager
def database():
    directory = settings.coordination_path / 'passkeys'
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(directory, 0o700)
    path = directory / 'passkeys.sqlite3'
    fd = os.open(path, os.O_CREAT | os.O_RDWR, 0o600)
    os.close(fd)
    os.chmod(path, 0o600)
    db = sqlite3.connect(path, timeout=5)
    try:
        db.execute('PRAGMA secure_delete=ON')
        db.execute('CREATE TABLE IF NOT EXISTS challenges (challenge TEXT PRIMARY KEY, kind TEXT, account_key TEXT, rp_id TEXT, origin TEXT, expires REAL)')
        db.execute('CREATE TABLE IF NOT EXISTS passkeys (credential_id TEXT PRIMARY KEY, account_key TEXT NOT NULL, user_name TEXT, label TEXT, public_key_pem TEXT NOT NULL, alg INTEGER NOT NULL, sign_count INTEGER NOT NULL DEFAULT 0, transports TEXT, created_at REAL NOT NULL, last_used_at REAL)')
        db.execute('CREATE TABLE IF NOT EXISTS passkey_tokens (account_key TEXT PRIMARY KEY, subject TEXT NOT NULL, affiliation TEXT, name TEXT, refresh_token_enc TEXT NOT NULL, updated_at REAL NOT NULL)')
        db.execute('CREATE TABLE IF NOT EXISTS account_connections (owner TEXT PRIMARY KEY, account_key TEXT NOT NULL, updated_at REAL NOT NULL)')
        with db:
            yield db
    finally:
        db.close()


def _consume_challenge(challenge_b64: str, kind: str, rp_id: str, origin: str, account_key: str | None = None) -> None:
    now = time.time()
    with database() as db:
        db.execute('DELETE FROM challenges WHERE expires < ?', (now,))
        row = db.execute('SELECT kind, account_key, rp_id, origin, expires FROM challenges WHERE challenge=?', (challenge_b64,)).fetchone()
        if not row:
            raise PasskeyError('challenge_expired')
        db.execute('DELETE FROM challenges WHERE challenge=?', (challenge_b64,))
    r_kind, r_acc, r_rp, r_origin, r_exp = row
    if r_exp <= now or r_kind != kind or r_rp != rp_id or r_origin != origin:
        raise PasskeyError('challenge_mismatch')
    if kind == 'register' and r_acc != account_key:
        raise PasskeyError('challenge_mismatch')


def _parse_client_data(client_data_b64: str, expected_type: str, expected_rp_id: str, expected_origin: str, account_key: str | None = None) -> bytes:
    raw = b64u_decode(client_data_b64)
    try:
        data = json.loads(raw.decode('utf-8'))
    except (UnicodeDecodeError, ValueError):
        raise PasskeyError('invalid_client_data') from None
    if not isinstance(data, dict) or data.get('type') != expected_type:
        raise PasskeyError('invalid_client_data')
    if data.get('origin') != expected_origin:
        raise PasskeyError('invalid_origin')
    challenge = data.get('challenge')
    if not isinstance(challenge, str) or not challenge:
        raise PasskeyError('challenge_mismatch')
    kind = 'register' if expected_type == 'webauthn.create' else 'login'
    _consume_challenge(challenge, kind, expected_rp_id, expected_origin, account_key=account_key)
    return hashlib.sha256(raw).digest()


def begin_registration(account_key: str, user_name: str, rp_id: str, origin: str) -> dict:
    now = time.time()
    challenge = b64u_encode(secrets.token_bytes(32))
    with database() as db:
        db.execute('DELETE FROM challenges WHERE expires < ?', (now,))
        if db.execute('SELECT count(*) FROM challenges').fetchone()[0] >= 1000:
            raise PasskeyError('too_many_challenges')
        existing = db.execute('SELECT credential_id FROM passkeys WHERE account_key=?', (account_key,)).fetchall()
        if len(existing) >= MAX_PASSKEYS_PER_ACCOUNT:
            raise PasskeyError('too_many_passkeys')
        db.execute('INSERT INTO challenges VALUES (?, ?, ?, ?, ?, ?)',
            (challenge, 'register', account_key, rp_id, origin, now + CHALLENGE_TTL))
    user_handle = b64u_encode(hashlib.sha256(account_key.encode('utf-8')).digest()[:32])
    display = (user_name or 'BetterIlias').strip()[:64] or 'BetterIlias'
    return {
        'challenge': challenge,
        'rp': {'name': 'BetterIlias', 'id': rp_id},
        'user': {'id': user_handle, 'name': display, 'displayName': display},
        'pubKeyCredParams': [
            {'type': 'public-key', 'alg': -7},
            {'type': 'public-key', 'alg': -257},
            {'type': 'public-key', 'alg': -8},
        ],
        'timeout': CHALLENGE_TTL * 1000,
        'attestation': 'none',
        'excludeCredentials': [{'type': 'public-key', 'id': row[0]} for row in existing],
        'authenticatorSelection': {
            'residentKey': 'required',
            'requireResidentKey': True,
            'userVerification': 'required',
        },
    }


def finish_registration(account_key: str, user_name: str, label: str, credential: dict, rp_id: str, origin: str) -> dict:
    if not isinstance(credential, dict):
        raise PasskeyError('invalid_credential')
    response = credential.get('response')
    if not isinstance(response, dict):
        raise PasskeyError('invalid_credential')
    _parse_client_data(response.get('clientDataJSON', ''), 'webauthn.create', rp_id, origin, account_key=account_key)
    att_bytes = b64u_decode(response.get('attestationObject', ''))
    att_obj, end_pos = _cbor_read(att_bytes, 0)
    if end_pos != len(att_bytes) or not isinstance(att_obj, dict):
        raise PasskeyError('invalid_attestation')
    auth_data = att_obj.get('authData')
    if not isinstance(auth_data, bytes) or len(auth_data) < 55:
        raise PasskeyError('invalid_attestation')
    rp_hash = auth_data[:32]
    if not hmac.compare_digest(rp_hash, hashlib.sha256(rp_id.encode('utf-8')).digest()):
        raise PasskeyError('rp_mismatch')
    flags = auth_data[32]
    if not (flags & 0x01) or not (flags & 0x40):
        raise PasskeyError('invalid_flags')
    sign_count = struct.unpack('>I', auth_data[33:37])[0]
    cred_id_len = struct.unpack('>H', auth_data[53:55])[0]
    if len(auth_data) < 55 + cred_id_len:
        raise PasskeyError('invalid_attestation')
    cred_id_bytes = auth_data[55:55 + cred_id_len]
    cose_bytes = auth_data[55 + cred_id_len:]
    cose, cose_end = _cbor_read(cose_bytes, 0)
    if cose_end != len(cose_bytes):
        raise PasskeyError('invalid_cose')
    pem, alg = _cose_to_pem(cose)
    cred_id = b64u_encode(cred_id_bytes)
    transports = response.get('transports')
    if not isinstance(transports, list) or not all(isinstance(item, str) for item in transports):
        transports = []
    clean_label = (label or '').strip()[:80] or 'Passkey'
    now = time.time()
    with database() as db:
        existing_count = db.execute('SELECT count(*) FROM passkeys WHERE account_key=?', (account_key,)).fetchone()[0]
        if existing_count >= MAX_PASSKEYS_PER_ACCOUNT:
            raise PasskeyError('too_many_passkeys')
        if db.execute('SELECT 1 FROM passkeys WHERE credential_id=?', (cred_id,)).fetchone():
            raise PasskeyError('credential_exists')
        db.execute('INSERT INTO passkeys VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            (cred_id, account_key, (user_name or '').strip()[:200], clean_label, pem, alg, sign_count, json.dumps(transports[:8]), now, None))
    return {'id': cred_id, 'label': clean_label, 'created_at': now, 'last_used_at': None}


def link_unisport_token(account_key: str, *, subject: str, affiliation: str | None, name: str | None, refresh_token_enc: str) -> None:
    if not refresh_token_enc:
        return
    with database() as db:
        db.execute('INSERT OR REPLACE INTO passkey_tokens VALUES (?, ?, ?, ?, ?, ?)',
            (account_key, subject, affiliation, (name or '').strip()[:300] or None, refresh_token_enc, time.time()))


def relink_if_passkeys_exist(account_key: str, *, subject: str, affiliation: str | None, name: str | None, refresh_token_enc: str | None) -> bool:
    """Auto-relink an offline SWITCH token when an account with existing Passkeys reconnects via extension."""
    if not account_key or not refresh_token_enc:
        return False
    with database() as db:
        if not db.execute('SELECT 1 FROM passkeys WHERE account_key=?', (account_key,)).fetchone():
            return False
        db.execute('INSERT OR REPLACE INTO passkey_tokens VALUES (?, ?, ?, ?, ?, ?)',
            (account_key, subject, affiliation, (name or '').strip()[:300] or None, refresh_token_enc, time.time()))
    return True


def clear_unisport_token(account_key: str) -> None:
    with database() as db:
        db.execute('DELETE FROM passkey_tokens WHERE account_key=?', (account_key,))


def update_linked_affiliation(subject: str, affiliation: str) -> None:
    with database() as db:
        db.execute('UPDATE passkey_tokens SET affiliation=?, updated_at=? WHERE subject=?',
            (affiliation, time.time(), subject))


def record_connection_owner(owner: str, account_key: str) -> None:
    if not owner or not account_key:
        return
    with database() as db:
        db.execute('INSERT OR REPLACE INTO account_connections VALUES (?, ?, ?)',
            (owner, account_key, time.time()))


def pop_connection_owners(account_key: str) -> list[str]:
    if not account_key:
        return []
    with database() as db:
        rows = db.execute('SELECT owner FROM account_connections WHERE account_key=?', (account_key,)).fetchall()
        db.execute('DELETE FROM account_connections WHERE account_key=?', (account_key,))
    return [row[0] for row in rows]


def sync_refresh_token_for_owner(owner: str, refresh_token_enc: str) -> None:
    if not owner or not refresh_token_enc:
        return
    with database() as db:
        row = db.execute('SELECT account_key FROM account_connections WHERE owner=?', (owner,)).fetchone()
        if row:
            db.execute('UPDATE passkey_tokens SET refresh_token_enc=?, updated_at=? WHERE account_key=?',
                (refresh_token_enc, time.time(), row[0]))


def sync_refresh_token_to_connections(account_key: str, refresh_token_enc: str) -> None:
    if not account_key or not refresh_token_enc:
        return
    with database() as db:
        owners = [row[0] for row in db.execute('SELECT owner FROM account_connections WHERE account_key=?', (account_key,)).fetchall()]
    if not owners:
        return
    with unisport_auth.database() as udb:
        for owner in owners:
            row = udb.execute('SELECT data FROM connections WHERE owner=?', (owner,)).fetchone()
            if not row:
                continue
            try:
                data = json.loads(row[0])
            except ValueError:
                continue
            if data.get('phase') == 'connected' and data.get('refresh_token_enc') != refresh_token_enc:
                data['refresh_token_enc'] = refresh_token_enc
                udb.execute('UPDATE connections SET data=? WHERE owner=?', (json.dumps(data), owner))


def list_passkeys(account_key: str) -> list[dict]:
    with database() as db:
        rows = db.execute('SELECT credential_id, label, created_at, last_used_at FROM passkeys WHERE account_key=? ORDER BY created_at DESC',
            (account_key,)).fetchall()
        has_token = bool(db.execute('SELECT 1 FROM passkey_tokens WHERE account_key=?', (account_key,)).fetchone())
    return [{'id': row[0], 'label': row[1], 'created_at': row[2], 'last_used_at': row[3], 'linked': has_token} for row in rows]


def delete_passkey(account_key: str, credential_id: str) -> bool:
    with database() as db:
        return db.execute('DELETE FROM passkeys WHERE account_key=? AND credential_id=?', (account_key, credential_id)).rowcount > 0


def begin_authentication(rp_id: str, origin: str) -> dict:
    now = time.time()
    challenge = b64u_encode(secrets.token_bytes(32))
    with database() as db:
        db.execute('DELETE FROM challenges WHERE expires < ?', (now,))
        if db.execute('SELECT count(*) FROM challenges').fetchone()[0] >= 1000:
            raise PasskeyError('too_many_challenges')
        db.execute('INSERT INTO challenges VALUES (?, ?, ?, ?, ?, ?)',
            (challenge, 'login', None, rp_id, origin, now + CHALLENGE_TTL))
    return {
        'challenge': challenge,
        'timeout': CHALLENGE_TTL * 1000,
        'rpId': rp_id,
        'userVerification': 'required',
    }


def verify_authentication(credential: dict, rp_id: str, origin: str) -> dict:
    if not isinstance(credential, dict):
        raise PasskeyError('invalid_credential')
    cred_id = credential.get('id')
    response = credential.get('response')
    if not isinstance(cred_id, str) or not cred_id or not isinstance(response, dict):
        raise PasskeyError('invalid_credential')
    client_hash = _parse_client_data(response.get('clientDataJSON', ''), 'webauthn.get', rp_id, origin)
    auth_data = b64u_decode(response.get('authenticatorData', ''))
    signature = b64u_decode(response.get('signature', ''))
    if len(auth_data) < 37:
        raise PasskeyError('invalid_assertion')
    if not hmac.compare_digest(auth_data[:32], hashlib.sha256(rp_id.encode('utf-8')).digest()):
        raise PasskeyError('rp_mismatch')
    flags = auth_data[32]
    if not (flags & 0x01):
        raise PasskeyError('invalid_flags')
    new_count = struct.unpack('>I', auth_data[33:37])[0]
    with database() as db:
        row = db.execute('SELECT account_key, user_name, public_key_pem, alg, sign_count FROM passkeys WHERE credential_id=?',
            (cred_id,)).fetchone()
    if not row:
        raise PasskeyError('unknown_credential')
    account_key, user_name, pem, alg, old_count = row
    _verify_signature(pem, alg, auth_data + client_hash, signature)
    if (old_count > 0 or new_count > 0) and new_count <= old_count:
        raise PasskeyError('sign_count_regression')
    now = time.time()
    with database() as db:
        db.execute('UPDATE passkeys SET sign_count=?, last_used_at=? WHERE credential_id=?', (new_count, now, cred_id))
    return {'account_key': account_key, 'credential_id': cred_id, 'user_name': user_name}


async def refresh_linked_token(account_key: str) -> tuple[str, str, str | None, str | None, float, str]:
    """Refresh the linked SWITCH token under a SharedLock so concurrent devices do not race."""
    async with SharedLock('passkey-refresh:' + account_key).async_():
        with database() as db:
            row = db.execute('SELECT subject, affiliation, name, refresh_token_enc FROM passkey_tokens WHERE account_key=?',
                (account_key,)).fetchone()
        if not row:
            raise PasskeyRevokedError('token_missing')
        subject, affiliation, name, refresh_enc = row
        try:
            refreshed = await unisport_auth.refresh_with_encrypted_token(account_key, refresh_enc, subject)
        except unisport_auth.LoginError:
            clear_unisport_token(account_key)
            raise PasskeyRevokedError('token_revoked') from None
        if not refreshed:
            clear_unisport_token(account_key)
            raise PasskeyRevokedError('token_revoked')
        id_token, expires_at, new_enc = refreshed
        with database() as db:
            db.execute('UPDATE passkey_tokens SET refresh_token_enc=?, updated_at=? WHERE account_key=?',
                (new_enc, time.time(), account_key))
        if new_enc != refresh_enc:
            sync_refresh_token_to_connections(account_key, new_enc)
        return id_token, subject, affiliation, name, expires_at, new_enc
