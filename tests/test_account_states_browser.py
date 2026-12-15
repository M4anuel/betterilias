"""ILIAS and UniBE (Passkey) sign-ins are presented as distinct account states."""
import json
import os
from urllib.parse import urlparse

import pytest
from tests.test_localisation_browser import local_site, ROOT

pytestmark = pytest.mark.skipif(os.environ.get('BETTERILIAS_BROWSER_TESTS') != '1', reason='Opt-in browser tests')

CREDENTIAL = 'x' * 43
COURSE = 'Signed-in course'


def tr(language):
    return json.loads((ROOT / 'locales' / f'{language}.json').read_text(encoding='utf8'))


def mock_api(page, state, calls):
    def respond(route):
        request = route.request
        path = urlparse(request.url).path
        calls.append((request.method, path))
        body = {}
        if path.endswith('/auth/status'):
            body = dict(authenticated=state['ilias'], cookies_present=state['ilias'],
                        user_name='Test Student' if state['ilias'] else None, session_id='s' * 32 if state['ilias'] else None)
        elif path.endswith('/auth/unibe/connection'):
            if request.method == 'DELETE':
                state['unibe'] = False
                body = dict(disconnected=True)
            else:
                body = dict(phase='connected', affiliation='student@unibe.ch', affiliations=['student@unibe.ch'],
                            user_name='Test Student', scope='a' * 43) if state['unibe'] else dict(phase='disconnected', affiliation=None)
        elif path.endswith('/auth/unibe/ilias-connection'):
            if not state['renewable']:
                route.fulfill(status=502, content_type='application/json', body=json.dumps(dict(authenticated=False)))
                return
            state['ilias'] = True
            body = dict(authenticated=True, session_id='s' * 32, user_name='Test Student', renewed=True)
        elif path.endswith('/auth/logout'):
            state['ilias'] = False
            body = dict(success=True, ilias_logout_confirmed=True)
        elif path.endswith('/auth/passkeys'):
            body = dict(passkeys=[])
        elif path.endswith('/dashboard/semesters'):
            if not state['ilias']:
                route.fulfill(status=401, content_type='application/json', body=json.dumps(dict(detail='auth')))
                return
            courses = [dict(ref_id='42', title=COURSE, item_type='crs', semester='HS2026', url='https://ilias.unibe.ch/goto.php?target=crs_42')]
            body = dict(active_semester='HS2026', available_semesters=[], courses=courses,
                        grouped_by_category={'Informatik': courses}, fetched_at='2026-11-10T12:00:00Z')
        route.fulfill(content_type='application/json', body=json.dumps(body))
    page.route('**/api/**', respond)


def open_page(p, pw, local_site, language, scheme, width, height, credential, engine='chromium'):
    launcher = getattr(p, engine)
    kwargs = dict(headless=True)
    if engine == 'chromium' and os.environ.get('BETTERILIAS_BROWSER_CHANNEL'):
        kwargs['channel'] = os.environ['BETTERILIAS_BROWSER_CHANNEL']
    browser = launcher.launch(**kwargs)
    context = browser.new_context(viewport=dict(width=width, height=height), color_scheme=scheme,
                                  is_mobile=engine == 'webkit' and width < 640, has_touch=width < 640)
    page = context.new_page()
    script = f"localStorage.setItem('betterilias_language', '{language}');"
    if credential:
        script += f"if (!sessionStorage.getItem('seeded')) {{ sessionStorage.setItem('seeded', '1'); localStorage.setItem('betterilias_unisport_session', '{CREDENTIAL}'); }}"
    page.add_init_script(script)
    return browser, page


