import asyncio
import json
import secrets
import time

from fastapi.testclient import TestClient
import pytest

from backend.config import settings
from backend.main import app
from backend.services import unisport_catalogue as public, unisport_auth as auth
from backend.services.unisport_client import UnisportReadError


@pytest.fixture(autouse=True)
def isolated(tmp_path,monkeypatch):
    monkeypatch.setattr(settings,'coordination_dir',str(tmp_path/'coordination'))
    monkeypatch.setattr(settings,'unisport_enabled',True)


def raw(identifier=1):
    return dict(id=identifier,title='Volleyball',sportName='Ball sports',registration='Register',status=1,
        offerNextDate={'begin':'2026-12-01T18:00:00+01:00','end':'2026-12-01T19:00:00+01:00'},
        location={'title':'Gym','subtitle':'Bern'},moreInfo={'url':'https://www.sport.unibe.ch/offer'},
        generalInfos=[{'title':'Equipment','content':'<p>Shoes</p><script>private()</script><img src=x onerror=alert(1)><p>Water</p>'}])


def test_projection_is_plain_safe_and_drops_personal_flags():
    value=raw();value.update(isBookmarked=True,access_token='must-not-escape')
    result=public.present_offer(value,detail=True)
    assert result['infos']==[{'title':'Equipment','content':'Shoes\nWater'}]
    assert '<' not in result['infos'][0]['content'] and 'private' not in result['infos'][0]['content']
    assert 'isBookmarked' not in result and 'access_token' not in result
    assert public.public_url('https://www.sport.unibe.ch/offer')
    for url in ('javascript:alert(1)','https://unibe.ch.evil.test/','http://unibe.ch/','https://user:secret@unibe.ch/',
            'https://evil.test\\foo.unibe.ch/','https://uni\nbe.ch/'):
        assert public.public_url(url) is None
    with pytest.raises(UnisportReadError):public.present_offer({'id':True,'title':'bad'})


def test_public_offer_format_keeps_lists_and_emphasis_without_markup_or_attributes():
    value = raw()
    value['generalInfos'] = [{'title': 'Equipment', 'content':
        '<ol start="7"><li>Bring <b onclick="ignored()">shoes</b> and <i>water</i>.</li></ol>'
        '<script>hidden()</script><iframe src="https://example.test">hidden</iframe>'
        '<p>Read <a href="javascript:ignored()">the rules</a><!-- hidden -->.</p>'}]
    value['importantInfo'] = '<strong>Student ID</strong><br>Required'
    public_offer = public.present_offer(value, detail=True, formatted=True)
    info = public_offer['infos'][0]
    assert info['format'] == [
        {'kind': 'ol', 'children': [{'kind': 'li', 'children': [
            'Bring ', {'kind': 'strong', 'children': ['shoes']}, ' and ',
            {'kind': 'em', 'children': ['water']}, '.',
        ]}]},
        {'kind': 'p', 'children': ['Read ', 'the rules', '.']},
    ]
    assert public_offer['important_format'] == [
        {'kind': 'strong', 'children': ['Student ID']}, {'kind': 'br', 'children': []}, 'Required',
    ]
    assert public.present_offer(value, detail=True)['infos'] == [{'title': 'Equipment', 'content': info['content']}]

def test_detail_projection_preserves_provider_bulleted_lists_without_markup_or_attributes():
    value=raw()
    value['generalInfos']=[{'title':'Content/program','content':
        '<p>The price includes:</p><ul class="provider-list"><li><strong>Lift pass</strong></li>'
        '<li>Certified mountain guides<br><img src=x onerror=alert(1)></li></ul>'}]
    value['importantInfo']='<p><strong>Bring avalanche equipment.</strong></p>'
    result=public.present_offer(value,detail=True,formatted=True)['infos'][0]
    assert result['content']=='The price includes:\nLift pass\nCertified mountain guides'
    assert result['format']==[
        {'kind':'p','children':['The price includes:']},
        {'kind':'ul','children':[
            {'kind':'li','children':[{'kind':'strong','children':['Lift pass']}]},
            {'kind':'li','children':['Certified mountain guides',{'kind':'br','children':[]}]},
        ]},
    ]
    assert 'class' not in str(result['format']) and 'onerror' not in str(result['format'])
    detail=public.present_offer(value,detail=True,formatted=True)
    assert detail['important']=='Bring avalanche equipment.'
    assert detail['important_format']==[{'kind':'p','children':[{'kind':'strong','children':['Bring avalanche equipment.']}]}]


