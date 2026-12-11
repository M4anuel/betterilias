"""WebAuthn Passkey registration, listing, deletion, and sign-in routes."""
import asyncio
import re
from typing import Any, Dict, Optional

from fastapi import APIRouter, Depends, Header, HTTPException, Request, Response
import httpx
from pydantic import BaseModel, Field, SecretStr

from backend import activity
from backend.api.deps import browser_cookie, get_session_manager
from backend.auth.session import SessionManager
from backend.config import settings
from backend.i18n import t
from backend.observability import audit
from backend.outbound_budget import OutboundUnavailable
from backend.outbound_targets import OutboundTargetRejected
from backend.scrapers.dumper import ScrapingParsingError
from backend.services import passkey_auth, unisport_auth, unisport_ilias
from backend.services.unisport_client import UnisportAccount

router = APIRouter(prefix='/auth/passkeys', tags=['Authentication'])


def _require_account(manager: SessionManager) -> tuple[str, str]:
    if manager.session_id == 'default' or not manager.has_cookies():
        raise HTTPException(401, detail=t('auth.session_required'))
    meta = manager.load_metadata()
    account_key = meta.get('ilias_account_key') or meta.get('user_key') or meta.get('usage_account_key')
    if not isinstance(account_key, str) or not account_key.strip():
        raise HTTPException(401, detail=t('auth.session_required'))
    return account_key, str(meta.get('user_name') or 'BetterIlias')


def _rp(request: Request) -> tuple[str, str]:
    try:
        return passkey_auth.resolve_rp(request.headers.get('origin'))
    except passkey_auth.PasskeyError:
        raise HTTPException(403, detail=t('passkeys.invalid_origin')) from None


class PasskeyRegisterVerify(BaseModel):
    credential: Dict[str, Any]
    label: str = Field(default='Passkey', max_length=80)


class PasskeyLoginVerify(BaseModel):
    credential: Dict[str, Any]


@router.get('')
def list_passkeys(response: Response, manager: SessionManager = Depends(get_session_manager)):
    response.headers['Cache-Control'] = 'no-store'
    account_key, _ = _require_account(manager)
    return {'passkeys': passkey_auth.list_passkeys(account_key)}


@router.post('/register/options')
def register_options(request: Request, response: Response, manager: SessionManager = Depends(get_session_manager)):
    response.headers['Cache-Control'] = 'no-store'
    account_key, user_name = _require_account(manager)
    rp_id, origin = _rp(request)
    try:
        return passkey_auth.begin_registration(account_key, user_name, rp_id, origin)
    except passkey_auth.PasskeyError as exc:
        raise HTTPException(400, detail=t('passkeys.register_failed')) from exc


@router.post('/register/verify')
@audit('passkey_register')
def register_verify(payload: PasskeyRegisterVerify, request: Request, response: Response,
        manager: SessionManager = Depends(get_session_manager),
        x_unisport_session: Optional[str] = Header(default=None)):
    response.headers['Cache-Control'] = 'no-store'
    account_key, user_name = _require_account(manager)
    rp_id, origin = _rp(request)
    try:
        created = passkey_auth.finish_registration(account_key, user_name, payload.label, payload.credential, rp_id, origin)
    except passkey_auth.PasskeyError as exc:
        raise HTTPException(400, detail=t('passkeys.register_failed')) from exc

    linked = False
    if x_unisport_session and re.fullmatch(r'[A-Za-z0-9_-]{43}', x_unisport_session):
        owner = unisport_auth.digest(x_unisport_session)
        row = unisport_auth._raw_record(owner)
        if row and row[2].get('phase') == 'connected' and row[2].get('refresh_token_enc'):
            data = row[2]
            passkey_auth.link_unisport_token(
                account_key,
                subject=data['subject'],
                affiliation=data.get('affiliation'),
                name=data.get('name') or user_name,
                refresh_token_enc=data['refresh_token_enc'],
            )
            passkey_auth.record_connection_owner(owner, account_key)
            linked = True
    return {'passkey': created, 'linked': linked}


@router.delete('/{credential_id}')
@audit('passkey_delete')
def remove_passkey(credential_id: str, response: Response, manager: SessionManager = Depends(get_session_manager)):
    response.headers['Cache-Control'] = 'no-store'
    account_key, _ = _require_account(manager)
    if not re.fullmatch(r'[A-Za-z0-9_-]{8,512}', credential_id):
        raise HTTPException(400, detail=t('passkeys.not_found'))
    if not passkey_auth.delete_passkey(account_key, credential_id):
        raise HTTPException(404, detail=t('passkeys.not_found'))
    return {'deleted': True}


@router.post('/login/options')
def login_options(request: Request, response: Response):
    response.headers['Cache-Control'] = 'no-store'
    rp_id, origin = _rp(request)
    try:
        return passkey_auth.begin_authentication(rp_id, origin)
    except passkey_auth.PasskeyError as exc:
        raise HTTPException(429, detail=t('passkeys.login_failed')) from exc


@router.post('/login/verify')
@audit('passkey_login')
async def login_verify(payload: PasskeyLoginVerify, request: Request, response: Response):
    response.headers['Cache-Control'] = 'no-store'
    rp_id, origin = _rp(request)
    try:
        verified = passkey_auth.verify_authentication(payload.credential, rp_id, origin)
    except passkey_auth.PasskeyError as exc:
        raise HTTPException(401, detail=t('passkeys.login_failed')) from exc

    account_key = verified['account_key']
    try:
        id_token, subject, affiliation, name, expires_at, refresh_enc = await passkey_auth.refresh_linked_token(account_key)
    except passkey_auth.PasskeyRevokedError as exc:
        raise HTTPException(401, detail=t('passkeys.token_revoked')) from exc

    if not affiliation:
        raise HTTPException(401, detail=t('passkeys.affiliation_required'))

    unisport_session = unisport_auth.create_connected_session(
        token=id_token,
        subject=subject,
        affiliation=affiliation,
        name=name,
        expires_at=expires_at,
        refresh_token_enc=refresh_enc,
        unisport_only=False,
    )
    owner = unisport_auth.digest(unisport_session)
    account = UnisportAccount(subject, SecretStr(id_token), affiliation)
    try:
        async with asyncio.timeout(60):
            cookies, user, ilias_account_key = await unisport_ilias.exchange(account, owner, lambda: None)
    except (unisport_ilias.ExchangeFailed, ScrapingParsingError, httpx.HTTPError, OutboundUnavailable, OutboundTargetRejected, TimeoutError) as exc:
        unisport_auth.disconnect(owner)
        raise HTTPException(502, detail=t('unisport.ilias_connect_failed')) from exc

    sid = SessionManager.generate_session_id()
    usage_key = activity.account_key(unisport_auth.ISSUER, unisport_auth.CLIENT, subject)
    passkey_auth.record_connection_owner(owner, ilias_account_key)
    SessionManager(sid).save_cookies(cookies, metadata={
        'source': 'unisport_id_token',
        'user_name': user,
        'ilias_account_key': ilias_account_key,
        'user_agent': settings.user_agent,
        'usage_account_key': usage_key,
    })
    browser_cookie(response, sid)
    return {
        'authenticated': True,
        'session_id': sid,
        'unisport_session': unisport_session,
        'user_name': user,
    }
