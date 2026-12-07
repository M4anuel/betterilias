"""Server-side UniSport autosign-in rules and background scheduler.

Rules are bound to (owner, scope, affiliation) in SQLite. Execution acquires
per-rule SharedLock, refreshes OIDC tokens via unisport_auth.ensure_fresh, and
only submits offers that pass booking.quick_registration (free, no forms).
"""
import asyncio
from contextlib import suppress
from datetime import datetime, timezone
import logging
import secrets
import sqlite3
import time

from backend.config import settings
from backend.coordination import SharedLock
from backend.outbound_budget import OutboundUnavailable
from backend.services import unisport_auth as auth
from backend.services import unisport_booking as booking
from backend.services.unisport_client import UnisportReadError

POLL_INTERVAL = 15.0
OPEN_RETRY_DELAYS = (0.5, 1.0, 3.0, 5.0, 10.0, 30.0)
OPEN_GRACE_SECONDS = 60.0
SERIES_RECHECK_SECONDS = 300.0
logger = logging.getLogger(__name__)


class AutosignError(Exception):
    def __init__(self, code: str):
        self.code = code
        super().__init__(code)


def _tables(db: sqlite3.Connection) -> None:
    db.execute(
        '''CREATE TABLE IF NOT EXISTS sport_autosign_rules (
            id TEXT PRIMARY KEY,
            owner TEXT NOT NULL,
            scope TEXT NOT NULL,
            affiliation TEXT NOT NULL,
            offer_id INTEGER NOT NULL,
            begin TEXT NOT NULL,
            mode TEXT NOT NULL,
            opens_at REAL,
            locale TEXT NOT NULL DEFAULT 'en',
            title TEXT NOT NULL DEFAULT '',
            status TEXT NOT NULL,
            last_error TEXT NOT NULL DEFAULT '',
            last_run_at REAL,
            last_intent TEXT NOT NULL DEFAULT '',
            retry_count INTEGER NOT NULL DEFAULT 0,
            next_attempt_at REAL,
            created_at REAL NOT NULL,
            updated_at REAL NOT NULL,
            UNIQUE(owner, scope, affiliation, offer_id, begin, mode)
        )'''
    )
    columns = {row[1] for row in db.execute('PRAGMA table_info(sport_autosign_rules)')}
    if 'retry_count' not in columns:
        db.execute('ALTER TABLE sport_autosign_rules ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0')
    if 'next_attempt_at' not in columns:
        db.execute('ALTER TABLE sport_autosign_rules ADD COLUMN next_attempt_at REAL')
    if 'series_after' not in columns:
        db.execute('ALTER TABLE sport_autosign_rules ADD COLUMN series_after REAL')
    db.execute(
        'CREATE INDEX IF NOT EXISTS idx_sport_autosign_due '
        'ON sport_autosign_rules (status, opens_at)'
    )
    db.execute(
        'CREATE INDEX IF NOT EXISTS idx_sport_autosign_next_attempt '
        'ON sport_autosign_rules (status, next_attempt_at)'
    )


def _parse_iso_timestamp(value: str | None) -> float | None:
    if not isinstance(value, str) or not value.strip():
        return None
    try:
        parsed = datetime.fromisoformat(value.strip().replace('Z', '+00:00'))
    except ValueError:
        return None
    if parsed.tzinfo is None:
        return None
    return parsed.astimezone(timezone.utc).timestamp()


def _project_rule(row: tuple) -> dict:
    return {
        'id': row[0],
        'offer_id': row[1],
        'begin': row[2],
        'mode': row[3],
        'opens_at': row[4],
        'title': row[5],
        'status': row[6],
        'last_error': row[7],
        'last_run_at': row[8],
        'created_at': row[9],
        'updated_at': row[10],
    }


_PUBLIC_COLS = (
    'id, offer_id, begin, mode, opens_at, title, status, '
    'last_error, last_run_at, created_at, updated_at'
)


