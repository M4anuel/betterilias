import base64
import hashlib
import json
import struct
from urllib.parse import parse_qs

import httpx
import pytest
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec

from backend.config import settings
from backend.services import passkey_auth, unisport_auth


def _b64u(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b'=').decode('ascii')


def _cbor_bytes(b: bytes) -> bytes:
    if len(b) < 24:
        return bytes([0x40 | len(b)]) + b
    return bytes([0x58, len(b)]) + b


def _cbor_text(s: str) -> bytes:
    raw = s.encode('utf-8')
    if len(raw) < 24:
        return bytes([0x60 | len(raw)]) + raw
    return bytes([0x78, len(raw)]) + raw


def _cbor_int(n: int) -> bytes:
    if n >= 0:
        if n < 24:
            return bytes([n])
        return bytes([0x18, n])
    val = -1 - n
    if val < 24:
        return bytes([0x20 | val])
    return bytes([0x38, val])


def _make_es256_cose(pub: ec.EllipticCurvePublicKey) -> bytes:
    nums = pub.public_numbers()
    x = nums.x.to_bytes(32, 'big')
    y = nums.y.to_bytes(32, 'big')
    # Map of 5 entries: {1: 2, 3: -7, -1: 1, -2: x, -3: y}
    return b''.join([
        b'\xa5',
        _cbor_int(1), _cbor_int(2),
        _cbor_int(3), _cbor_int(-7),
        _cbor_int(-1), _cbor_int(1),
        _cbor_int(-2), _cbor_bytes(x),
        _cbor_int(-3), _cbor_bytes(y),
    ])


@pytest.fixture
def isolated_coord(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, 'coordination_dir', str(tmp_path))
    return tmp_path


@pytest.mark.asyncio
async def test_unisport_revoke_calls_rfc7009_and_deletes_row(isolated_coord):
    captured = {}

    def handler(request: httpx.Request) -> httpx.Response:
        captured['url'] = str(request.url)
        captured['form'] = parse_qs(request.content.decode('utf-8'))
        return httpx.Response(200)

    cred = unisport_auth.create_connected_session(
        token='id-tok',
        subject='sub-123',
        affiliation='student@unibe.ch',
        name='Test User',
        expires_at=9999999999.0,
        refresh_token_enc=unisport_auth._encrypt_refresh('ref-secret-xyz'),
    )
    owner = unisport_auth.digest(cred)
    assert unisport_auth.record(owner) is not None

    revoked = await unisport_auth.revoke(owner, transport=httpx.MockTransport(handler))
    assert revoked is True
    assert captured['url'] == unisport_auth.REVOCATION
    assert captured['form'] == {
        'token': ['ref-secret-xyz'],
        'token_type_hint': ['refresh_token'],
        'client_id': [unisport_auth.CLIENT],
    }
    assert unisport_auth.record(owner) is None


@pytest.mark.asyncio
async def test_unisport_revoke_deletes_row_even_when_upstream_fails(isolated_coord):
    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(503)

    cred = unisport_auth.create_connected_session(
        token='id-tok',
        subject='sub-123',
        affiliation='student@unibe.ch',
        name='Test User',
        expires_at=9999999999.0,
        refresh_token_enc=unisport_auth._encrypt_refresh('ref-secret-xyz'),
    )
    owner = unisport_auth.digest(cred)
    revoked = await unisport_auth.revoke(owner, transport=httpx.MockTransport(handler))
    assert revoked is False
    assert unisport_auth.record(owner) is None


