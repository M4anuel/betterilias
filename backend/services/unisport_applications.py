"""Short-lived private registration snapshots, never used to authorize writes."""
import asyncio
from contextlib import asynccontextmanager
from datetime import datetime, timezone
import json
import time

from backend.coordination import SharedLock
from backend.services import unisport_auth as auth
from backend.services.unisport_client import UnisportReadError

TTL = 60
HISTORY_LIMIT = 2000


def account_key(account):
    return auth.digest(json.dumps([account.subject, account.affiliation]))


def tables(db):
    db.execute('CREATE TABLE IF NOT EXISTS unisport_applications_cache (key TEXT PRIMARY KEY, owner TEXT, account TEXT, fetched REAL, data TEXT)')
    db.execute('CREATE TABLE IF NOT EXISTS unisport_application_history ('
               'account TEXT, offer INTEGER, begin TEXT, ends REAL NOT NULL, data TEXT NOT NULL, '
               'PRIMARY KEY (account, offer, begin))')


def occurrence_time(value):
    if not isinstance(value, str):
        return None
    try:
        parsed = datetime.fromisoformat(value)
        return parsed.astimezone(timezone.utc) if parsed.tzinfo else None
    except (ValueError, OverflowError):
        return None


def occurrence(row):
    dates = row.get('offerNextDate')
    dates = dates if isinstance(dates, dict) else {}
    return (row.get('begin') or dates.get('begin'), row.get('end') or dates.get('end'))


def record_history(db, key, rows):
    for row in rows:
        offer = row.get('id')
        begin, end = occurrence(row)
        start = occurrence_time(begin)
        if type(offer) is not int or offer <= 0 or not start:
            continue
        stamp = start.isoformat()
        if row.get('status') == 4:
            db.execute('DELETE FROM unisport_application_history WHERE account=? AND offer=? AND begin=?', (key, offer, stamp))
        elif row.get('status') == 8 and isinstance(row.get('title'), str):
            finish = occurrence_time(end)
            archived = dict(id=offer, title=row['title'][:1024], status=8, begin=begin, archived=True)
            if finish and finish >= start:
                archived['end'] = end
            db.execute('INSERT OR REPLACE INTO unisport_application_history VALUES (?,?,?,?,?)',
                       (key, offer, stamp, max(start, finish or start).timestamp(), json.dumps(archived)))
    db.execute('DELETE FROM unisport_application_history WHERE account=? AND rowid IN ('
               'SELECT rowid FROM unisport_application_history WHERE account=? ORDER BY ends DESC, rowid DESC LIMIT -1 OFFSET ?)',
               (key, key, HISTORY_LIMIT))


def with_history(account, items):
    seen = {(row.get('id'), occurrence_time(occurrence(row)[0])) for row in items if type(row.get('id')) is int}
    with auth.database() as db:
        tables(db)
        saved = db.execute('SELECT offer, begin, data FROM unisport_application_history WHERE account=? AND ends<=? '
                           'ORDER BY ends DESC', (account_key(account), time.time())).fetchall()
    return [*items, *(json.loads(data) for offer, begin, data in saved if (offer, occurrence_time(begin)) not in seen)]


def remove_history(account, offer, begin):
    start = occurrence_time(begin)
    if start:
        with auth.database() as db:
            tables(db)
            db.execute('DELETE FROM unisport_application_history WHERE account=? AND offer=? AND begin=?',
                       (account_key(account), offer, start.isoformat()))


def drop(account=None, owner=None):
    with auth.database() as db:
        tables(db)
        if account is not None:
            db.execute('DELETE FROM unisport_applications_cache WHERE account=?', (account_key(account),))
        elif owner is not None:
            db.execute('DELETE FROM unisport_applications_cache WHERE owner=?', (owner,))


@asynccontextmanager
async def mutation(account):
    async with SharedLock('unisport-applications:' + account_key(account), timeout=50).async_():
        drop(account=account)
        try:
            yield
        finally:
            drop(account=account)


async def invalidate(account, *, cancelled=None):
    async with SharedLock('unisport-applications:' + account_key(account), timeout=50).async_():
        drop(account=account)
        if cancelled:
            remove_history(account, *cancelled)


async def snapshot(owner, state, account, locale, loader, validate, *, refresh=False):
    key = auth.digest(json.dumps([owner, state, account_key(account), locale]))
    requested = time.time()
    async with SharedLock('unisport-applications:' + account_key(account), timeout=50).async_():
        validate()
        with auth.database() as db:
            tables(db)
            db.execute('DELETE FROM unisport_applications_cache WHERE fetched < ?', (time.time() - TTL,))
            row = db.execute('SELECT fetched,data FROM unisport_applications_cache WHERE key=?', (key,)).fetchone()
        if row and (not refresh or row[0] >= requested):
            try:
                items = json.loads(row[1])
                if isinstance(items, list):
                    return {'items': items, 'fetched_at': row[0]}
            except ValueError:
                pass
        try:
            async with asyncio.timeout(45):
                items = await loader()
        except TimeoutError:
            raise UnisportReadError('upstream_unavailable') from None
        validate()
        fetched = time.time()
        with auth.database() as db:
            tables(db)
            record_history(db, account_key(account), items)
            db.execute('INSERT OR REPLACE INTO unisport_applications_cache VALUES (?, ?, ?, ?, ?)',
                (key, owner, account_key(account), fetched, json.dumps(items)))
            db.execute('DELETE FROM unisport_applications_cache WHERE key IN (SELECT key FROM unisport_applications_cache ORDER BY fetched DESC LIMIT -1 OFFSET 2000)')
        return {'items': items, 'fetched_at': fetched}