@pytest.mark.parametrize('language,scheme,width,height', [
    ('de', 'dark', 320, 740), ('en', 'light', 390, 844), ('de', 'light', 768, 900), ('en', 'dark', 1280, 900),
])
def test_unibe_login_without_ilias_offers_renewal_and_clean_logout(local_site, language, scheme, width, height):
    pw = pytest.importorskip('playwright.sync_api')
    text = tr(language)
    state = dict(ilias=False, unibe=True, renewable=False)
    calls = []
    errors = []
    with pw.sync_playwright() as p:
        browser, page = open_page(p, pw, local_site, language, scheme, width, height, credential=True)
        page.on('pageerror', lambda error: errors.append(str(error)))
        mock_api(page, state, calls)
        page.goto(local_site + '/?semester=HS2026')
        notice = page.locator('[data-connection-notice]')
        # Silent renewal failed: the notice explains the UniBE login is still active.
        pw.expect(notice).to_contain_text(text['account.identity.title'])
        pw.expect(notice).to_contain_text(text['account.identity.hint'])
        pw.expect(notice.get_by_role('button', name=text['connection.connect'])).to_have_count(0)
        pw.expect(page.locator('main [role=alert]')).to_have_count(0)
        header_renew = page.locator('header').get_by_role('button', name=text['account.identity.header'])
        pw.expect(header_renew).to_be_visible()
        renew = notice.get_by_role('button', name=text['account.renew'])
        assert renew.bounding_box()['height'] >= 44
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
        artifacts = ROOT / 'scratch' / 'account-states'
        artifacts.mkdir(parents=True, exist_ok=True)
        page.screenshot(path=str(artifacts / f'identity-{language}-{scheme}-{width}.png'))

        # A failed explicit renewal offers Passkey sign-in as the fallback.
        renew.click()
        pw.expect(notice).to_contain_text(text['account.identity.renew_failed'])

        # A successful renewal loads course content without a page reload.
        state['renewable'] = True
        page.evaluate('window.__sameDocument = true')
        renew.click()
        pw.expect(page.locator('main').get_by_text(COURSE).first).to_be_visible()
        pw.expect(notice).to_have_count(0)
        assert page.evaluate('window.__sameDocument') is True

        # Profile shows both sign-ins; device logout disconnects UniBE without an error.
        page.locator('header').get_by_role('button', name=text['profile.title']).click()
        dialog = page.get_by_role('dialog', name=text['profile.title'])
        status = dialog.locator('[data-account-state]')
        pw.expect(status).to_have_attribute('data-account-state', 'full')
        pw.expect(status).to_contain_text(text['account.unibe_active'])
        page.screenshot(path=str(artifacts / f'profile-full-{language}-{scheme}-{width}.png'))
        dialog.get_by_role('button', name=text['profile.logout_device']).click()
        pw.expect(dialog).to_be_hidden()
        pw.expect(notice).to_contain_text(text['connection.signed_out.title'])
        pw.expect(page.get_by_text(text['companion.logout_failed'])).to_have_count(0)
        # The previous account's courses disappear immediately.
        pw.expect(page.get_by_text(COURSE)).to_have_count(0)
        assert ('DELETE', '/api/auth/unibe/connection') in calls
        assert page.evaluate("localStorage.getItem('betterilias_unisport_session')") is None
        page.screenshot(path=str(artifacts / f'signed-out-{language}-{scheme}-{width}.png'))
        assert errors == []
        browser.close()


@pytest.mark.parametrize('language', ['de', 'en'])
def test_signed_out_state_and_sign_in_reload_content(local_site, language):
    pw = pytest.importorskip('playwright.sync_api')
    text = tr(language)
    state = dict(ilias=False, unibe=False, renewable=False)
    calls = []
    with pw.sync_playwright() as p:
        browser, page = open_page(p, pw, local_site, language, 'light', 390, 844, credential=False)
        mock_api(page, state, calls)
        page.goto(local_site + '/?semester=HS2026')
        notice = page.locator('[data-connection-notice]')
        pw.expect(notice).to_contain_text(text['connection.signed_out.title'])
        pw.expect(notice).to_contain_text(text['connection.signed_out.hint'])
        pw.expect(notice.get_by_role('button', name=text['passkeys.sign_in'])).to_be_visible()
        pw.expect(notice.get_by_role('button', name=text['connection.connect'])).to_be_visible()
        # No generic error card duplicates the sign-in notice.
        pw.expect(page.locator('main [role=alert]')).to_have_count(0)
        pw.expect(page.get_by_text(text['errors.title'])).to_have_count(0)

        # Passkey sign-in completes (emulated) and content appears without reloading.
        state['ilias'] = True
        page.evaluate("window.__sameDocument = true; window.dispatchEvent(new Event('betterilias-passkey-logged-in'))")
        pw.expect(page.locator('main').get_by_text(COURSE).first).to_be_visible()
        pw.expect(notice).to_have_count(0)
        assert page.evaluate('window.__sameDocument') is True
        browser.close()


@pytest.mark.parametrize('engine,width,height', [('webkit', 393, 659), ('webkit', 320, 568), ('chromium', 393, 659)])
def test_profile_dialog_body_fills_phone_viewport(local_site, engine, width, height):
    """iPhone Safari (WebKit) must show the dialog content, not just its header."""
    pw = pytest.importorskip('playwright.sync_api')
    text = tr('de')
    state = dict(ilias=True, unibe=True, renewable=True)
    with pw.sync_playwright() as p:
        browser, page = open_page(p, pw, local_site, 'de', 'light', width, height, credential=True, engine=engine)
        mock_api(page, state, [])
        page.goto(local_site + '/?semester=HS2026')
        profile = page.locator('header').get_by_role('button', name=text['profile.title'])
        pw.expect(profile).to_be_visible()
        # iOS leaves the Passkey/Face ID sheet height behind without a resize event.
        page.evaluate("document.documentElement.style.setProperty('--visible-height', '200px')")
        profile.click()
        dialog = page.get_by_role('dialog', name=text['profile.title'])
        pw.expect(dialog).to_be_visible()
        body = dialog.locator(':scope > div').last
        dialog_box, body_box = dialog.bounding_box(), body.bounding_box()
        assert dialog_box['height'] >= height * 0.75, dialog_box
        assert body_box['height'] >= 250, body_box
        assert dialog_box['y'] >= 0 and dialog_box['y'] + dialog_box['height'] <= height
        logout = dialog.get_by_role('button', name=text['profile.logout_device'])
        logout.scroll_into_view_if_needed()
        pw.expect(logout).to_be_in_viewport()
        artifacts = ROOT / 'scratch' / 'account-states'
        artifacts.mkdir(parents=True, exist_ok=True)
        page.screenshot(path=str(artifacts / f'profile-{engine}-{width}.png'))
        browser.close()
