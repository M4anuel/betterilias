"""Test the four Unisport views together using the browser fixture and synthetic data."""
import json
import os
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import urlsplit

import pytest

from tests.test_state_machine_browser import workflow_site, workflow_browser, workflow_page, language
from tests.test_unisport_catalogue_browser import offer

pytestmark = pytest.mark.skipif(os.environ.get('BETTERILIAS_BROWSER_TESTS') != '1', reason='Opt-in Chromium emulation')
ROOT = Path(__file__).resolve().parents[1]


def test_customization_sync_serializes_and_retries_unisport_preferences(workflow_page):
    page = workflow_page
    requests = []
    held = []

    def save(route):
        requests.append(route.request.post_data_json)
        if len(requests) == 1:
            held.append(route)
        else:
            route.fulfill(content_type='application/json', body=json.dumps({'sync_decision': 'enabled'}))

    page.route('**/api/user/customizations', save)
    page.evaluate('''async () => {
      localStorage.setItem('betterilias_session_id', 'synthetic-browser-session');
      localStorage.setItem('betterilias_sync_decision', 'enabled');
      const { customizationSync } = await import('/src/lib/customizationSync.ts');
      const { emitCustomizationChanged } = await import('/src/lib/syncEvents.ts');
      customizationSync.setAuthenticated(true);
      window.emitFavouriteSync = value => emitCustomizationChanged(
        'betterilias_unisport_preferences_sync', JSON.stringify({
          sports: [], offers: [value], reminders: [], autoSignIn: [],
        })
      );
      emitFavouriteSync(1);
    }''')

    deadline = time.monotonic() + 5
    while not held and time.monotonic() < deadline:
        page.wait_for_timeout(20)
    assert held
    page.evaluate('emitFavouriteSync(2)')
    page.wait_for_timeout(250)
    assert len(requests) == 1, 'a second save must wait for the first request to finish'

    held[0].fulfill(status=503, content_type='application/json', body='{}')
    deadline = time.monotonic() + 5
    while len(requests) < 2 and time.monotonic() < deadline:
        page.wait_for_timeout(25)
    assert len(requests) == 2, 'a transient failure should be retried'
    assert requests[0]['settings']['betterilias_unisport_preferences_sync']
    retry = json.loads(requests[1]['settings']['betterilias_unisport_preferences_sync'])
    assert retry['offers'] == [2], 'the retry must preserve the newer favourite state'


def test_customization_sync_fetches_for_cookie_session_when_auth_probe_is_false(workflow_page):
    page = workflow_page
    requests = []
    expected = json.dumps({'sports': [], 'offers': [17], 'reminders': [], 'autoSignIn': []})

    def read(route):
        requests.append(route.request.method)
        route.fulfill(content_type='application/json', body=json.dumps({
            'sync_decision': 'enabled', 'settings': {
                'betterilias_unisport_preferences_sync': expected,
            },
        }))

    page.route('**/api/user/customizations', read)
    result = page.evaluate('''async () => {
      localStorage.setItem('betterilias_session_id', 'cookie-session');
      const { customizationSync } = await import('/src/lib/customizationSync.ts');
      customizationSync.setAuthenticated(false);
      await customizationSync.syncFromServer(true);
      return localStorage.getItem('betterilias_unisport_preferences_sync');
    }''')
    assert requests == ['GET']
    assert json.loads(result)['offers'] == [17]


def test_customization_sync_coalesces_duplicate_reload_reads(workflow_page):
    page = workflow_page
    requests = []
    held = []

    def read(route):
        requests.append(route.request.method)
        held.append(route)

    page.route('**/api/user/customizations', read)
    page.evaluate('''async () => {
      localStorage.setItem('betterilias_session_id', 'cookie-session');
      const { customizationSync } = await import('/src/lib/customizationSync.ts');
      customizationSync.setAuthenticated(true);
      window.syncReadsDone = Promise.all([
        customizationSync.syncFromServer(), customizationSync.syncFromServer(),
      ]);
    }''')
    deadline = time.monotonic() + 5
    while not held and time.monotonic() < deadline:
        page.wait_for_timeout(20)
    assert requests == ['GET']
    held[0].fulfill(content_type='application/json', body=json.dumps({
        'sync_decision': 'enabled', 'settings': {},
    }))
    page.evaluate('syncReadsDone')
    assert requests == ['GET']