@pytest.fixture
def upstream(monkeypatch):
    calls=[]
    class Client:
        def __init__(self,*args,**kwargs): assert not args and not kwargs
        async def __aenter__(self): return self
        async def __aexit__(self,*args): pass
        async def catalogue(self,locale):
            calls.append(('catalogue',locale));await asyncio.sleep(.02)
            return [raw(),raw(2),{**raw(3),'sportName':'Yoga'}]
        async def offer(self,identifier,locale,*,public):
            assert public is True;calls.append(('offer',identifier,locale));return raw(identifier)
    monkeypatch.setattr(public,'UnisportClient',Client)
    return calls


@pytest.mark.asyncio
async def test_complete_snapshot_and_sport_types_persist_coalesce_and_refresh(upstream):
    results=await asyncio.gather(*(public.catalogue('en') for _ in range(3)))
    assert results[0]==results[1]==results[2]
    assert results[0]['sports']==['Ball sports','Yoga'] and len(results[0]['items'])==3
    assert upstream==[('catalogue','en')]
    assert (await public.catalogue('en'))['fetched_at']==results[0]['fetched_at']
    await public.catalogue('de')
    await public.catalogue('en',refresh=True)
    assert upstream==[('catalogue','en'),('catalogue','de'),('catalogue','en')]
    with public.database() as db: assert db.execute('SELECT count(*) FROM cache').fetchone()[0]==2


@pytest.mark.asyncio
async def test_failed_refresh_retains_last_complete_snapshot(upstream,monkeypatch):
    previous=await public.catalogue('en')
    class Broken:
        async def __aenter__(self):return self
        async def __aexit__(self,*args):pass
        async def catalogue(self,locale):raise UnisportReadError('incomplete_catalogue')
    monkeypatch.setattr(public,'UnisportClient',Broken)
    stale=await public.catalogue('en',refresh=True)
    assert stale['stale'] and stale['items']==previous['items'] and stale['fetched_at']==previous['fetched_at']
    assert public.read('catalogue:en')=={k:v for k,v in previous.items() if k!='stale'}
    with pytest.raises(UnisportReadError):await public.catalogue('de')
    assert public.read('catalogue:de') is None


@pytest.mark.asyncio
async def test_detail_cache_is_bounded_language_scoped_and_reused(upstream,monkeypatch):
    monkeypatch.setattr(public,'MAX_DETAILS',2)
    first=await public.offer(1,'en');assert first['offer']['infos'][0]['content']=='Shoes\nWater'
    assert await public.offer(1,'en')==first
    await public.offer(2,'en');await public.offer(3,'de')
    assert public.read('offer:en:1') is None
    assert public.read('offer:en:2') and public.read('offer:de:3')
    assert len(upstream)==3


def test_public_api_without_login_and_private_account_guards(upstream,monkeypatch):
    client=TestClient(app);credential=secrets.token_urlsafe(32);headers={'X-Unisport-Session':credential,'Accept-Language':'en'}
    response=client.get('/api/unisport/catalogue',headers=headers)
    assert response.status_code==200 and response.headers['cache-control']=='no-store'
    assert len(response.json()['items'])==3
    detail = client.get('/api/unisport/offers/1', headers=headers)
    assert detail.status_code == 200
    assert detail.json()['offer']['infos'][0]['format'] == [
        {'kind': 'p', 'children': ['Shoes']}, {'kind': 'p', 'children': ['Water']},
    ]
    assert client.get('/api/unisport/offers/0',headers=headers).status_code==422
    assert client.get('/api/unisport/bookmarks',headers=headers).status_code==401
    owner=auth.digest(credential);state='state';data=dict(phase='connected',token='synthetic-token',subject='account-one',affiliation='student')
    with auth.database() as db:db.execute('INSERT INTO connections VALUES (?,?,?,?)',(owner,state,time.time()+900,json.dumps(data)))
    scope=client.get('/api/unisport/connection',headers=headers).json()['scope']
    assert len(scope)==64 and scope!=data['subject']
    from backend.api.routes import unisport as routes
    class PersonalClient:
        def __init__(self,account): assert account.subject=='account-one'
        async def __aenter__(self):return self
        async def __aexit__(self,*args):pass
        async def bookmarks(self,locale):return [{**raw(),'offerNextDate':{'begin':'OLD OCCURRENCE'}},raw()]
        async def applications(self,locale):
            auth.disconnect(owner);return [{'id':1,'title':'must-not-escape-after-disconnect'}]
    monkeypatch.setattr(routes,'UnisportClient',PersonalClient)
    response=client.get('/api/unisport/bookmarks',headers={**headers,'X-Unisport-Scope':scope})
    assert response.json()=={'items':[{'id':1,'title':'Volleyball'}]}
    response=client.get('/api/unisport/bookmarks',headers={**headers,'X-Unisport-Scope':'b'*64})
    assert response.status_code==409 and response.headers['X-Unisport-Connection-Changed']=='1'
    response=client.get('/api/unisport/applications',headers={**headers,'X-Unisport-Scope':scope})
    assert response.status_code==409 and 'must-not-escape' not in response.text


