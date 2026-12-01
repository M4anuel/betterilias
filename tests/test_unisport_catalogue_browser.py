"""Chromium emulation with synthetic public and account-owned UniSport data."""
import json
import os
from pathlib import Path
import time
from datetime import datetime, timedelta, timezone
from urllib.parse import urlsplit

import pytest
from tests.test_state_machine_browser import workflow_site, workflow_browser, workflow_page, language

ROOT=Path(__file__).resolve().parents[1]
pytestmark=pytest.mark.skipif(os.environ.get('BETTERILIAS_BROWSER_TESTS')!='1',reason='Opt-in Chromium emulation')


def offer(identifier=1):
    return dict(id=identifier,title='Volleyball' if identifier==1 else 'Yoga '+str(identifier),sport='Ball sports' if identifier==1 else 'Yoga',
        begin='2026-12-01T18:00:00+01:00',end='2026-12-01T19:30:00+01:00',opens='2026-11-30T18:00:00+01:00',closes='',
        level='All levels',location='University Sports Hall',address='Bern',status='Registration opens tomorrow',free_places='8 places',
        cancelled=False,url='https://www.sport.unibe.ch/offer',infos=[{'title':'Equipment','content':'Shoes and water. <script>window.unisportInjected=true</script>'}])


def mock(page, items=None):
    calls=[];control={'fail':False,'deferred':None,'delay_saved':False,
        'preferences':{'sports':[],'offers':[],'reminders':[],'autoSignIn':[]},'preferences_updated_at':None}
    def handle(route):
        request=route.request;path=urlsplit(request.url).path;calls.append(path)
        if path == '/api/user/unisport-preferences':
            if request.method == 'PUT':
                control['preferences'] = request.post_data_json
                control['preferences_updated_at'] = '2026-12-01T00:00:00Z'
            route.fulfill(content_type='application/json',body=json.dumps({
                **control['preferences'], 'updated_at': control['preferences_updated_at'],
            }));return
        assert request.method=='GET' and 'x-session-id' not in request.headers and 'cookie' not in request.headers
        if control['fail']:
            route.fulfill(status=502,content_type='application/json',body=json.dumps({'detail':'Synthetic refresh unavailable'}));return
        if path.endswith('/catalogue'):data={'items':items if items is not None else [offer(i) for i in range(1,26)],'sports':['Ball sports','Yoga'],'fetched_at':time.time(),'stale':False}
        elif '/offers/' in path:
            detail={**offer(int(path.rsplit('/',1)[-1])), 'sport_url':'https://sport.unibe.ch/yoga',
                'important':'Bring your student ID.', 'important_format':[
                    {'kind':'p','children':[{'kind':'strong','children':['Bring your student ID.']}]}], 'infos':[
                    {'title':'Equipment','content':'Shoes and water. <script>window.unisportInjected=true</script>'},
                    {'title':'Content/program','content':'The price includes: lift pass and mountain guides.', 'format':[
                        {'kind':'p','children':['The price includes:']},
                        {'kind':'ul','children':[{'kind':'li','children':['Lift pass']},
                            {'kind':'li','children':['Certified mountain guides']}]}]},
                ]}
            detail['infos'].append({'title':'What to bring','content':'Shoes and water','format':[
                {'kind':'ul','children':[{'kind':'li','children':[
                    {'kind':'strong','children':['Shoes']},' and ',{'kind':'em','children':['water']},
                ]}]},
                {'kind':'img','children':[],'src':'https://example.test/photo.png'},
            ]})
            data={'offer':detail,'fetched_at':time.time(),'stale':False}
        else:
            assert request.headers['x-unisport-scope']=='a'*64
            if control['delay_saved']:control['deferred']=route;return
            data={'items':[{'id':1,'title':'OLD PERSONAL TITLE'}]}
        route.fulfill(content_type='application/json',body=json.dumps(data))
    page.route('**/api/user/unisport-preferences',handle)
    page.route('**/api/unisport/**',handle)
    return calls,control


