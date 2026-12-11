"""Independent capability-authenticated UniSport prototype endpoints."""
import re
import hmac
import asyncio
import json
import time
import httpx
from typing import Annotated

from fastapi import APIRouter, Depends, Header, HTTPException, Path, Query, Request, Response
from pydantic import BaseModel, Field, SecretStr

from backend.config import settings
from backend.i18n import t, current_language
from backend.observability import audit, emit, unisport_attempt
from backend.services import unisport_auth as auth
from backend.services import unisport_catalogue as public
from backend.services import unisport_booking as booking
from backend.services import unisport_applications as private_lists
from backend.services import unisport_autosign as autosign
from backend.services import unisport_ilias
from backend.auth.session import SessionManager
from backend.scrapers.dumper import ScrapingParsingError
from backend.outbound_targets import OutboundTargetRejected
from backend.coordination import CoordinationBusy
from backend.outbound_budget import OutboundUnavailable
from backend.services.unisport_client import UnisportAccount, UnisportClient, UnisportReadError

router = APIRouter(prefix='/unisport', tags=['unisport'])


@router.get('/availability')
def availability(response: Response):
    """Public feature flag only; credentials and provider data stay private."""
    response.headers['Cache-Control'] = 'no-store'
    return {'enabled': settings.unisport_enabled}


async def owner(response: Response, request: Request, x_unisport_session: Annotated[str | None, Header()] = None):
    response.headers['Cache-Control'] = 'no-store'
    if not settings.unisport_enabled:
        raise HTTPException(404, t('unisport.disabled'))
    if not x_unisport_session or not re.fullmatch(r'[A-Za-z0-9_-]{43}', x_unisport_session):
        raise HTTPException(401, t('unisport.connection_required'))
    identity = auth.digest(x_unisport_session)
    tail = request.url.path.removeprefix('/api/unisport/')
    if request.method != 'DELETE' and not tail.startswith('auth/'):
        current = await auth.ensure_fresh(identity)
        if tail not in ('connection', 'affiliation', 'affiliations', 'ilias-connection'):
            if current and current[1].get('phase') == 'connected':
                from backend import activity
                key = activity.account_key(auth.ISSUER, auth.CLIENT, current[1]['subject'])
                if key:
                    activity.record('unisport:' + identity, account=key, name=current[1].get('name'))
    return identity


Owner = Annotated[str, Depends(owner)]


class Callback(BaseModel):
    callback: str = Field(max_length=10000)


class Affiliation(BaseModel):
    affiliation: str = Field(min_length=1, max_length=512)


class BookingPreparation(BaseModel):
    begin: str = Field(min_length=1, max_length=80)
    kind: str = Field(pattern=r'^(auto|apply|cancel)$')


class BookingSubmission(BaseModel):
    step: str = Field(pattern=r'^(start|quick|answers|confirm)$')
    answers: dict[str, list[str]] = Field(default_factory=dict, max_length=80)


Scope = Annotated[str, Header(min_length=64, max_length=64, pattern=r'^[a-f0-9]{64}$')]
AffiliationHeader = Annotated[str, Header(min_length=1, max_length=512)]
Intent = Annotated[str, Path(pattern=r'^[A-Za-z0-9_-]{43}$')]


def booking_failed(error):
    if isinstance(error, booking.BookingError):
        emit('unisport.booking_rejected', operation='unisport_booking', status=409, reason=error.code)
        if error.code == 'connection_changed':
            return connection_changed()
        messages = {
            'intent_missing': t('unisport.intent_missing'), 'intent_expired': t('unisport.intent_expired'),
            'invalid_answers': t('unisport.invalid_answers'), 'offer_changed': t('unisport.offer_changed'),
            'booking_unavailable': t('unisport.booking_unavailable'),
            'reregistration_unavailable': t('unisport.reregistration_unavailable'),
            'booking_uncertain': t('unisport.booking_uncertain'),
            'unsupported_form': t('unisport.unsupported_form'),
        }
        return HTTPException(409, messages.get(error.code, t('unisport.read_failed')), headers={'Cache-Control': 'no-store'})
    return HTTPException(502, t('unisport.read_failed'), headers={'Cache-Control': 'no-store'})