def test_customization_sync_retries_a_busy_server_read(workflow_page):
    page = workflow_page
    requests = []
    expected = json.dumps({'sports': [], 'offers': [29], 'reminders': [], 'autoSignIn': []})

    def read(route):
        requests.append(route.request.method)
        if len(requests) == 1:
            route.fulfill(status=503, content_type='application/json', body='{}')
        else:
            route.fulfill(content_type='application/json', body=json.dumps({
                'sync_decision': 'enabled', 'settings': {
                    'betterilias_unisport_preferences_sync': expected,
                },
            }))

    page.route('**/api/user/customizations', read)
    page.evaluate('''async () => {
      localStorage.setItem('betterilias_session_id', 'cookie-session');
      const { customizationSync } = await import('/src/lib/customizationSync.ts');
      customizationSync.setAuthenticated(false);
      window.syncReadDone = customizationSync.syncFromServer(true);
    }''')
    deadline = time.monotonic() + 5
    while len(requests) < 2 and time.monotonic() < deadline:
        page.wait_for_timeout(25)
    assert requests == ['GET', 'GET']
    page.evaluate('syncReadDone')
    assert json.loads(page.evaluate("localStorage.getItem('betterilias_unisport_preferences_sync')"))['offers'] == [29]


def test_reload_read_does_not_overwrite_favourite_changed_while_get_is_pending(workflow_page):
    page = workflow_page
    held_get = []
    puts = []

    def respond(route):
        if route.request.method == 'GET':
            held_get.append(route)
            return
        puts.append(route.request.post_data_json)
        route.fulfill(content_type='application/json', body=json.dumps({'sync_decision': 'enabled'}))

    page.route('**/api/user/customizations', respond)
    page.evaluate('''async () => {
      localStorage.setItem('betterilias_session_id', 'cookie-session');
      localStorage.setItem('betterilias_sync_decision', 'enabled');
      const { customizationSync } = await import('/src/lib/customizationSync.ts');
      const { emitCustomizationChanged } = await import('/src/lib/syncEvents.ts');
      customizationSync.setAuthenticated(true);
      window.emitFavouriteSync = value => {
        const raw = JSON.stringify({sports:[],offers:[value],reminders:[],autoSignIn:[]});
        localStorage.setItem('betterilias_unisport_preferences_sync', raw);
        emitCustomizationChanged('betterilias_unisport_preferences_sync', raw);
      };
      window.syncRead = customizationSync.syncFromServer();
    }''')
    deadline = time.monotonic() + 5
    while not held_get and time.monotonic() < deadline:
        page.wait_for_timeout(20)
    assert held_get

    page.evaluate('emitFavouriteSync(18)')
    page.wait_for_timeout(250)
    assert not puts, 'a write made during a settings read should wait for that read'

    held_get[0].fulfill(content_type='application/json', body=json.dumps({
        'sync_decision': 'enabled', 'settings': {
            'betterilias_unisport_preferences_sync': json.dumps({
                'sports': [], 'offers': [17], 'reminders': [], 'autoSignIn': [],
            }),
        },
    }))
    page.evaluate('syncRead')
    deadline = time.monotonic() + 5
    while not puts and time.monotonic() < deadline:
        page.wait_for_timeout(20)
    assert puts
    assert json.loads(page.evaluate("localStorage.getItem('betterilias_unisport_preferences_sync')"))['offers'] == [18]
    assert json.loads(puts[0]['settings']['betterilias_unisport_preferences_sync'])['offers'] == [18]


