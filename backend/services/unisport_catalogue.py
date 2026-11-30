"""Shared public snapshots. No account headers, private lists or partial writes.

All offers and derived sport types are cached together per language for 30 min;
details for five min. Last complete snapshots can be served for up to seven days
on failure, explicitly marked stale. Refreshes coalesce across local workers.
"""
import asyncio
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
import json
import os
import re
import sqlite3
import time
from urllib.parse import urlsplit

from bs4 import BeautifulSoup, Comment, NavigableString, Tag

from backend.config import settings
from backend.coordination import CoordinationBusy, SharedLock
from backend.outbound_budget import OutboundUnavailable
from backend.scrapers.dumper import safe_parser
from backend.services.unisport_client import UnisportClient, UnisportReadError

CATALOGUE_TTL = 1800
DETAIL_TTL = 300
AVAILABILITY_MIN_TTL = 5
STALE_TTL = 7 * 86400
MAX_DETAILS = 128
_in_flight: dict[tuple[str, str], asyncio.Task] = {}
FORMAT_TAGS = {
    'p': 'p', 'div': 'div', 'br': 'br', 'ul': 'ul', 'ol': 'ol', 'li': 'li',
    'b': 'strong', 'strong': 'strong', 'i': 'em', 'em': 'em',
    'u': 'u', 's': 's', 'sub': 'sub', 'sup': 'sup',
}


@safe_parser('unisport_public_text')
def offer_html(html, *, formatted=False):
    soup = BeautifulSoup(html, 'lxml')
    for node in soup(['script', 'style', 'iframe', 'object']):
        if not node.decomposed:
            node.decompose()
    content = {'content': soup.get_text(separator='\n', strip=True)}
    if not formatted:
        return content

    for node in soup(['template', 'svg', 'math']):
        if not node.decomposed:
            node.decompose()
    remaining = 2000

    def project(nodes, depth):
        nonlocal remaining
        if depth > 24:
            raise OverflowError
        for node in nodes:
            remaining -= 1
            if remaining < 0:
                raise OverflowError
            if isinstance(node, Comment):
                continue
            if isinstance(node, NavigableString):
                yield str(node)
            elif isinstance(node, Tag):
                kind = FORMAT_TAGS.get(node.name)
                children = list(project(node.children, depth + 1))
                if kind and (children or kind == 'br'):
                    yield {'kind': kind, 'children': children}
                else:
                    yield from children

    try:
        nodes = list(project((soup.body or soup).children, 0))
    except OverflowError:
        return content
    if any(isinstance(node, dict) for node in nodes):
        content['format'] = nodes
    return content


def plain_html(html):
    return offer_html(html)['content']


def text(value):
    return value[:64000] if isinstance(value, str) else ''


def public_url(value):
    if not isinstance(value, str) or '\\' in value or any(ord(char) < 32 or ord(char) == 127 for char in value):
        return None
    try:
        parsed = urlsplit(value)
        if parsed.scheme == 'https' and not parsed.username and not parsed.password and parsed.hostname and (
                parsed.hostname == 'unibe.ch' or parsed.hostname.endswith('.unibe.ch')):
            return value
    except (ValueError, TypeError):
        pass
    return None


_FREE_COST_RE = re.compile(
    r'^(?:none|no fees?|keine|keine gebühren|free|gratis|kostenlos|chf\s*0(?:[.,]00?)?|0(?:[.,]00?)?(?:\s*chf)?)[.!]?$',
    re.IGNORECASE,
)


def has_free_cost(infos) -> bool:
    """Return True when generalInfos specifies a single zero-cost entry."""
    costs = [
        str(item.get('content') or '').strip()
        for item in infos
        if isinstance(item, dict) and str(item.get('title') or '').strip().casefold() in ('costs', 'cost', 'kosten')
    ]
    return len(costs) == 1 and bool(_FREE_COST_RE.match(costs[0]))


def _last_sunday_utc(year: int, month: int) -> datetime:
    last = datetime(year, month + 1, 1, 1, tzinfo=timezone.utc) - timedelta(days=1)
    return last - timedelta(days=(last.weekday() + 1) % 7)


def _zurich_day(value: str):
    if not value:
        return None
    try:
        parsed = datetime.fromisoformat(value.replace('Z', '+00:00'))
    except ValueError:
        return None
    if parsed.tzinfo is None:
        return None
    utc = parsed.astimezone(timezone.utc)
    dst = _last_sunday_utc(utc.year, 3) <= utc < _last_sunday_utc(utc.year, 10)
    return (utc + timedelta(hours=2 if dst else 1)).date()