@router.post('/offers/{offer_id}/booking')
async def prepare_booking(owner: Owner, offer_id: Annotated[int, Path(gt=0)], payload: BookingPreparation, x_unisport_scope: Scope, x_unisport_affiliation: AffiliationHeader):
    state, data = private_account(owner, x_unisport_scope, x_unisport_affiliation)
    with unisport_attempt(offer_id, 'unisport_booking'):
        try:
            return await booking.prepare(owner, state, data, offer_id, payload.begin, payload.kind, locale())
        except (booking.BookingError, UnisportReadError, OutboundUnavailable, CoordinationBusy) as error:
            raise booking_failed(error) from None


@router.get('/bookings/{intent}')
async def booking_status(owner: Owner, intent: Intent, x_unisport_scope: Scope, x_unisport_affiliation: AffiliationHeader):
    state, data = private_account(owner, x_unisport_scope, x_unisport_affiliation)
    try:
        return await booking.operate(owner, state, data, intent)
    except (booking.BookingError, UnisportReadError, OutboundUnavailable, CoordinationBusy) as error:
        raise booking_failed(error) from None


@router.post('/bookings/{intent}')
async def submit_booking(owner: Owner, intent: Intent, payload: BookingSubmission, x_unisport_scope: Scope, x_unisport_affiliation: AffiliationHeader):
    state, data = private_account(owner, x_unisport_scope, x_unisport_affiliation)
    try:
        return await booking.operate(owner, state, data, intent, payload.step, payload.answers)
    except (booking.BookingError, UnisportReadError, OutboundUnavailable, CoordinationBusy) as error:
        raise booking_failed(error) from None


def failed():
    return HTTPException(400, t('unisport.login_failed'), headers={'Cache-Control': 'no-store'})


@router.post('/auth/start')
def start(request: Request, owner: Owner):
    try:
        return auth.start(owner, request.client.host if request.client else 'unknown')
    except auth.LoginError:
        raise failed() from None


@router.post('/auth/complete')
async def complete(payload: Callback, owner: Owner):
    return await finish_login(payload, owner, unisport_only=True)


async def finish_login(payload, owner, *, unisport_only):
    try:
        await auth.complete(owner, payload.callback, unisport_only=unisport_only)
        return {'connected': True}
    except auth.LoginError:
        raise failed() from None


@router.get('/connection')
async def connection(owner: Owner):
    current = await auth.ensure_fresh(owner)
    if not current:
        return {'phase': 'disconnected', 'affiliation': None}
    data = current[1]
    return {'phase': data['phase'], 'affiliation': data.get('affiliation'),
        **({'unisport_only': data['unisport_only']} if 'unisport_only' in data else {}),
        'scope': auth.digest(current[0] + ':' + data['subject']) if data['phase'] == 'connected' else None}


@router.delete('/connection')
async def disconnect(owner: Owner, revoke: bool = False):
    if revoke:
        revoked = await auth.revoke(owner)
        private_lists.drop(owner=owner)
        return {'disconnected': True, 'switch_revoked': revoked}
    auth.disconnect(owner)
    private_lists.drop(owner=owner)
    return {'disconnected': True}


def connected(owner):
    current = auth.record(owner)
    if not current or current[1]['phase'] != 'connected':
        raise HTTPException(401, t('unisport.connection_required'))
    return current[1]


def locale():
    return 'de' if current_language.get() == 'de' else 'en'


def private_account(owner, expected_scope=None, expected_affiliation=None):
    data = connected(owner)
    current = auth.record(owner)
    if not current or current[1] != data:
        raise connection_changed()
    scope = auth.digest(current[0] + ':' + data['subject'])
    if expected_scope and not hmac.compare_digest(expected_scope, scope):
        raise connection_changed()
    if not data['affiliation']:
        raise HTTPException(409, t('unisport.choose_affiliation'))
    if expected_affiliation is not None and expected_affiliation != data['affiliation']:
        raise connection_changed()
    return current[0], data


def connection_changed():
    return HTTPException(409, t('unisport.connection_changed'), headers={'X-Unisport-Connection-Changed': '1'})


def unchanged(owner, state, data):
    current = auth.record(owner)
    if not current or current[0] != state or current[1].get('affiliation') != data['affiliation']:
        raise connection_changed()