def list_rules(owner: str, scope: str, affiliation: str) -> list[dict]:
    with auth.database() as db:
        _tables(db)
        rows = db.execute(
            f'SELECT {_PUBLIC_COLS} FROM sport_autosign_rules '
            'WHERE scope=? AND affiliation=? ORDER BY created_at DESC',
            (scope, affiliation),
        ).fetchall()
    return [_project_rule(row) for row in rows]


def upsert_rule(
    owner: str,
    scope: str,
    affiliation: str,
    *,
    offer_id: int,
    begin: str,
    mode: str,
    opens: str | None = None,
    locale: str = 'en',
    title: str = '',
) -> dict:
    if type(offer_id) is not int or offer_id <= 0:
        raise AutosignError('invalid_offer')
    if mode not in ('once', 'series'):
        raise AutosignError('invalid_mode')
    if locale not in ('en', 'de'):
        locale = 'en'
    clean_begin = begin.strip() if mode == 'once' else ''
    if mode == 'once' and _parse_iso_timestamp(clean_begin) is None:
        raise AutosignError('invalid_begin')
    # The catalogue's opening hint can belong to an earlier series occurrence.
    opens_at = _parse_iso_timestamp(opens) if mode == 'once' else None
    clean_title = title.strip()[:300]
    now = time.time()
    with auth.database() as db:
        _tables(db)
        existing = db.execute(
            'SELECT id FROM sport_autosign_rules '
            'WHERE scope=? AND affiliation=? AND offer_id=? AND begin=? AND mode=?',
            (scope, affiliation, offer_id, clean_begin, mode),
        ).fetchone()
        rule_id = existing[0] if existing else secrets.token_urlsafe(18)
        if existing:
            db.execute(
                'UPDATE sport_autosign_rules SET owner=?, opens_at=?, locale=?, title=?, status=?, '
                'last_error=?, retry_count=0, next_attempt_at=NULL, updated_at=? WHERE id=?',
                (owner, opens_at, locale, clean_title, 'scheduled', '', now, rule_id),
            )
        else:
            db.execute(
                'INSERT INTO sport_autosign_rules '
                '(id, owner, scope, affiliation, offer_id, begin, mode, opens_at, locale, title, '
                'status, last_error, last_run_at, last_intent, created_at, updated_at) '
                'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                (
                    rule_id, owner, scope, affiliation, offer_id, clean_begin, mode,
                    opens_at, locale, clean_title, 'scheduled', '', None, '', now, now,
                ),
            )
        row = db.execute(
            f'SELECT {_PUBLIC_COLS} FROM sport_autosign_rules WHERE id=?',
            (rule_id,),
        ).fetchone()
    return _project_rule(row)


def delete_rule(
    owner: str,
    scope: str,
    affiliation: str,
    *,
    offer_id: int,
    begin: str = '',
    mode: str | None = None,
) -> int:
    with auth.database() as db:
        _tables(db)
        if mode in ('once', 'series'):
            clean_begin = begin.strip() if mode == 'once' else ''
            return db.execute(
                'DELETE FROM sport_autosign_rules '
                'WHERE scope=? AND affiliation=? AND offer_id=? AND begin=? AND mode=?',
                (scope, affiliation, offer_id, clean_begin, mode),
            ).rowcount
        return db.execute(
            'DELETE FROM sport_autosign_rules '
            'WHERE scope=? AND affiliation=? AND offer_id=? AND (begin=? OR mode=?)',
            (scope, affiliation, offer_id, begin.strip(), 'series'),
        ).rowcount


def _update_rule_status(
    rule_id: str,
    *,
    status: str,
    last_error: str = '',
    last_intent: str = '',
) -> None:
    now = time.time()
    with auth.database() as db:
        _tables(db)
        db.execute(
            'UPDATE sport_autosign_rules SET status=?, last_error=?, last_intent=?, '
            'retry_count=0, next_attempt_at=NULL, last_run_at=?, updated_at=? WHERE id=?',
            (status, last_error[:500], last_intent, now, now, rule_id),
        )