def mount(page,scope='a'*64,view='explore'):
    page.evaluate('(view) => { window.catalogueView = view; }', view)
    page.evaluate('''async scope=>{
      const {UnisportCatalogue}=await import('/src/components/UnisportCatalogue.tsx');
      window.catalogueComponent=UnisportCatalogue;
      window.catalogueProps={credential:'x'.repeat(43),scope,affiliation:scope?'student':null,view:window.catalogueView};
      mountAudit(UnisportCatalogue,catalogueProps);
    }''',scope)


def test_server_favourites_override_stale_account_scoped_copy(workflow_page):
    page = workflow_page
    tr = language(page, 'en', 'light')
    _, control = mock(page, [offer(1)])
    control['preferences_updated_at'] = '2026-12-01T00:00:00Z'
    page.evaluate('''() => {
      const scope='a'.repeat(64);
      localStorage.setItem('betterilias_unisport_preferences:'+JSON.stringify([scope,'student']),
        JSON.stringify({sports:[{name:'Ball sports',offerIds:[1]}],offers:[],reminders:[],autoSignIn:[]}));
      window.catalogueView='overview';
    }''')
    mount(page, view='overview')
    section = page.get_by_role('heading', name=tr['unisport.favourite_sports']).locator('..')
    section.get_by_text(tr['unisport.no_favourites'], exact=True).wait_for()
    assert section.get_by_role('button', name='Ball sports', exact=True).count() == 0


def test_legacy_local_favourites_are_migrated_to_server(workflow_page):
    page = workflow_page
    tr = language(page, 'en', 'light')
    _, control = mock(page, [offer(1)])
    page.evaluate('''() => {
      const scope='a'.repeat(64);
      localStorage.setItem('betterilias_unisport_preferences:'+JSON.stringify([scope,'student']),
        JSON.stringify({sports:[{name:'Ball sports',offerIds:[1]}],offers:[1],reminders:[],autoSignIn:[]}));
      window.catalogueView='overview';
    }''')
    with page.expect_response(lambda response: response.url.endswith('/api/user/unisport-preferences')
                              and response.request.method == 'PUT') as migrated:
        mount(page, view='overview')
    assert migrated.value.ok
    assert control['preferences']['sports'][0]['name'] == 'Ball sports'
    assert control['preferences']['offers'] == [1]
    page.get_by_role('heading', name=tr['unisport.favourite_sports']).locator('..').get_by_role(
        'button', name='Ball sports', exact=True).wait_for()


def shot(page,name):
    folder=ROOT/'scratch/unisport-catalogue-checks';folder.mkdir(parents=True,exist_ok=True)
    assert page.evaluate('document.documentElement.scrollWidth<=innerWidth')
    page.screenshot(path=str(folder/(name+'.png')),full_page=True)