def is_daily_offer(offer: dict) -> bool:
    """Mirror frontend cardOfferType(offer) === 'daily'."""
    if offer.get('registration_state') == 7:
        return False
    sport = str(offer.get('sport') or '').strip().casefold()
    title = str(offer.get('title') or '').strip()
    if sport == 'tennis' and re.match(r'^tennis (?:freies spiel|individual game)$', title, re.I):
        return True
    if re.search(r'\b(?:am vortag|the (?:day before|previous day))\b', str(offer.get('status') or ''), re.I):
        return True
    if offer.get('offer_type') != 'date_range':
        begin_day = _zurich_day(str(offer.get('begin') or ''))
        opens_day = _zurich_day(str(offer.get('opens') or ''))
        if begin_day is not None and opens_day is not None and (begin_day - opens_day).days == 1:
            return True
    return False


def present_offer(raw, *, detail=False, formatted=False):
    if not isinstance(raw, dict) or type(raw.get('id')) is not int or raw['id'] <= 0 or not isinstance(raw.get('title'), str):
        raise UnisportReadError('invalid_response')
    def nested(key, field):
        value = raw.get(key)
        return text(value.get(field)) if isinstance(value, dict) else ''
    phases = raw.get('datePhase')
    phase_values = phases.get('phase') if isinstance(phases, dict) else None
    date_range = text(raw.get('dateString'))
    recurring = isinstance(phase_values, list) and any(value in ('1', '2', '3', '4', '5') for value in phase_values)
    # A date range describes an offer, but only offerNextDate supplies a
    # confirmed occurrence. Do not expand the range into bookable sessions.
    offer_type = 'training' if recurring else 'date_range' if re.search(r'\d\.\s*[–-]\s*\d', date_range) else 'dated' if date_range else None
    result = dict(id=raw['id'], title=text(raw['title']), sport=text(raw.get('sportName')),
        begin=nested('offerNextDate', 'begin'), end=nested('offerNextDate', 'end'),
        opens=nested('registrationTimeSlot', 'begin'), closes=nested('registrationTimeSlot', 'end'),
        level=nested('performanceLevel', 'title'), location=nested('location', 'title'),
        address=nested('location', 'subtitle'), status=text(raw.get('registration')),
        registration_state=raw['status'] if type(raw.get('status')) is int and 1 <= raw['status'] <= 10 else None,
        requires_confirmation=raw.get('requiresConfirmation') if type(raw.get('requiresConfirmation')) is bool else None,
        schedule_day=text(raw.get('day')), schedule_time=text(raw.get('time')), date_range=date_range,
        offer_type=offer_type,
        free_places=text(raw.get('freePlaces')), cancelled=bool(raw.get('outage')),
        url=public_url(nested('moreInfo', 'url')))
    if detail:
        sport = raw.get('offerSportDetail')
        sport_link = sport.get('moreInfo') if isinstance(sport, dict) else None
        result['sport_url'] = public_url(sport_link.get('url')) if isinstance(sport_link, dict) else None
        infos = raw.get('generalInfos')
        result['infos'] = [dict(title=text(item.get('title')), **offer_html(text(item['content']), formatted=formatted))
            for item in (infos[:40] if isinstance(infos, list) else [])
            if isinstance(item, dict) and text(item.get('content')).strip()]
        for key, source in [('important', 'importantInfo'), ('special', 'specialInfo'), ('outage', 'outage')]:
            value = text(raw.get(source))
            projected = offer_html(value, formatted=formatted) if value.strip() else {'content': ''}
            result[key] = projected['content']
            if 'format' in projected:
                result[f'{key}_format'] = projected['format']
    raw_infos = raw.get('generalInfos')
    if is_daily_offer(result) or (recurring and result['requires_confirmation'] is False):
        cost_items = [
            {'title': text(item.get('title')), 'content': plain_html(text(item.get('content')))}
            for item in (raw_infos[:40] if isinstance(raw_infos, list) else [])
            if isinstance(item, dict)
        ]
        if is_daily_offer(result):
            if text(raw.get('outage')).strip():
                result['quick_candidate'] = False
            elif isinstance(raw_infos, list) and raw_infos:
                result['quick_candidate'] = has_free_cost(cost_items)
        else:
            if any(text(raw.get(key)).strip() for key in ('importantInfo', 'specialInfo')):
                result['quick_candidate'] = False
            elif isinstance(raw_infos, list) and raw_infos:
                result['quick_candidate'] = has_free_cost(cost_items)
    return result