def _schedule_open_retry(rule_id: str, retry_count: int) -> float | None:
    """Persist the next opening retry and return its delay, if one remains."""
    if retry_count >= len(OPEN_RETRY_DELAYS):
        return None
    delay = OPEN_RETRY_DELAYS[retry_count]
    now = time.time()
    with auth.database() as db:
        _tables(db)
        db.execute(
            "UPDATE sport_autosign_rules SET retry_count=?, next_attempt_at=?, "
            "last_run_at=?, updated_at=? WHERE id=? AND status='scheduled'",
            (retry_count + 1, now + delay, now, now, rule_id),
        )
    return delay


def _schedule_series(rule_id: str, *, opens_at: float | None = None, completed: float | None = None,
                     reason: str = '', receipt: str | None = None) -> str:
    now = time.time()
    with auth.database() as db:
        db.execute(
            "UPDATE sport_autosign_rules SET opens_at=?, next_attempt_at=?, retry_count=0, "
            "series_after=COALESCE(?, series_after), last_error=?, "
            "last_intent=COALESCE(?, last_intent), last_run_at=COALESCE(?, last_run_at), updated_at=? "
            "WHERE id=? AND status='scheduled'",
            (opens_at, now + SERIES_RECHECK_SECONDS if opens_at is None else None,
             completed, reason, receipt, now if receipt else None, now, rule_id),
        )
    return 'scheduled'