@pytest.mark.parametrize('width,height',[(320,740),(390,844),(430,844),(768,850),(1280,900),(844,390)])
@pytest.mark.parametrize('code,scheme',[('en','light'),('de','dark'),('en','dark'),('de','light')])
def test_cached_catalogue_filter_details_focus_and_bookmarks(workflow_page,width,height,code,scheme):
    page=workflow_page;page.set_viewport_size({'width':width,'height':height});tr=language(page,code,scheme)
    calls,control=mock(page);mount(page)
    yoga = page.get_by_role('button', name='Yoga', exact=True)
    ball = page.get_by_role('button', name='Ball sports', exact=True)
    ball.wait_for()
    assert [path for path in calls if path.startswith('/api/unisport/')] == ['/api/unisport/catalogue']
    query = page.get_by_label(tr['unisport.search_sports'], exact=True)
    query.fill('Yoga 2')
    yoga.wait_for()
    assert not ball.is_visible()
    page.set_viewport_size({'width': 1280 if width < 768 else 390, 'height': 844})
    assert query.input_value() == 'Yoga 2'
    page.set_viewport_size({'width': width, 'height': height})
    shot(page, f'filters-{width}-{height}-{code}-{scheme}')
    yoga.click()
    page.get_by_role('heading',name='Yoga',exact=True).wait_for()
    page.get_by_role('button',name='Yoga 2',exact=True).click()
    modal = page.get_by_role('dialog', name='Yoga 2')
    modal.get_by_role('heading', name='Equipment', exact=True).wait_for()
    assert modal.locator('details, article').count() == 0
    modal.get_by_role('heading', name=tr['unisport.offer_important'], exact=True).wait_for()
    assert modal.locator('strong',has_text='Bring your student ID.').is_visible()
    info_link = modal.get_by_role('link', name=tr['unisport.about_sport'], exact=True)
    assert info_link.get_attribute('href') == 'https://sport.unibe.ch/yoga'
    info_link.focus()
    assert modal.get_by_text(tr['unisport.about_sport'], exact=True).is_visible()
    assert modal.locator('footer').get_by_role('link', name=tr['unisport.official_offer'], exact=True).is_visible()
    assert page.evaluate('window.unisportInjected') is None
    assert page.get_by_text('Shoes and water. <script>window.unisportInjected=true</script>',exact=True).is_visible()
    supplied_list = modal.get_by_role('listitem').filter(has_text='Shoes and water')
    assert supplied_list.locator('strong').inner_text() == 'Shoes'
    assert supplied_list.locator('em').inner_text() == 'water'
    assert modal.locator('img').count() == 0

    listing=modal.locator('ul').filter(has_text='Lift pass')
    assert listing.locator('li').all_text_contents()==['Lift pass','Certified mountain guides']
    assert listing.evaluate("element => getComputedStyle(element).listStyleType")=='disc'
    shot(page,f'detail-{width}-{height}-{code}-{scheme}')
    page.mouse.click(1, 1)
    modal.wait_for(state='hidden')
    assert page.get_by_role('button', name='Yoga 2', exact=True).evaluate('(element) => element === document.activeElement')
    page.get_by_role('button',name=tr['unisport.back_to_sports'],exact=True).click()
    assert yoga.evaluate('(element)=>document.activeElement===element')
    assert query.input_value()=='Yoga 2'
    query.fill('')
    with page.expect_response(lambda response: response.url.endswith('/api/user/unisport-preferences')
                              and response.request.method == 'PUT') as saved_preferences:
        page.get_by_role('button',name=tr['unisport.favourite_named'].format(name='Yoga'),exact=True).click()
    assert saved_preferences.value.ok
    assert control['preferences']['sports'][0]['name'] == 'Yoga'
    assert page.get_by_role('listitem').first.get_by_role('button',name='Yoga',exact=True).is_visible()
    yoga.click()
    page.get_by_role('button',name='Yoga 2',exact=True).click()
    page.get_by_text('Equipment',exact=True).wait_for()
    assert calls.count('/api/unisport/offers/2') == 1
    modal.get_by_role('link', name='Yoga', exact=True).click()
    modal.wait_for(state='hidden')
    page.get_by_role('heading', name='Yoga', exact=True).wait_for()