@contextmanager
def database():
    directory = settings.coordination_path / 'unisport-public'
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / 'cache.sqlite3'
    descriptor = os.open(path, os.O_CREAT | os.O_RDWR, 0o600)
    os.close(descriptor)
    db = sqlite3.connect(path, timeout=5)
    try:
        db.execute('CREATE TABLE IF NOT EXISTS cache (key TEXT PRIMARY KEY, fetched REAL, data TEXT)')
        db.execute('CREATE TABLE IF NOT EXISTS refresh_failures (key TEXT PRIMARY KEY, failed_at REAL)')
        with db:
            yield db
    finally:
        db.close()


def read(key):
    with database() as db:
        row = db.execute('SELECT fetched, data FROM cache WHERE key=?', (key,)).fetchone()
    if row and 0 <= time.time() - row[0] <= STALE_TTL:
        try:
            return {**json.loads(row[1]), 'fetched_at': row[0]}
        except (ValueError, TypeError):
            pass
    return None


async def _locked_refresh(key, loader, effective_ttl, refresh, requested):
    try:
        async with SharedLock('unisport-public:' + key, timeout=55).async_():
            current = read(key)
            if current and (current['fetched_at'] >= requested or (not refresh and time.time() - current['fetched_at'] < effective_ttl)):
                return {**current, 'stale': False}
            with database() as db:
                row = db.execute('SELECT failed_at FROM refresh_failures WHERE key=?', (key,)).fetchone()
            if row and row[0] >= requested:
                if current:
                    return {**current, 'stale': True}
                raise UnisportReadError('upstream_unavailable')
            try:
                async with asyncio.timeout(50):
                    data = await loader()
            except (UnisportReadError, OutboundUnavailable, TimeoutError):
                failed_at = max(time.time(), requested)
                with database() as db:
                    db.execute('INSERT OR REPLACE INTO refresh_failures VALUES (?, ?)', (key, failed_at))
                if current:
                    return {**current, 'stale': True}
                raise UnisportReadError('upstream_unavailable') from None
            fetched = max(time.time(), requested)
            with database() as db:
                db.execute('INSERT OR REPLACE INTO cache VALUES (?, ?, ?)', (key, fetched, json.dumps(data)))
                db.execute('DELETE FROM refresh_failures WHERE key=?', (key,))
                db.execute('DELETE FROM cache WHERE fetched<?', (fetched - STALE_TTL,))
                db.execute("DELETE FROM cache WHERE key IN (SELECT key FROM cache WHERE key LIKE 'offer:%' ORDER BY fetched DESC LIMIT -1 OFFSET ?)", (MAX_DETAILS,))
            return {**data, 'fetched_at': fetched, 'stale': False}
    except CoordinationBusy:
        current = read(key)
        if current:
            return {**current, 'stale': True}
        raise UnisportReadError('upstream_unavailable') from None


async def cached(key, loader, ttl, refresh, max_age=None):
    effective_ttl = min(ttl, max(AVAILABILITY_MIN_TTL, max_age)) if max_age is not None else ttl
    requested = time.time()
    previous = read(key)
    if previous and not refresh and requested - previous['fetched_at'] < effective_ttl:
        return {**previous, 'stale': False}
    flight_key = (str(settings.coordination_path), key)
    task = _in_flight.get(flight_key)
    if task is None or task.done():
        task = asyncio.create_task(_locked_refresh(key, loader, effective_ttl, refresh, requested))
        _in_flight[flight_key] = task
        task.add_done_callback(lambda done, fk=flight_key: _in_flight.pop(fk, None) if _in_flight.get(fk) is done else None)
    return await asyncio.shield(task)


async def catalogue(locale, *, refresh=False, max_age=None):
    async def load():
        async with UnisportClient() as client:
            rows = await client.catalogue(locale)
        offers = {}
        for row in rows:
            offer = present_offer(row)
            offers.setdefault(offer['id'], offer)
        items = list(offers.values())
        return {'items': items, 'sports': sorted({item['sport'] for item in items if item['sport']}, key=str.casefold)}
    return await cached('catalogue:' + locale, load, CATALOGUE_TTL, refresh, max_age=max_age)


async def offer(offer_id, locale, *, refresh=False, max_age=None):
    async def load():
        async with UnisportClient() as client:
            raw = await client.offer(offer_id, locale, public=True)
        if raw.get('id') != offer_id:
            raise UnisportReadError('invalid_response')
        return {'offer': present_offer(raw, detail=True, formatted=True)}
    return await cached(f'offer:{locale}:{offer_id}', load, DETAIL_TTL, refresh, max_age=max_age)