async def _execute_rule(rule_id: str) -> str | None:
    """Execute one scheduled rule under SharedLock; returns final status or None."""
    async with SharedLock('unisport-autosign:' + rule_id).async_():
        with auth.database() as db:
            _tables(db)
            row = db.execute(
                'SELECT id, owner, scope, affiliation, offer_id, begin, mode, opens_at, locale, status, '
                'retry_count, next_attempt_at, series_after, last_run_at, last_intent '
                'FROM sport_autosign_rules WHERE id=?',
                (rule_id,),
            ).fetchone()
        if not row:
            return None
        (_, owner, scope, affiliation, offer_id, begin, mode, opens_at, locale,
         status, retry_count, next_attempt_at, series_after, last_run_at, last_intent) = row
        if status != 'scheduled':
            return status
        now = time.time()
        if retry_count > 0 and opens_at is not None and opens_at + OPEN_GRACE_SECONDS <= now:
            if mode == 'series':
                return _schedule_series(rule_id, reason='booking_unavailable')
            _update_rule_status(rule_id, status='failed', last_error='booking_unavailable')
            return 'failed'
        if next_attempt_at is not None and next_attempt_at > now:
            return status
        if opens_at is not None and opens_at > now + 1.0:
            return status

        current = await auth.ensure_fresh(owner)
        if not current or current[1].get('phase') != 'connected' or current[1].get('affiliation') != affiliation:
            _update_rule_status(rule_id, status='auth_expired', last_error='connection_required')
            return 'auth_expired'
        state, data = current
        if scope not in (auth.digest(state + ':' + data['subject']), auth.digest('subject:' + data['subject'])):
            _update_rule_status(rule_id, status='auth_expired', last_error='connection_changed')
            return 'auth_expired'

        target_begin = begin
        if mode == 'series':
            try:
                async with booking.UnisportClient(booking.account_for(data)) as client:
                    raw = await client.offer(offer_id, locale)
            except (UnisportReadError, OutboundUnavailable, booking.BookingError):
                return _schedule_series(rule_id, reason='read_failed')

            target_begin = booking.occurrence(raw) or ''
            start = _parse_iso_timestamp(target_begin)
            now = time.time()
            if raw.get('id') != offer_id or start is None or start <= now or raw.get('outage'):
                return _schedule_series(rule_id, reason='offer_changed')
            if series_after is not None and start <= series_after:
                return _schedule_series(rule_id)

            window = raw.get('registrationTimeSlot')
            opening = _parse_iso_timestamp(window.get('begin')) if isinstance(window, dict) else None
            closing = _parse_iso_timestamp(window.get('end')) if isinstance(window, dict) else None
            if window is not None and (opening is None or closing is None or not opening < min(closing, start) or closing <= now):
                return _schedule_series(rule_id, reason='offer_changed')
            # Old dormant series have no occurrence watermark. Their previous
            # successful run must predate the new provider opening.
            if series_after is None and opens_at is None and last_intent and last_run_at is not None:
                if opening is None or opening <= last_run_at:
                    return _schedule_series(rule_id)
            if opening is not None and opening > now:
                return _schedule_series(rule_id, opens_at=opening)
            if raw.get('status') != 1 and (opening is None or now >= opening + OPEN_GRACE_SECONDS):
                return _schedule_series(rule_id, completed=start, reason='booking_unavailable')
            if opening is not None and opening != opens_at:
                _schedule_series(rule_id, opens_at=opening)
                opens_at, retry_count = opening, 0

        if not target_begin:
            _update_rule_status(rule_id, status='failed', last_error='offer_changed')
            return 'failed'

        try:
            prepared = await booking.prepare(owner, state, data, offer_id, target_begin, 'apply', locale)
        except booking.BookingError as exc:
            if exc.code == 'booking_unavailable' and opens_at is not None and time.time() < opens_at + OPEN_GRACE_SECONDS:
                delay = _schedule_open_retry(rule_id, retry_count)
                if delay is not None:
                    logger.info(
                        'UniSport AutoSignIn will retry during the opening grace period',
                        extra={
                            'autosign_event': 'opening_retry_scheduled',
                            'autosign_rule_id': rule_id,
                            'autosign_offer_id': offer_id,
                            'autosign_error': exc.code,
                            'autosign_retry_number': retry_count + 1,
                            'autosign_retry_delay_seconds': delay,
                        },
                    )
                    return 'scheduled'
            if mode == 'series' and exc.code in ('booking_unavailable', 'offer_changed', 'reregistration_unavailable'):
                return _schedule_series(rule_id, reason=exc.code)
            _update_rule_status(rule_id, status='failed', last_error=exc.code)
            return 'failed'
        except (UnisportReadError, OutboundUnavailable):
            if mode == 'series':
                return _schedule_series(rule_id, reason='read_failed')
            _update_rule_status(rule_id, status='failed', last_error='read_failed')
            return 'failed'

        if not booking.quick_registration(prepared['offer']):
            _update_rule_status(
                rule_id, status='skipped', last_error='manual_required', last_intent=prepared['intent'],
            )
            return 'skipped'

        try:
            result = await booking.operate(owner, state, data, prepared['intent'], step='quick')
        except booking.BookingError as exc:
            _update_rule_status(
                rule_id, status='failed', last_error=exc.code, last_intent=prepared['intent'],
            )
            return 'failed'
        except (UnisportReadError, OutboundUnavailable):
            _update_rule_status(
                rule_id, status='failed', last_error='booking_uncertain', last_intent=prepared['intent'],
            )
            return 'failed'

        phase = result.get('phase')
        if phase == 'confirmed':
            provider_status = str(result.get('provider_status') or '').lower()
            final = 'waiting_list' if ('wait' in provider_status or 'warteliste' in provider_status) else 'confirmed'
            if mode == 'series':
                return _schedule_series(rule_id, completed=start, receipt=prepared['intent'])
            _update_rule_status(rule_id, status=final, last_error='', last_intent=prepared['intent'])
            return final
        if phase == 'form':
            _update_rule_status(
                rule_id, status='skipped', last_error='manual_required', last_intent=prepared['intent'],
            )
            return 'skipped'
        if phase == 'rejected':
            _update_rule_status(
                rule_id, status='failed',
                last_error=result.get('reason') or 'booking_rejected',
                last_intent=prepared['intent'],
            )
            return 'failed'
        _update_rule_status(
            rule_id, status='failed', last_error='booking_uncertain', last_intent=prepared['intent'],
        )
        return 'failed'


