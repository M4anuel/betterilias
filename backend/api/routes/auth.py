from backend.observability import audit
from typing import Dict, Any, Optional
from fastapi import APIRouter, Depends, Header, HTTPException, Response, status
import asyncio
import httpx
import re
from backend.outbound_budget import OutboundUnavailable
from backend.outbound_targets import OutboundTargetRejected
from backend.services.session_logout import end_native_session
from backend.scrapers.dumper import ScrapingParsingError
from pydantic import BaseModel, Field
from backend.i18n import t
from backend.config import settings
from backend.api.deps import get_ilias_client, get_session_manager, get_optional_session_manager, valid_session_id, browser_cookie
from backend.auth.session import SessionManager
from backend.schemas import AuthStatus, ExtensionSyncInput, ExtensionSyncResponse, MobileSessionResponse
from backend.services.ilias_client import IliasClient
from backend.coordination import issue_handoff, claim_handoff_details

router = APIRouter(prefix='/auth', tags=['Authentication'])


@router.post('/mobile-session', response_model=MobileSessionResponse)
@audit('auth_handoff')
async def prepare_mobile_session(response: Response,
    x_unisport_session: Optional[str] = Header(default=None),
    client: IliasClient = Depends(get_ilias_client),
    manager: SessionManager = Depends(get_session_manager)):
    if manager.session_id == 'default' or not (await client.get_auth_status()).authenticated:
        raise HTTPException(401, detail=t('auth.session_required'))
    unisport_owner = None
    if x_unisport_session and re.fullmatch(r'[A-Za-z0-9_-]{43}', x_unisport_session):
        from backend.services import unisport_auth
        candidate_owner = unisport_auth.digest(x_unisport_session)
        row = unisport_auth._raw_record(candidate_owner)
        if row and row[2].get('phase') == 'connected':
            unisport_owner = candidate_owner
    response.headers['Cache-Control'] = 'no-store'
    return {'handoff_token': issue_handoff(manager.session_id, unisport_owner=unisport_owner), 'expires_in': 60}


class HandoffClaim(BaseModel):
    token: str = Field(min_length=32, max_length=256)


@router.post('/claim')
@audit('auth_claim')
def claim_connection(payload: HandoffClaim, response: Response):
    sid, unisport_owner = claim_handoff_details(payload.token)
    if not sid or not SessionManager(sid).has_cookies():
        raise HTTPException(401, detail=t('auth.handoff_expired'))
    browser_cookie(response, sid)
    result: Dict[str, Any] = {'session_id': sid}
    if unisport_owner:
        from backend.services import unisport_auth
        mobile_unisport = unisport_auth.clone_connection_for_handoff(unisport_owner)
        if mobile_unisport:
            result['unisport_session'] = mobile_unisport
    return result


@router.get('/status', response_model=AuthStatus)
async def check_status(response: Response, verification: bool = False, manager=Depends(get_optional_session_manager)):
    response.headers['Cache-Control'] = 'no-store'
    if manager is None:
        return AuthStatus(authenticated=False, cookies_present=False, verification='missing' if verification else None)
    client = IliasClient(manager=manager)
    result = await client.get_auth_status(verification=True) if verification else await client.get_auth_status()
    if result.authenticated:
        result.session_id = manager.session_id
        browser_cookie(response, manager.session_id)
    return result