@pytest.mark.parametrize('width,code,scheme', [(320, 'de', 'dark'), (1280, 'en', 'light')])
def test_explore_filters_full_catalogue_and_limits_rendered_offers(workflow_page, width, code, scheme):
    page = workflow_page
    page.set_viewport_size({'width': width, 'height': 900})
    tr = language(page, code, scheme)
    early = {**offer(26), 'title': 'Early practice', 'begin': '2026-12-02T06:00:00+01:00'}
    items = [*(offer(i) for i in range(1, 26)), early]
    calls, _ = mock(page, items)
    page.add_style_tag(content='.unisport-workspace::-webkit-scrollbar { width: 16px; }')
    workspace = page.locator('#audit-root')
    workspace.evaluate("(element) => element.classList.add('unisport-workspace')")
    mount(page)
    results = page.get_by_role('region', name=tr['unisport.explore_results'])
    results.get_by_role('article', name='Volleyball', exact=True).wait_for()
    assert results.get_by_role('article').count() == 24
    overflowing_width = workspace.evaluate('(element) => element.clientWidth')
    assert workspace.evaluate('(element) => element.scrollHeight > element.clientHeight')
    results.get_by_role('button', name=tr['unisport.show_more']).click()
    assert results.get_by_role('article').count() == 25

    search = page.get_by_role('searchbox', name=tr['unisport.search_sports'])
    search.fill('Yoga 25')
    results.get_by_role('article', name='Yoga 25', exact=True).wait_for()
    assert results.get_by_role('article').count() == 1
    if width == 1280:
        assert workspace.evaluate('(element) => element.scrollHeight === element.clientHeight')
        assert workspace.evaluate('(element) => element.clientWidth') == overflowing_width
    search.fill('')
    tuesday = page.get_by_role('button', name=tr['calendar.weekday_full.tu'], exact=True)
    wednesday = page.get_by_role('button', name=tr['calendar.weekday_full.we'], exact=True)
    assert tuesday.evaluate('(button) => button.getBoundingClientRect().right <= button.nextElementSibling.getBoundingClientRect().left')
    tuesday.click()
    wednesday.click()
    assert tuesday.get_attribute('aria-pressed') == wednesday.get_attribute('aria-pressed') == 'true'
    start = page.get_by_role('slider', name=tr['unisport.starts_after'])
    end = page.get_by_role('slider', name=tr['unisport.starts_before'])
    assert start.get_attribute('aria-valuetext') == '07:00'
    assert end.get_attribute('aria-valuetext') == '21:00'
    start.press('ArrowLeft')
    assert start.get_attribute('aria-valuetext') == '06:00'
    end.scroll_into_view_if_needed()
    timeline = end.bounding_box()
    y = timeline['y'] + timeline['height'] / 2
    x = lambda hour: timeline['x'] + 22 + (timeline['width'] - 44) * (hour - 5) / 18
    page.mouse.move(x(21), y)
    page.mouse.down()
    page.mouse.move(x(17), y, steps=5)
    page.mouse.up()
    assert end.get_attribute('aria-valuetext') == '17:00'
    results.get_by_role('article', name='Early practice', exact=True).wait_for()
    assert results.get_by_role('article').count() == 1
    assert [path for path in calls if path.startswith('/api/unisport/')] == ['/api/unisport/catalogue']
    shot(page, f'explore-time-{width}-{code}-{scheme}')


def test_refresh_failure_keeps_cache_and_new_account_rejects_old_response(workflow_page):
    page=workflow_page;tr=language(page,'en','light');calls,control=mock(page);mount(page)
    page.get_by_role('button',name='Ball sports',exact=True).wait_for()
    control['fail']=True;page.get_by_role('button',name=tr['unisport.refresh'],exact=True).click()
    page.get_by_role('alert').filter(has_text='Synthetic refresh unavailable').wait_for()
    assert page.get_by_role('button',name='Ball sports',exact=True).count()==1
    control.update(fail=False,delay_saved=True)
    page.evaluate("mountAudit(catalogueComponent,{...catalogueProps,view:'my_sport'})")
    page.wait_for_timeout(200);assert control['deferred'] is not None
    page.evaluate("mountAudit(catalogueComponent,{...catalogueProps,scope:'b'.repeat(64),affiliation:null,view:'my_sport'})")
    control['deferred'].fulfill(content_type='application/json',body=json.dumps({'items':[{'id':1,'title':'OLD ACCOUNT'}]}))
    page.wait_for_timeout(150)
    assert page.get_by_role('button',name='Ball sports',exact=True).count()==0
    assert page.get_by_text('OLD ACCOUNT',exact=True).count()==0


def test_indexeddb_survives_remount_and_explicit_refresh_bypasses_it(workflow_page):
    page=workflow_page;tr=language(page,'en','light');calls,control=mock(page);mount(page,scope=None)
    page.get_by_role('button',name='Ball sports',exact=True).wait_for()
    page.wait_for_function('''()=>new Promise(resolve=>{
      const request=indexedDB.open('betterilias-unisport-public-v1');request.onsuccess=()=>{
        const read=request.result.transaction('public').objectStore('public').get('catalogue:en');
        read.onsuccess=()=>{resolve(Boolean(read.result));request.result.close()};
      };
    })''')
    # Reload clears module memory while preserving IndexedDB and origin.
    page.reload()
    page.evaluate('''async()=>{
          const refresh=(await import('/@react-refresh')).default;refresh.injectIntoGlobalHook(window);
          window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>type=>type;window.__vite_plugin_react_preamble_installed__=true;
          const R=(await import('/node_modules/.vite/deps/react.js')).default;
          const RD=(await import('/node_modules/.vite/deps/react-dom_client.js')).default;
          window.auditRoot=RD.createRoot(document.getElementById('audit-root'));
          window.mountAudit=(Component,props)=>auditRoot.render(R.createElement(Component,props));
    }''')
    mount(page,scope=None)
    page.get_by_role('button',name='Ball sports',exact=True).wait_for()
    assert [path for path in calls if path.startswith('/api/unisport/')] == ['/api/unisport/catalogue']
    page.get_by_role('button',name=tr['unisport.refresh'],exact=True).click()
    page.wait_for_timeout(150)
    assert [path for path in calls if path.startswith('/api/unisport/')] == ['/api/unisport/catalogue']*2