@pytest.mark.asyncio
async def test_catalogue_max_age_enforces_five_second_minimum(upstream, monkeypatch):
    client = TestClient(app)
    headers = {'X-Unisport-Session': secrets.token_urlsafe(32), 'Accept-Language': 'en'}
    assert client.get('/api/unisport/catalogue?max_age=4', headers=headers).status_code == 422
    first = await public.catalogue('en', max_age=5)
    assert upstream == [('catalogue', 'en')]
    second = await public.catalogue('en', max_age=5)
    assert second['fetched_at'] == first['fetched_at'] and upstream == [('catalogue', 'en')]
    with public.database() as db:
        db.execute('UPDATE cache SET fetched=? WHERE key=?', (first['fetched_at'] - 6, 'catalogue:en'))
    third = client.get('/api/unisport/catalogue?max_age=5', headers=headers)
    assert third.status_code == 200
    assert third.json()['fetched_at'] > first['fetched_at']
    assert upstream == [('catalogue', 'en'), ('catalogue', 'en')]


@pytest.mark.asyncio
async def test_simultaneous_manual_reloads_coalesce_and_survive_caller_cancellation(upstream):
    await public.catalogue('en')
    assert len(upstream) == 1
    first = asyncio.create_task(public.catalogue('en', refresh=True))
    await asyncio.sleep(0)
    second = asyncio.create_task(public.catalogue('en', refresh=True))
    third = asyncio.create_task(public.catalogue('en', refresh=True))
    await asyncio.sleep(0.005)
    first.cancel()
    with pytest.raises(asyncio.CancelledError):
        await first
    res2, res3 = await asyncio.gather(second, third)
    assert res2 == res3
    assert len(upstream) == 2


@pytest.mark.asyncio
async def test_simultaneous_failed_reloads_do_not_rehit_upstream(upstream, monkeypatch):
    previous = await public.catalogue('en')
    calls = []

    class Broken:
        async def __aenter__(self): return self
        async def __aexit__(self, *args): pass
        async def catalogue(self, locale):
            calls.append(locale)
            await asyncio.sleep(0.02)
            raise UnisportReadError('incomplete_catalogue')

    monkeypatch.setattr(public, 'UnisportClient', Broken)
    results = await asyncio.gather(*(public.catalogue('en', refresh=True) for _ in range(4)))
    assert calls == ['en']
    assert all(r['stale'] and r['fetched_at'] == previous['fetched_at'] for r in results)


@pytest.mark.asyncio
async def test_offer_max_age_enforces_minimum_and_refreshes_expired_cache(upstream):
    client = TestClient(app)
    headers = {'X-Unisport-Session': secrets.token_urlsafe(32), 'Accept-Language': 'en'}
    assert client.get('/api/unisport/offers/1?max_age=4', headers=headers).status_code == 422
    first = client.get('/api/unisport/offers/1?max_age=30', headers=headers)
    assert first.status_code == 200
    assert upstream == [('offer', 1, 'en')]
    second = client.get('/api/unisport/offers/1?max_age=30', headers=headers)
    assert second.json()['fetched_at'] == first.json()['fetched_at']
    assert upstream == [('offer', 1, 'en')]
    with public.database() as db:
        db.execute('UPDATE cache SET fetched=? WHERE key=?', (first.json()['fetched_at'] - 31, 'offer:en:1'))
    third = client.get('/api/unisport/offers/1?max_age=30', headers=headers)
    assert third.status_code == 200 and third.json()['fetched_at'] > first.json()['fetched_at']
    assert upstream == [('offer', 1, 'en'), ('offer', 1, 'en')]