@router.post('/sync', response_model=ExtensionSyncResponse)
@audit('auth_sync')
async def sync_extension_cookies(payload: ExtensionSyncInput, response: Response):
    # Extension-only login: never inherit an ambient browser/default session.
    response.headers['Cache-Control'] = 'no-store'
    raw_cookies = payload.cookies
    if not raw_cookies or not isinstance(raw_cookies, dict):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=t('PHPSESSID cookie is missing from the submitted payload.')
        )

    # Sanitize cookies: retain only legitimate ILIAS auth/session cookies
    # and filter out invalid/corrupt keys containing RFC 6265 separators (e.g. preferences|{})
    cookies: Dict[str, str] = {}
    for k, v in raw_cookies.items():
        if not isinstance(k, str) or not isinstance(v, str):
            continue
        if any(c in k for c in ('{', '}', '|', '[', ']', '(', ')', '<', '>', '@', ',', ';', ':', '\\', '"', '/', '?', '=')):
            continue
        if k in ("PHPSESSID", "ilClientId") or k.startswith("_shibsession_") or k.startswith("il_"):
            cookies[k] = v

    if not cookies.get("PHPSESSID"):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=t('PHPSESSID cookie is missing from the submitted payload.')
        )

    # Ensure ilClientId is set (Uni Bern requires ilias3_unibe client identifier)
    from backend.config import settings
    if "ilClientId" not in cookies:
        cookies["ilClientId"] = settings.ilias_client_id

    # Only an existing, exactly matching capability can be refreshed. Unknown
    # client-provided identifiers never select a filename or establish a session.
    sid = payload.session_id
    if not valid_session_id(sid) or not SessionManager(sid).has_cookies():
        sid = SessionManager.generate_session_id()
    snapshot = SessionManager(sid)._read_data()
    # The Companion may still hold a capability subsequently renewed through
    # UniBE. Give browser-cookie sync its own capability instead of silently
    # replacing that connection with the browser's possibly different account.
    protected = snapshot.get('metadata', {}).get('source') == 'unisport_id_token'
    if protected:
        sid = SessionManager.generate_session_id()
        snapshot = {}
    metadata: Dict[str, Any] = {'source': payload.source or 'extension'}
    if payload.user_agent:
        metadata['user_agent'] = payload.user_agent
    # Invalid incoming cookies must not replace a working user's credentials.
    class IncomingSession(SessionManager):
        def load_cookies(self):
            return cookies

        def load_metadata(self):
            return metadata

    incoming = IncomingSession(sid)
    is_valid, user_or_msg = await incoming.verify_session()
    if is_valid:
        identity = await incoming.resolve_user_identity()
        new_key = identity.get('user_key')
        if identity.get('display_name'):
            user_or_msg = identity['display_name']
        if new_key:
            metadata['user_key'] = new_key

        previous_meta = SessionManager(sid).load_metadata()
        previous_key = previous_meta.get('user_key')
        previous_user = previous_meta.get('user_name')
        if (previous_key and new_key and previous_key != new_key) or (previous_user and previous_user != user_or_msg):
            sid = SessionManager.generate_session_id()
        metadata['user_name'] = user_or_msg
        manager = SessionManager(sid)
        if snapshot and sid == payload.session_id:
            if not manager.replace_unchanged(snapshot, cookies, metadata):
                protected = True
                sid = SessionManager.generate_session_id()
                SessionManager(sid).save_cookies(cookies, metadata=metadata)
        else:
            manager.save_cookies(cookies, metadata=metadata)
        if not protected and payload.session_id and valid_session_id(payload.session_id) and payload.session_id != sid:
            from backend.services.calendar_service import calendar_service
            calendar_service.migrate_tenant_state(payload.session_id, sid)
    return ExtensionSyncResponse(success=True, authenticated=is_valid,
        session_id=sid, user_name=user_or_msg if is_valid else None,
        user_key=metadata.get('user_key') if is_valid else None,
        message=t('Erfolgreich mit ILIAS synchronisiert') if is_valid else t('auth.session_required'))


@router.post('/logout')
@audit('auth_logout')
async def logout(response: Response, manager: SessionManager = Depends(get_session_manager),
        x_ilias_logout: str = Header(default=''),
        x_switch_revoke: str = Header(default=''),
        x_unisport_session: Optional[str] = Header(default=None)):
    native_logout = None
    switch_revoked = None
    try:
        if x_ilias_logout == '1':
            native_logout = False
            try:
                # Obtain the current rtoken from the authenticated account menu.
                async with asyncio.timeout(10), manager.get_http_client() as client:
                    native_logout = await end_native_session(client)
            except (httpx.HTTPError, OutboundUnavailable, OutboundTargetRejected, ScrapingParsingError, TimeoutError):
                pass
        if x_switch_revoke == '1':
            from backend.services import passkey_auth, unisport_auth, unisport_applications
            meta = manager.load_metadata()
            account_key = meta.get('ilias_account_key') or meta.get('user_key') or meta.get('usage_account_key')
            owners_to_revoke = set()
            if isinstance(account_key, str) and account_key.strip():
                passkey_auth.clear_unisport_token(account_key)
                owners_to_revoke.update(passkey_auth.pop_connection_owners(account_key))
            if x_unisport_session and re.fullmatch(r'[A-Za-z0-9_-]{43}', x_unisport_session):
                owners_to_revoke.add(unisport_auth.digest(x_unisport_session))
            for owner in owners_to_revoke:
                res = await unisport_auth.revoke(owner)
                switch_revoked = res if switch_revoked is None else (bool(switch_revoked) and bool(res))
                unisport_applications.drop(owner=owner)
    finally:
        cleared = manager.clear_session()
    if not cleared and manager.has_cookies():
        raise HTTPException(503, detail=t('companion.logout_failed'))
    response.delete_cookie('betterilias_session', path='/api')
    response.headers['Cache-Control'] = 'no-store'
    return {'success': True, 'ilias_logout_confirmed': native_logout,
        'switch_revoked': switch_revoked,
        'message': t('Session cleared.') if cleared else t('No active session was found.')}