@router.post('/ilias-connection')
@audit('auth_sync')
async def connect_ilias(owner: Owner, x_unisport_scope: Scope, x_unisport_affiliation: AffiliationHeader,
        response: Response, x_session_id: Annotated[str | None, Header()] = None, *, renew_only: bool = False):
    await auth.ensure_fresh(owner)
    state, data = private_account(owner, x_unisport_scope, x_unisport_affiliation)
    def validate():
        current = auth.record(owner)
        if not current or current != (state, data):
            raise connection_changed()
    account = UnisportAccount(data['subject'], SecretStr(data['token']), data['affiliation'])
    from backend import activity
    usage_key = activity.account_key(auth.ISSUER, auth.CLIENT, data['subject'])
    # Only an explicit capability may nominate the existing cache/session owner.
    previous = SessionManager(x_session_id) if x_session_id and re.fullmatch(r'[A-Za-z0-9_-]{1,256}', x_session_id) and x_session_id != 'default' else None
    snapshot = previous._read_data() if previous else {}
    if renew_only and (not snapshot.get('cookies') or snapshot.get('metadata', {}).get('source') != 'unisport_id_token'):
        raise connection_changed()
    try:
        async with asyncio.timeout(60):
            cookies, user, account_key = await unisport_ilias.exchange(account, owner, validate)
            old_meta = snapshot.get('metadata', {})
            old_source = old_meta.get('source') == 'unisport_id_token'
            old_key = old_meta.get('ilias_account_key') if old_source else None
            old_usage_key = old_meta.get('usage_account_key') if old_source else None
            if snapshot.get('cookies') and not old_key and not (old_usage_key and usage_key):
                try:
                    _, old_key = await unisport_ilias.existing_identity(snapshot['cookies'], owner, validate)
                except (unisport_ilias.ExchangeFailed, ScrapingParsingError, httpx.HTTPError, OutboundUnavailable, OutboundTargetRejected):
                    old_key = None
            same_ilias = bool(old_key and hmac.compare_digest(old_key, account_key))
            same_subject = bool(not old_key and old_usage_key and usage_key and hmac.compare_digest(old_usage_key, usage_key))
            renewed = bool(snapshot.get('cookies') and (same_ilias or same_subject))
            if renew_only and not same_ilias:
                raise connection_changed()
        # Serialize the final connection check against disconnect/replacement.
        # Reuse the capability only after proving the same unique ILIAS login.
        with auth.database() as db:
            db.execute('BEGIN IMMEDIATE')
            row = db.execute('SELECT state,expires,data FROM connections WHERE owner=?', (owner,)).fetchone()
            if not row or row[0] != state or row[1] <= time.time() or json.loads(row[2]) != data:
                raise connection_changed()
            metadata = {'source': 'unisport_id_token', 'user_name': user,
                'ilias_account_key': account_key, 'user_agent': settings.user_agent,
                'usage_account_key': usage_key}
            if renewed:
                if not previous.replace_unchanged(snapshot, cookies, metadata):
                    raise connection_changed()
                sid = previous.session_id
            else:
                sid = SessionManager.generate_session_id()
                SessionManager(sid).save_cookies(cookies, metadata=metadata)
        from backend.services import passkey_auth
        passkey_auth.record_connection_owner(owner, account_key)
        passkey_auth.relink_if_passkeys_exist(
            account_key,
            subject=data['subject'],
            affiliation=data['affiliation'],
            name=data.get('name') or user,
            refresh_token_enc=data.get('refresh_token_enc'),
        )
        return {'authenticated': True, 'session_id': sid, 'user_name': user, 'renewed': renewed}
    except (unisport_ilias.ExchangeFailed, ScrapingParsingError, httpx.HTTPError, OutboundUnavailable, OutboundTargetRejected, CoordinationBusy, TimeoutError) as error:
        # Report expected rejection as a completed audit outcome, with a fixed
        # stage only. Never include provider bodies, URLs, cookies or tokens.
        response.status_code = 422 if isinstance(error, (unisport_ilias.ExchangeFailed, ScrapingParsingError)) else 502
        response.headers['X-ILIAS-Verification-Stage'] = error.stage if isinstance(error, unisport_ilias.ExchangeFailed) else 'upstream'
        return {'authenticated': False, 'detail': t('unisport.ilias_connect_failed')}


@router.get('/catalogue')
async def catalogue(owner: Owner, refresh: bool = False, max_age: Annotated[int | None, Query(ge=5, le=1800)] = None):
    try:
        return await public.catalogue(locale(), refresh=refresh, max_age=max_age)
    except UnisportReadError:
        raise HTTPException(502, t('unisport.read_failed')) from None


@router.get('/offers/{offer_id}')
async def offer(owner: Owner, offer_id: Annotated[int, Path(gt=0)], refresh: bool = False, max_age: Annotated[int | None, Query(ge=5, le=300)] = None):
    try:
        return await public.offer(offer_id, locale(), refresh=refresh, max_age=max_age)
    except UnisportReadError:
        raise HTTPException(502, t('unisport.read_failed')) from None