async def execute_rule(rule_id: str) -> str | None:
    """Run one rule and emit a concise, structured attempt record."""
    with auth.database() as db:
        _tables(db)
        row = db.execute(
            'SELECT offer_id, mode FROM sport_autosign_rules WHERE id=?', (rule_id,),
        ).fetchone()
    if not row:
        return None

    offer_id, mode = row
    started = time.monotonic()
    try:
        result = await _execute_rule(rule_id)
    except Exception:
        logger.exception(
            'UniSport AutoSignIn attempt raised an unexpected error',
            extra={
                'autosign_event': 'attempt_error',
                'autosign_rule_id': rule_id,
                'autosign_offer_id': offer_id,
                'autosign_mode': mode,
                'autosign_duration_ms': round((time.monotonic() - started) * 1000),
            },
        )
        raise

    with auth.database() as db:
        row = db.execute(
            'SELECT last_error FROM sport_autosign_rules WHERE id=?', (rule_id,),
        ).fetchone()
    logger.info(
        'UniSport AutoSignIn attempt finished',
        extra={
            'autosign_event': 'attempt_finished',
            'autosign_rule_id': rule_id,
            'autosign_offer_id': offer_id,
            'autosign_mode': mode,
            'autosign_result': result or 'missing',
            'autosign_error': row[0] if row else '',
            'autosign_duration_ms': round((time.monotonic() - started) * 1000),
        },
    )
    return result


async def run_due_rules() -> float:
    """Run any due scheduled rules and return seconds until the next scheduled rule."""
    now = time.time()
    with auth.database() as db:
        _tables(db)
        due = db.execute(
            "SELECT id FROM sport_autosign_rules WHERE status='scheduled' "
            "AND ((mode='series' AND opens_at IS NULL AND COALESCE(next_attempt_at, 0) <= ?) "
            "OR (opens_at IS NOT NULL AND ((next_attempt_at IS NULL AND opens_at <= ?) "
            "OR (next_attempt_at IS NOT NULL AND next_attempt_at <= ?) "
            "OR opens_at + ? <= ?))) ORDER BY opens_at IS NULL, opens_at",
            (now, now, now, OPEN_GRACE_SECONDS, now),
        ).fetchall()
    semaphore = asyncio.Semaphore(settings.unisport_autosign_max_concurrent_rules)

    async def run_one(rule_id: str) -> None:
        async with semaphore:
            try:
                await execute_rule(rule_id)
            except Exception:
                # A failure in one rule must not delay other rules due now.
                logger.exception(
                    'UniSport AutoSignIn rule execution failed',
                    extra={'autosign_event': 'rule_execution_error', 'autosign_rule_id': rule_id},
                )

    await asyncio.gather(*(run_one(rule_id) for (rule_id,) in due))

    # Honor each rule's persisted backoff and wake at the grace deadline if a
    # delayed attempt would otherwise land outside it.
    now = time.time()
    with auth.database() as db:
        next_due = db.execute(
            "SELECT MIN(CASE WHEN opens_at IS NULL THEN next_attempt_at WHEN next_attempt_at IS NOT NULL "
            "THEN MIN(next_attempt_at, opens_at + ?) ELSE opens_at END) "
            "FROM sport_autosign_rules WHERE status='scheduled' AND (opens_at IS NOT NULL OR mode='series')",
            (OPEN_GRACE_SECONDS,),
        ).fetchone()[0]
    if next_due is not None:
        return max(0.2, min(POLL_INTERVAL, float(next_due) - now))
    return POLL_INTERVAL


async def autosign_worker() -> None:
    """Background loop waking up when scheduled UniSport offers open."""
    while True:
        wait = POLL_INTERVAL
        try:
            wait = await run_due_rules()
        except asyncio.CancelledError:
            raise
        except Exception:
            wait = POLL_INTERVAL
        with suppress(asyncio.TimeoutError):
            await asyncio.sleep(wait)