@pytest.mark.parametrize('width,code,scheme,motion', [(320, 'de', 'dark', 'reduce'), (1280, 'en', 'light', 'no-preference')])
def test_signed_out_register_points_to_connection_hint(workflow_page, width, code, scheme, motion):
    page = workflow_page
    page.set_viewport_size({'width': width, 'height': 850})
    page.emulate_media(reduced_motion=motion)
    tr = language(page, code, scheme)
    item = {**offer(), 'registration_state': 1, 'opens': '', 'closes': '',
            'begin': (datetime.now(timezone.utc) + timedelta(days=2)).isoformat()}
    page.evaluate('''async offer => {
        const {SportSession} = await import('/src/components/UnisportSession.tsx');
        mountAudit(SportSession, {offer, actions: {
            now: Date.now(), account: {affiliation: null}, toggleFavourite: () => {},
        }});
    }''', item)
    card = page.get_by_role('article')
    hint = card.get_by_text(tr['unisport.booking_login'], exact=True)
    register = card.get_by_role('button', name=tr['unisport.card_register'], exact=True)
    assert register.is_disabled()
    assert register.get_attribute('aria-describedby') == hint.get_attribute('id')
    initial = hint.evaluate('(element) => getComputedStyle(element).color')
    register.hover()
    assert register.evaluate('(element) => getComputedStyle(element).cursor') == 'not-allowed'
    assert hint.evaluate('(element) => getComputedStyle(element).color') != initial
    expected = 'none' if motion == 'reduce' else 'unisport-login-nudge'
    assert hint.evaluate('(element) => getComputedStyle(element).animationName') == expected
    page.mouse.move(0, 0)
    card.get_by_role('button').first.focus()
    page.keyboard.press('Tab')
    assert register.evaluate('(element) => document.activeElement === element')
    assert hint.evaluate('(element) => getComputedStyle(element).color') != initial