@router.get('/bookmarks')
async def bookmarks(owner: Owner, x_unisport_scope: Annotated[str | None, Header(max_length=64, pattern=r'^[a-f0-9]{64}$')] = None):
    state, data = private_account(owner, x_unisport_scope)
    try:
        async with UnisportClient(UnisportAccount(data['subject'], SecretStr(data['token']), data['affiliation'])) as client:
            rows = await client.bookmarks(locale())
        unchanged(owner, state, data)
        items = {}
        for row in rows:
            if type(row.get('id')) is not int or row['id'] <= 0:
                raise UnisportReadError('invalid_response')
            # Membership is personal; occurrence and availability come from the
            # separately cached public catalogue/detail, never this stale DTO.
            items.setdefault(row['id'], {'id': row['id'], 'title': public.text(row.get('title'))})
        return {'items': list(items.values())}
    except UnisportReadError:
        raise HTTPException(502, t('unisport.read_failed')) from None


@router.get('/affiliations')
async def affiliations(owner: Owner):
    try:
        return {'affiliations': await auth.affiliations(owner, connected(owner))}
    except auth.LoginError:
        raise failed() from None


@router.put('/affiliation')
async def select_affiliation(payload: Affiliation, owner: Owner):
    try:
        await auth.select_affiliation(owner, payload.affiliation)
        return {'affiliation': payload.affiliation}
    except auth.LoginError:
        raise failed() from None


@router.get('/applications')
async def applications(owner: Owner, x_unisport_scope: Annotated[str | None, Header(max_length=64, pattern=r'^[a-f0-9]{64}$')] = None,
        x_unisport_affiliation: Annotated[str | None, Header(max_length=512)] = None, metadata: bool = False, refresh: bool = False,
        history: bool = False):
    state, data = private_account(owner, x_unisport_scope, x_unisport_affiliation)
    account = UnisportAccount(data['subject'], SecretStr(data['token']), data['affiliation'])
    try:
        async with UnisportClient(account) as client:
            result = await private_lists.snapshot(owner, state, account, locale(), lambda: client.applications(locale()),
                lambda: unchanged(owner, state, data), refresh=refresh)
        if history:
            result = {**result, 'items': private_lists.with_history(account, result['items'])}
        unchanged(owner, state, data)
        return result if metadata else result['items']
    except (UnisportReadError, OutboundUnavailable, CoordinationBusy):
        raise HTTPException(502, t('unisport.read_failed')) from None


class AutosignRequest(BaseModel):
    offer_id: int = Field(gt=0)
    begin: str = Field(default='', max_length=64)
    mode: str = Field(pattern=r'^(?:once|series)$')
    opens: str | None = Field(default=None, max_length=64)
    title: str = Field(default='', max_length=300)


@router.get('/autosign')
def list_autosign(owner: Owner, x_unisport_scope: Scope, x_unisport_affiliation: AffiliationHeader):
    state, data = private_account(owner, x_unisport_scope, x_unisport_affiliation)
    scope = auth.digest('subject:' + data['subject'])
    return {'items': autosign.list_rules(owner, scope, data['affiliation'])}


@router.post('/autosign')
def upsert_autosign(payload: AutosignRequest, owner: Owner, x_unisport_scope: Scope, x_unisport_affiliation: AffiliationHeader):
    state, data = private_account(owner, x_unisport_scope, x_unisport_affiliation)
    scope = auth.digest('subject:' + data['subject'])
    try:
        rule = autosign.upsert_rule(
            owner, scope, data['affiliation'],
            offer_id=payload.offer_id, begin=payload.begin, mode=payload.mode,
            opens=payload.opens, locale=locale(), title=payload.title,
        )
    except autosign.AutosignError as exc:
        raise HTTPException(400, t('unisport.booking_rejected')) from exc
    return {'rule': rule}


@router.delete('/autosign')
def delete_autosign(
    owner: Owner, x_unisport_scope: Scope, x_unisport_affiliation: AffiliationHeader,
    offer_id: int, begin: str = '', mode: str | None = None,
):
    state, data = private_account(owner, x_unisport_scope, x_unisport_affiliation)
    scope = auth.digest('subject:' + data['subject'])
    deleted = autosign.delete_rule(
        owner, scope, data['affiliation'],
        offer_id=offer_id, begin=begin, mode=mode,
    )
    return {'deleted': deleted}