def test_passkey_register_and_authenticate_roundtrip(isolated_coord):
    rp_id, origin = passkey_auth.resolve_rp('http://localhost:5173')
    assert rp_id == 'localhost'
    assert origin == 'http://localhost:5173'

    with pytest.raises(passkey_auth.PasskeyError):
        passkey_auth.resolve_rp('https://evil.example.com')

    priv = ec.generate_private_key(ec.SECP256R1())
    pub = priv.public_key()
    cred_id = b'cred-id-bytes-12345'

    reg_opts = passkey_auth.begin_registration('acc-1', 'Ada Lovelace', rp_id, origin)
    client_data_reg = json.dumps({
        'type': 'webauthn.create',
        'challenge': reg_opts['challenge'],
        'origin': origin,
    }).encode('utf-8')
    rp_hash = hashlib.sha256(rp_id.encode('utf-8')).digest()
    auth_data_reg = (
        rp_hash
        + bytes([0x45])  # UP | UV | AT
        + struct.pack('>I', 1)
        + bytes(16)  # aaguid
        + struct.pack('>H', len(cred_id))
        + cred_id
        + _make_es256_cose(pub)
    )
    att_obj = b'\xa1' + _cbor_text('authData') + _cbor_bytes(auth_data_reg)

    created = passkey_auth.finish_registration(
        'acc-1',
        'Ada Lovelace',
        'Laptop',
        {
            'id': _b64u(cred_id),
            'response': {
                'clientDataJSON': _b64u(client_data_reg),
                'attestationObject': _b64u(att_obj),
                'transports': ['internal'],
            },
        },
        rp_id,
        origin,
    )
    assert created['label'] == 'Laptop'
    assert len(passkey_auth.list_passkeys('acc-1')) == 1

    # Authenticate with sign_count = 2
    auth_opts = passkey_auth.begin_authentication(rp_id, origin)
    client_data_auth = json.dumps({
        'type': 'webauthn.get',
        'challenge': auth_opts['challenge'],
        'origin': origin,
    }).encode('utf-8')
    auth_data_auth = rp_hash + bytes([0x05]) + struct.pack('>I', 2)
    signed = auth_data_auth + hashlib.sha256(client_data_auth).digest()
    sig = priv.sign(signed, ec.ECDSA(hashes.SHA256()))

    verified = passkey_auth.verify_authentication(
        {
            'id': _b64u(cred_id),
            'response': {
                'clientDataJSON': _b64u(client_data_auth),
                'authenticatorData': _b64u(auth_data_auth),
                'signature': _b64u(sig),
            },
        },
        rp_id,
        origin,
    )
    assert verified['account_key'] == 'acc-1'

    # Replay / sign_count regression rejected
    auth_opts2 = passkey_auth.begin_authentication(rp_id, origin)
    client_data_auth2 = json.dumps({
        'type': 'webauthn.get',
        'challenge': auth_opts2['challenge'],
        'origin': origin,
    }).encode('utf-8')
    auth_data_regressed = rp_hash + bytes([0x05]) + struct.pack('>I', 2)
    sig2 = priv.sign(auth_data_regressed + hashlib.sha256(client_data_auth2).digest(), ec.ECDSA(hashes.SHA256()))
    with pytest.raises(passkey_auth.PasskeyError):
        passkey_auth.verify_authentication(
            {
                'id': _b64u(cred_id),
                'response': {
                    'clientDataJSON': _b64u(client_data_auth2),
                    'authenticatorData': _b64u(auth_data_regressed),
                    'signature': _b64u(sig2),
                },
            },
            rp_id,
            origin,
        )

    assert passkey_auth.delete_passkey('acc-1', _b64u(cred_id)) is True
    assert passkey_auth.list_passkeys('acc-1') == []


def test_account_connection_tracking_and_refresh_sync(isolated_coord):
    cred1 = unisport_auth.create_connected_session(
        token='id-1',
        subject='sub-xyz',
        affiliation='student@unibe.ch',
        name='User',
        expires_at=9999999999.0,
        refresh_token_enc=unisport_auth._encrypt_refresh('ref-1'),
    )
    cred2 = unisport_auth.create_connected_session(
        token='id-2',
        subject='sub-xyz',
        affiliation='student@unibe.ch',
        name='User',
        expires_at=9999999999.0,
        refresh_token_enc=unisport_auth._encrypt_refresh('ref-2'),
    )
    owner1 = unisport_auth.digest(cred1)
    owner2 = unisport_auth.digest(cred2)
    passkey_auth.link_unisport_token(
        'acc-xyz',
        subject='sub-xyz',
        affiliation='student@unibe.ch',
        name='User',
        refresh_token_enc=unisport_auth._encrypt_refresh('ref-1'),
    )
    passkey_auth.record_connection_owner(owner1, 'acc-xyz')
    passkey_auth.record_connection_owner(owner2, 'acc-xyz')

    rotated = unisport_auth._encrypt_refresh('ref-rotated')
    passkey_auth.sync_refresh_token_for_owner(owner1, rotated)
    with passkey_auth.database() as db:
        stored = db.execute('SELECT refresh_token_enc FROM passkey_tokens WHERE account_key=?', ('acc-xyz',)).fetchone()[0]
    assert stored == rotated

    rotated2 = unisport_auth._encrypt_refresh('ref-rotated-2')
    passkey_auth.sync_refresh_token_to_connections('acc-xyz', rotated2)
    assert unisport_auth.record(owner1)[1]['refresh_token_enc'] == rotated2
    assert unisport_auth.record(owner2)[1]['refresh_token_enc'] == rotated2

    owners = passkey_auth.pop_connection_owners('acc-xyz')
    assert set(owners) == {owner1, owner2}
    assert passkey_auth.pop_connection_owners('acc-xyz') == []


def test_relink_if_passkeys_exist_only_links_when_passkey_present(isolated_coord):
    enc = unisport_auth._encrypt_refresh('ref-relink')
    assert passkey_auth.relink_if_passkeys_exist(
        'acc-no-pk', subject='sub-1', affiliation='student@unibe.ch', name='No PK', refresh_token_enc=enc
    ) is False

    with passkey_auth.database() as db:
        db.execute(
            'INSERT INTO passkeys VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            ('cred-relink', 'acc-with-pk', 'With PK', 'Phone', 'PEM', -7, 0, '[]', 1.0, None),
        )
    assert passkey_auth.relink_if_passkeys_exist(
        'acc-with-pk', subject='sub-2', affiliation='student@unibe.ch', name='With PK', refresh_token_enc=enc
    ) is True
    with passkey_auth.database() as db:
        row = db.execute('SELECT subject, refresh_token_enc FROM passkey_tokens WHERE account_key=?', ('acc-with-pk',)).fetchone()
    assert row == ('sub-2', enc)