@pytest.mark.parametrize('width,height', [(320, 740), (390, 844), (430, 844), (768, 850), (1280, 900), (844, 390)])
@pytest.mark.parametrize('code,scheme', [('en', 'light'), ('de', 'dark')])
def test_explore_schedule_conflicts_and_opening_reminders(workflow_page, width, height, code, scheme):
    page = workflow_page
    page.set_viewport_size({'width': width, 'height': height})
    tr = language(page, code, scheme)
    screenshots = ROOT / 'scratch' / 'unisport-redesign-checks'
    screenshots.mkdir(parents=True, exist_ok=True)
    now = datetime.now(timezone.utc).replace(hour=12, minute=0, second=0, microsecond=0)
    page.clock.set_fixed_time(now)
    start = (now + timedelta(days=1, hours=4)).replace(minute=30, second=0, microsecond=0)
    end = start + timedelta(minutes=75)
    reg_open = (start - timedelta(days=1, hours=3)).isoformat()
    registered = {**offer(), 'title': 'Volley evening', 'sport': 'Volleyball',
                  'begin': start.isoformat(), 'end': end.isoformat(), 'registration_state': 1, 'opens': ''}
    opening = {**offer(2), 'title': 'Flow training', 'sport': 'Yoga', 'opens': reg_open,
               'closes': (start + timedelta(hours=1)).isoformat(),
               'level': 'N2–N4', 'free_places': '1 place',
               'begin': (start + timedelta(hours=2)).isoformat(), 'end': (end + timedelta(hours=2)).isoformat(),
               'registration_state': 2, 'offer_type': 'training'}
    drop_in = {**offer(3), 'title': 'Drop-in climbing', 'sport': 'Climbing', 'opens': '',
               'begin': (start - timedelta(hours=3)).isoformat(), 'end': (end - timedelta(hours=3)).isoformat(),
               'registration_state': 7, 'offer_type': 'training'}
    full = {**offer(4), 'title': 'Full workshop', 'sport': 'Yoga', 'opens': reg_open,
            'begin': (start + timedelta(days=1)).isoformat(), 'end': (end + timedelta(days=1)).isoformat(),
            'closes': end.isoformat(), 'registration_state': 2, 'offer_type': 'dated', 'free_places': '0'}
    tennis_title = 'Tennis Freies Spiel' if code == 'de' else 'Tennis Individual game'
    tennis = {**offer(5), 'title': tennis_title, 'sport': 'Tennis', 'opens': '', 'offer_type': 'dated',
              'begin': (start - timedelta(hours=6)).isoformat(), 'end': (start - timedelta(hours=5)).isoformat(),
              'registration_state': 6, 'free_places': 'Ausgebucht' if code == 'de' else 'Fully booked'}
    next_tennis = {**tennis, 'id': 6, 'begin': (start + timedelta(days=7)).isoformat(),
                   'end': (end + timedelta(days=7)).isoformat(), 'free_places': '1 freie Platz',
                   'registration_state': 1}
    open_tennis = {**next_tennis, 'id': 7}
    application = {**registered, 'status': 8, 'registration': 'Confirmed by provider'}
    old_application = {'id': 57, 'title': 'Logged badminton', 'status': 8, 'archived': True,
                       'begin': (start - timedelta(days=30)).isoformat(), 'end': (end - timedelta(days=30)).isoformat()}
    tennis_applications = [{**tennis, 'status': 8}, {**tennis, 'id': 6, 'status': 8, 'freePlaces': '0',
                           'begin': (start - timedelta(hours=5)).isoformat(),
                           'end': (start - timedelta(hours=4)).isoformat()}]

    autosign_rules = []

    def mock(route):
        path = urlsplit(route.request.url).path
        if path.endswith('/autosign'):
            if route.request.method == 'POST':
                body = route.request.post_data_json
                rule = {'id': 'r1', 'offer_id': body['offer_id'], 'begin': body['begin'], 'mode': body['mode'],
                        'opens_at': None, 'title': body.get('title', ''), 'status': 'scheduled', 'last_error': ''}
                autosign_rules[:] = [r for r in autosign_rules if r['offer_id'] != rule['offer_id']] + [rule]
                route.fulfill(content_type='application/json', body=json.dumps({'rule': rule}))
                return
            if route.request.method == 'DELETE':
                autosign_rules.clear()
                route.fulfill(content_type='application/json', body=json.dumps({'deleted': 1}))
                return
            route.fulfill(content_type='application/json', body=json.dumps({'items': autosign_rules}))
            return
        assert route.request.method == 'GET'
        if path.endswith('/connection'):
            data = {'phase': 'connected', 'affiliation': 'student', 'scope': 'a' * 64}
        elif path.endswith('/catalogue'):
            data = {'items': [registered, opening, drop_in, full, tennis, next_tennis, open_tennis],
                    'sports': ['Volleyball', 'Yoga', 'Climbing', 'Tennis'],
                    'fetched_at': now.timestamp(), 'stale': False}
        elif path.endswith('/applications'):
            data = {'items': [application, *tennis_applications, old_application], 'fetched_at': now.timestamp()}
        elif path.endswith('/offers/57'):
            route.fulfill(status=404, content_type='application/json', body='{}')
            return
        elif path.endswith('/offers/2'):
            data = {'offer': opening, 'fetched_at': now.timestamp()}
        elif path.endswith('/offers/1'):
            data = {'offer': {**registered, 'registration_state': 7}, 'fetched_at': now.timestamp()}
        elif path.endswith('/bookmarks'):
            data = {'items': []}
        elif path.endswith('/calendar'):
            assert route.request.headers.get('x-session-id') == 's' * 43
            data = {'events': [{'uid': 'lecture-1', 'title': 'Applied statistics', 'kind': 'lecture',
                                'start_iso': (start - timedelta(minutes=15)).isoformat(),
                                'end_iso': (start + timedelta(minutes=45)).isoformat()}]}
        else:
            raise AssertionError(path)
        route.fulfill(content_type='application/json', body=json.dumps(data))

    page.route('**/api/unisport/**', mock)
    page.route('**/api/calendar?**', mock)
    page.evaluate('''async () => {
      localStorage.setItem('betterilias_session_id', 's'.repeat(43));
      const {UnisportView} = await import('/src/components/UnisportView.tsx');
      mountAudit(UnisportView, {});
    }''')
    nav = page.get_by_role('navigation', name=tr['unisport.title'])
    booked_card = page.get_by_role('article', name='Volley evening', exact=True)
    booked_card.get_by_role('button', name=tr['unisport.card_cancel'], exact=True).wait_for()
    assert booked_card.get_by_role('button', name=tr['unisport.add_calendar'], exact=True).count() == 0
    assert not booked_card.get_by_text('Confirmed by provider', exact=True).is_visible()
    booked_card.get_by_role('button', name='Volley evening', exact=True).click()
    booked_details = page.get_by_role('dialog', name='Volley evening')
    booked_details.get_by_role('button', name=tr['unisport.card_cancel'], exact=True).wait_for()
    booked_details.get_by_text(tr['unisport.loading_offer'], exact=True).wait_for(state='hidden')
    assert booked_details.get_by_role('button', name=tr['unisport.card_cancel'], exact=True).is_visible()
    assert not booked_details.get_by_text('Confirmed by provider', exact=True).is_visible()
    page.keyboard.press('Escape')
    booked_details.wait_for(state='hidden')
    opening_card = page.get_by_role('article', name='Flow training', exact=True)
    bell = opening_card.get_by_role('button', name=tr['unisport.save_reminder'], exact=True)
    assert bell.get_attribute('aria-pressed') == 'false'
    bell.press('Space')
    assert bell.get_attribute('aria-pressed') == 'true'
    page.wait_for_function("getComputedStyle(document.querySelector('.unisport-reminder-bell[aria-pressed=true] .unisport-bell-wave')).opacity === '1'")
    bell.click()
    assert bell.get_attribute('aria-pressed') == 'false'
    opening_card.get_by_text(tr['unisport.card_type_daily'], exact=True).wait_for()
    opening_card.get_by_text(tr['unisport.card_one_place'], exact=True).wait_for()
    assert not opening_card.get_by_text(tr['unisport.card_opening_later'], exact=True).is_visible()
    assert opening_card.get_by_text(tr['unisport.registration_closes'].split('{time}')[0], exact=False).count() == 0
    tennis_cards = page.get_by_role('article', name=tennis_title, exact=True)
    assert tennis_cards.count() == 4  # Two booked occurrences and two open slots.
    for card in tennis_cards.all():
        card.get_by_text(tr['unisport.card_type_daily'], exact=True).wait_for()
        if card.get_by_role('button', name=tr['unisport.card_cancel'], exact=True).is_visible():
            assert card.get_by_text(tr['unisport.card_capacity_full'], exact=True).is_visible()
            assert card.get_attribute('data-registration') == 'registered'
        else:
            assert card.get_by_text(tr['unisport.card_one_place'], exact=True).is_visible()
            assert not card.get_by_text(tr['unisport.state_available'], exact=True).is_visible()
            assert card.get_attribute('data-registration') == 'open'
    full_card = page.get_by_role('article', name='Full workshop', exact=True)
    full_card.get_by_text(tr['unisport.card_capacity_full'], exact=True).wait_for()
    assert full_card.get_by_role('button', name=tr['unisport.card_register'], exact=True).is_disabled()
    opens_y = full_card.get_by_text(tr['unisport.registration_opens'].split('{time}')[0], exact=False).bounding_box()['y']
    closes_y = full_card.get_by_text(tr['unisport.registration_closes'].split('{time}')[0], exact=False).bounding_box()['y']
    assert (opens_y == closes_y) if width >= 1024 else (opens_y < closes_y)
    assert opening_card.get_by_text('N2–N4', exact=True).locator('span[style]').count() == 3
    auto = opening_card.get_by_role('button', name=tr['unisport.autosign_in'], exact=True)
    assert not auto.is_visible()
    page.evaluate("""async () => {
        const {cache} = await import('/src/lib/cache.ts');
        window.toggleAutoSignIn = enabled => cache.setUnisportAutoSignInEnabled(enabled);
        toggleAutoSignIn(true);
    }""")
    auto.focus()
    page.keyboard.press('Space')
    assert auto.get_attribute('aria-pressed') == 'true'
    auto.locator('.unisport-autosign-check').wait_for()
    once_label = f"{tr['unisport.autosign_scheduled']} · {tr['unisport.autosign_once']}"
    weekly_label = f"{tr['unisport.autosign_scheduled']} · {tr['unisport.autosign_weekly']}"
    assert auto.get_by_text(once_label, exact=True).is_visible()
    page.evaluate('toggleAutoSignIn(false)')
    assert not auto.is_visible()
    page.evaluate('toggleAutoSignIn(true)')
    assert auto.get_attribute('aria-pressed') == 'true'
    favourite = opening_card.get_by_role('button', name=tr['unisport.favourite_named'].format(name='Flow training'), exact=True)
    favourite.click()
    assert favourite.get_attribute('aria-pressed') == 'true'
    assert auto.get_by_text(weekly_label, exact=True).is_visible()
    auto.click()
    auto.click()
    assert auto.get_by_text(weekly_label, exact=True).is_visible()
    favourite.click()
    assert auto.get_by_text(once_label, exact=True).is_visible()
    favourite.click()
    register = opening_card.get_by_role('button', name=tr['unisport.card_register'], exact=True)
    register.click()
    dialog = page.get_by_role('dialog')
    dialog.get_by_role('heading', name=tr['unisport.card_reminder_title'], exact=True).wait_for()
    assert dialog.get_by_role('button', name=tr['unisport.autosign_in'], exact=True).is_visible()
    page.keyboard.press('Escape')
    dialog.wait_for(state='hidden')
    page.evaluate('toggleAutoSignIn(false)')
    register.click()
    reminder = dialog.locator('.unisport-reminder-bell')
    assert reminder.get_attribute('aria-label') == tr['unisport.card_remind_instead']
    assert not dialog.get_by_role('button', name=tr['unisport.autosign_in'], exact=True).is_visible()
    assert reminder.evaluate("""button => {
        const {left, width} = button.getBoundingClientRect();
        const dialog = button.closest('dialog').getBoundingClientRect();
        return Math.abs(left + width / 2 - dialog.left - dialog.width / 2) < 2;
    }""")
    assert reminder.get_attribute('aria-pressed') == 'false'
    bell_position = reminder.locator('svg').bounding_box()
    reminder.click()
    assert reminder.get_attribute('aria-pressed') == 'true'
    reminder.locator('svg[data-active="true"]').wait_for()
    assert reminder.inner_text() == tr['unisport.card_reminder_set']
    assert reminder.locator('svg').bounding_box() == bell_position
    page.screenshot(path=str(screenshots / f'reminder-dialog-{width}-{height}-{code}-{scheme}.png'), animations='disabled')
    reminder.press('Space')
    assert reminder.get_attribute('aria-pressed') == 'false'
    reminder.click()
    dialog.get_by_role('button', name=tr['Schliessen'], exact=True).click()
    dialog.wait_for(state='hidden')
    assert register.evaluate('(button) => button === document.activeElement')
    assert opening_card.get_by_role('button', name=tr['unisport.save_reminder'], exact=True).get_attribute('aria-pressed') == 'true'
    page.evaluate('toggleAutoSignIn(true)')
    page.screenshot(path=str(screenshots / f'cards-{width}-{height}-{code}-{scheme}.png'))

    # Click non-interactive card content instead of the title.
    capacity = opening_card.get_by_text(tr['unisport.card_one_place'], exact=True)
    capacity.scroll_into_view_if_needed()
    box = capacity.bounding_box()
    page.mouse.click(box['x'] + box['width'] / 2, box['y'] + box['height'] / 2)
    details = page.get_by_role('dialog', name='Flow training')
    details.get_by_role('button', name=tr['unisport.card_register'], exact=True).wait_for()
    assert details.get_by_role('button', name=tr['unisport.autosign_in'], exact=True).get_attribute('aria-pressed') == 'true'
    assert details.get_by_role('button', name=tr['unisport.favourite_named'].format(name='Flow training')).get_attribute('aria-pressed') == 'true'
    page.screenshot(path=str(screenshots / f'offer-dialog-{width}-{height}-{code}-{scheme}.png'))
    page.keyboard.press('Escape')
    details.wait_for(state='hidden')
    sport_link = opening_card.get_by_role('link', name='Yoga', exact=True)
    assert 'sportView=explore&sport=Yoga' in sport_link.get_attribute('href')
    sport_link.click()
    page.get_by_role('heading', name='Yoga', exact=True).wait_for()
    assert nav.get_by_role('button', name=tr['unisport.explore'], exact=True).get_attribute('aria-current') == 'page'
    page.get_by_role('button', name=tr['unisport.back_to_sports'], exact=True).click()
    category = page.get_by_label(tr['unisport.sport_category'], exact=True)
    category.select_option('wellbeing')
    assert not page.get_by_role('button', name='Volleyball', exact=True).is_visible()
    page.get_by_role('button', name=tr['unisport.favourite_named'].format(name='Yoga'), exact=True).click()

    nav.get_by_role('button', name=tr['unisport.schedule'], exact=True).click()
    date = page.get_by_label(tr['unisport.date'], exact=True)
    if not date.input_value() == start.date().isoformat():
        date.fill(start.date().isoformat())
    page.get_by_role('heading', name='Drop-in climbing').wait_for()
    page.get_by_role('button', name=tr['unisport.state_drop_in'], exact=True).click()
    assert not page.get_by_role('heading', name='Volley evening').is_visible()
    page.get_by_role('button', name=tr['unisport.state_drop_in'], exact=True).click()
    page.get_by_role('button', name=tr['unisport.show_timetable'], exact=True).click()
    page.get_by_text(tr['unisport.timetable_conflict'], exact=True).wait_for()
    page.get_by_role('heading', name=tr['unisport.schedule'], exact=True).scroll_into_view_if_needed()
    page.screenshot(path=str(screenshots / f'agenda-{width}-{height}-{code}-{scheme}.png'))
    page.get_by_role('button', name=tr['unisport.week'], exact=True).click()
    week = page.get_by_role('region', name=tr['unisport.week'])
    week.get_by_text('Applied statistics', exact=True).wait_for()
    week.get_by_text('Volley evening', exact=False).first.wait_for()
    assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
    assert page.evaluate('document.documentElement.scrollHeight <= innerHeight')
    page.screenshot(path=str(screenshots / f'week-{width}-{height}-{code}-{scheme}.png'))

    nav.get_by_role('button', name=tr['unisport.my_sport'], exact=True).click()
    page.get_by_role('article', name='Flow training', exact=True).get_by_role('button', name=tr['unisport.autosign_in'], exact=True).wait_for()
    page.get_by_role('listitem').get_by_role('button', name='Yoga', exact=True).wait_for()
    registrations = page.get_by_role('table', name=tr['unisport.applications'])
    history = page.get_by_role('checkbox', name=tr['unisport.show_registration_history'])
    old = registrations.get_by_role('row').filter(has_text='Logged badminton')
    assert not old.is_visible()
    history.check()
    assert old.get_by_role('checkbox').is_checked()
    assert not old.get_by_role('button', name=tr['unisport.participants'], exact=True).is_visible()
    assert not old.get_by_role('button', name=tr['unisport.cancel_registration'], exact=True).is_visible()
    old.get_by_role('button', name='Logged badminton').click()
    archived_dialog = page.get_by_role('dialog', name='Logged badminton')
    archived_dialog.get_by_text(tr['unisport.logged_offer_fallback'], exact=True).wait_for()
    assert archived_dialog.get_by_text(tr['unisport.on_registration_list'], exact=True).is_visible()
    page.keyboard.press('Escape')
    archived_dialog.wait_for(state='hidden')
    page.screenshot(path=str(screenshots / f'my-sport-{width}-{height}-{code}-{scheme}.png'))
    reminders = page.get_by_role('heading', name=tr['unisport.reminders'], exact=True).locator('..')
    assert reminders.get_by_role('checkbox').first.is_checked()
    assert reminders.get_by_role('button', name=tr['unisport.remove'], exact=True).is_visible()
    opening.update(begin=(start + timedelta(days=7, hours=2)).isoformat(), end=(end + timedelta(days=7, hours=2)).isoformat(),
                   location='Next week hall')
    page.get_by_role('button', name=tr['unisport.refresh'], exact=True).click()
    updated = page.get_by_role('article', name='Flow training', exact=True).filter(has_text='Next week hall')
    updated.get_by_role('button', name=tr['unisport.autosign_in'], exact=True).get_by_text(weekly_label, exact=True).wait_for()