def test_catalogue_does_not_poll_every_30_seconds_and_polls_only_active_daily_offers(workflow_page):
    page = workflow_page
    tr = language(page, 'en', 'light')
    fixed_now = datetime(2026, 12, 1, 12, 0, tzinfo=timezone.utc)
    page.clock.install(time=fixed_now)
    requests = []
    places = ['5 places']
    now_iso = (fixed_now - timedelta(seconds=60)).isoformat()
    later_iso = (fixed_now + timedelta(hours=1)).isoformat()
    begin_iso = (fixed_now + timedelta(days=1)).isoformat()
    daily_offer = {
        **offer(1),
        'opens': now_iso,
        'closes': later_iso,
        'begin': begin_iso,
        'end': begin_iso,
        'registration_state': 1,
        'free_places': places[0],
        'status': 'Anmeldung am Vortag',
    }
    non_daily_offer = {
        **offer(2),
        'title': 'Beach Course',
        'sport': 'Volleyball',
        'opens': now_iso,
        'closes': later_iso,
        'begin': (fixed_now + timedelta(days=7)).isoformat(),
        'end': (fixed_now + timedelta(days=7)).isoformat(),
        'registration_state': 1,
        'free_places': '9 places',
        'status': 'Offen',
    }

    def handle(route):
        url = urlsplit(route.request.url)
        requests.append((url.path, url.query))
        if url.path.endswith('/catalogue'):
            data = {
                'items': [{**daily_offer, 'free_places': places[0]}, non_daily_offer],
                'sports': ['Ball sports', 'Volleyball'],
                    'fetched_at': fixed_now.timestamp(),
                'stale': False,
            }
        elif url.path.endswith('/offers/1'):
            data = {'offer': {**daily_offer, 'free_places': places[0]}, 'fetched_at': fixed_now.timestamp(), 'stale': False}
        else:
            data = {'items': []}
        route.fulfill(content_type='application/json', body=json.dumps(data))

    page.route('**/api/user/unisport-preferences', lambda route: route.fulfill(
        content_type='application/json',
        body=json.dumps({'sports': [], 'offers': [], 'reminders': [], 'autoSignIn': [], 'updated_at': '2026-12-01T00:00:00Z'}),
    ))
    page.route('**/api/unisport/**', handle)
    mount(page, scope=None)
    page.get_by_text('5 free places', exact=True).wait_for()
    catalogue_calls = [r for r in requests if r[0].endswith('/catalogue')]
    # Advancing 125s polls only the active daily offer (/offers/1?max_age=120), never /catalogue or non-daily /offers/2.
    places[0] = '2 places'
    with page.expect_response(lambda response: '/api/unisport/offers/1?' in response.url):
        page.clock.run_for(125_000)
    page.get_by_text('2 free places', exact=True).wait_for()
    assert len([r for r in requests if r[0].endswith('/catalogue')]) == len(catalogue_calls)
    assert ('/api/unisport/offers/1', 'max_age=120') in requests
    assert all(not r[0].endswith('/offers/2') for r in requests)
    with page.expect_response(lambda response: '/api/unisport/catalogue?refresh=true' in response.url):
        page.get_by_role('button', name=tr['unisport.refresh'], exact=True).click()
    assert ('/api/unisport/catalogue', 'refresh=true') in requests
