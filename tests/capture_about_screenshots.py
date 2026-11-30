"""Regenerate the public About screenshots with an isolated fictional account."""
import json
import os
from datetime import datetime
from shutil import copyfile
from tempfile import TemporaryDirectory
from pathlib import Path
from urllib.parse import urlsplit

import pytest

from tests.test_localisation_browser import ROOT, local_site
from tests.test_mobile_refinement_browser import mock_api
from tests.test_player_browser import URL, player_api

pytestmark = pytest.mark.skipif(os.environ.get('BETTERILIAS_CAPTURE_ABOUT') != '1',
                                reason='Opt-in About asset generation')

COURSES = [
    ('42', 'Human–Computer Interaction', 'Computer Science'),
    ('43', 'Data Visualisation', 'Computer Science'),
    ('44', 'Digital Media Studio', 'Design'),
    ('45', 'Research Methods', 'Design'),
    ('46', 'Cognitive Psychology', 'Psychology'),
]
ASSIGNMENT = 'Accessibility audit'
RECORDINGS = 'Lecture recordings'
TOPICS = ['Understanding user needs', 'Prototyping interactions', 'Designing for accessibility']
DEMO_TIME = datetime.fromisoformat('2026-11-18T10:00:00+01:00')
CALENDAR_COLORS = ['#2563eb', '#0d9488', '#9333ea', '#ea580c', '#db2777']
LECTURERS = ['Don Norman', 'Edward Tufte', 'Muriel Cooper', 'Donald T. Campbell', 'Ulric Neisser']
SIDEBAR_ORDER = [
    dict(id='studio', type='section', title='Design & Computing'),
    *[dict(id=ref, type='course') for ref in ('42', '43', '44')],
    dict(id='methods', type='section', title='Research & Psychology'),
    *[dict(id=ref, type='course') for ref in ('45', '46')],
]
FITT_CONTENT = r"""
<p>Fitts’s law estimates the time needed to reach a target. Larger, closer targets are easier to select.</p>
<math xmlns="http://www.w3.org/1998/Math/MathML" display="block" aria-label="Fitts’s law">
  <mi>MT</mi><mo>=</mo><mi>a</mi><mo>+</mo><mi>b</mi>
  <msub><mi>log</mi><mn>2</mn></msub><mo>(</mo><mn>1</mn><mo>+</mo>
  <mfrac><mi>D</mi><mi>W</mi></mfrac><mo>)</mo>
</math>
<p><label for="demo-formula">LaTeX source</label></p>
<textarea id="demo-formula" rows="2" cols="49" readonly
  style="max-width:100%;padding:.5rem;border:1px solid currentColor;border-radius:.5rem;font-family:monospace;resize:none">MT = a + b \log_2\left(1 + \frac{D}{W}\right)</textarea>
"""


def demo_calendar():
    courses = [
        dict(course_ref_id=ref, course_title=title, color=color, semester='HS2026',
             status='imported_with_lectures', last_imported_at=DEMO_TIME.isoformat(),
             needs_manual_schedule=False, imported_event_count=1, imported_lecture_count=1,
             imported_deadline_count=0, status_message='')
        for (ref, title, _), color in zip(COURSES, CALENDAR_COLORS)
    ]
    events = []
    sessions = [
        (0, 16, '10:00', '12:00', 'Engehalde · E-201', 'HCI Lecture'),
        (1, 17, '13:00', '15:00', 'Von Roll · B-104', 'Data Visualisation'),
        (2, 18, '09:00', '11:00', 'Von Roll · A-205', 'Digital Media Studio'),
        (3, 19, '14:00', '16:00', 'Hauptgebäude · H-120', 'Research Methods'),
        (4, 20, '11:00', '13:00', 'Hauptgebäude · H-208', 'Cognitive Psychology'),
        (0, 18, '13:00', '14:00', 'Engehalde · E-105', 'HCI Exercise Session'),
    ]
    for index, (course_index, day_number, start, end, location, title) in enumerate(sessions):
        course = courses[course_index]
        day = f'2026-11-{day_number}'
        events.append(dict(uid=f'demo-{index}', course_ref_id=course['course_ref_id'],
                           title=title, course_title=course['course_title'],
                           color=course['color'], source='ilias_ical', kind='lecture',
                           weekday=day_number - 16, all_day=False, date=day, date_str=day,
                           start_time=start, end_time=end, start_time_str=start, end_time_str=end,
                           start_iso=f'{day}T{start}:00+01:00', end_iso=f'{day}T{end}:00+01:00',
                           location=location))
    courses[0].update(imported_event_count=2, imported_lecture_count=2)
    return dict(courses=courses, events=events, rules=[], semester_start_date='2026-09-14',
                semester_end_date='2026-12-18', hidden_course_ids=[])



def demo_api(route):
    path = urlsplit(route.request.url).path
    if path.endswith('/status'):
        data = dict(authenticated=True, cookies_present=True, user_name='Alex Rivera')
    elif path.endswith('/semesters'):
        courses = [dict(ref_id=ref, title=title, subject=subject, description=name, item_type='crs', url='', semester='HS2026')
                   for (ref, title, subject), name in zip(COURSES, LECTURERS)]
        groups = {subject: [course for course in courses if course['subject'] == subject]
                  for _, _, subject in COURSES}
        data = dict(active_semester='HS2026', available_semesters=['HS2026', 'FS2026'],
                    courses=courses, grouped_by_category=groups)
    elif path.endswith('/materials'):
        items = [dict(ref_id=ref, title=title, item_type=kind, url='', properties={})
                 for ref, title, kind in [('51', 'Lecture slides', 'fold'), ('52', 'Workshop resources', 'fold'),
                                          ('60', RECORDINGS, 'mcst'), ('200', 'Design studio assignments', 'exc'),
                                          ('90', 'Course handbook.pdf', 'file')]]
        items[-1]['description'] = 'Weekly topics, assessment criteria, and studio resources.'
        data = dict(container_ref_id='42', title=COURSES[0][1], items=items,
                    blocks=[dict(id='resources', block_type='items', title='Course resources', items=items),
                            dict(id='fitts-law', block_type='text', title='Interaction design: Fitts’s law', html_content=FITT_CONTENT)],
                    sections=[], sessions=[], logs=[], rich_text_blocks=[], breadcrumbs=[], is_enrolled=True)
    elif path == '/api/podcasts/60':
        data = dict(ref_id='60', title=RECORDINGS, total_episodes=3, recorded_count=3, scheduled_count=0,
                    pages_available=[], episodes=[
                        dict(id=f'week-{index}', title=f'Lecture {index} · {topic}', status='available',
                             recorded_at=f'2026-11-{19-index}T10:00:00Z', stream_url=URL.replace('episode-one', f'week-{index}'))
                        for index, topic in enumerate(TOPICS, 1)])
    elif path.endswith('/overview'):
        data = dict(exercise_ref_id='200', title='Design studio assignments', has_ta_access=True, breadcrumbs=[],
                    assignments=[dict(ass_id='20', title=ASSIGNMENT, is_ongoing=True, is_ended=False,
                                      deadline='20.11.2026, 17:00', properties={})])
    elif path.endswith('/assignment/20'):
        data = dict(exercise_ref_id='200', ass_id='20', title=ASSIGNMENT, is_ended=False,
                    start_time='16.11.2026, 09:00', ended_on='20.11.2026, 17:00',
                    instructions='Audit a public website for keyboard navigation, contrast and accessible labels.',
                    exercise_files=[], submitted_files=[])
    elif path.endswith('/submissions'):
        data = dict(exercise=dict(ref_id='200', title='Design studio assignments', total_participants=3,
                                  submitted_count=3, graded_count=2),
                    active_assignment_id='20', available_assignments=[dict(ass_id='20', title=ASSIGNMENT, url='#')],
                    submissions=[dict(member_id=str(index), student_name=name, submission_status='submitted',
                                      grade={2: '5.5', 3: '5.0'}.get(index, ''),
                                      passed_status='passed' if index > 1 else 'not_graded',
                                      feedback={2: 'Clear audit with practical recommendations.',
                                                3: 'Include keyboard focus screenshots next time.'}.get(index, ''),
                                      files=[])
                                 for index, name in enumerate(['Jordan Park', 'Sam Morgan', 'Taylor Ellis'], 1)])
    elif path.endswith('/feedback-files'):
        data = dict(files=[])
    elif path.endswith(('/calendar', '/calendar/discover')):
        data = demo_calendar()
    elif path.endswith(('/video-stream-info', '/video-captions')):
        return player_api(route, single=True, captions=True)
    else:
        return mock_api(route)
    route.fulfill(json=data)


def test_capture_about_screenshots(local_site):
    from playwright.sync_api import sync_playwright

    tr = json.loads((ROOT / 'locales/en.json').read_text(encoding='utf-8')).__getitem__
    with sync_playwright() as playwright, TemporaryDirectory() as staging:
        browser = playwright.chromium.launch(channel=os.environ.get('BETTERILIAS_BROWSER_CHANNEL'))
        for scheme in ('light', 'dark'):
            for mobile in (False, True):
                page = browser.new_page(viewport={'width': 390 if mobile else 1360, 'height': 844 if mobile else 900},
                                        color_scheme=scheme, is_mobile=mobile, has_touch=mobile,
                                        timezone_id='Europe/Zurich', reduced_motion='reduce', service_workers='block')
                page.clock.set_fixed_time(DEMO_TIME)
                page.route('**/*', lambda route: route.continue_() if route.request.url.startswith(local_site + '/') else route.abort())
                page.route('**/api/**', demo_api)
                page.set_default_timeout(7000)
                page.route('**/media/*.mp4', lambda route: route.fulfill(
                    path=ROOT / 'tests/fixtures/about-demo-lecture.mp4', content_type='video/mp4'))
                page.add_init_script(f"""
                    localStorage.setItem('betterilias_language', 'en');
                    localStorage.setItem('betterilias_theme_mode', '{scheme}');
                """)

                def capture(name, ready):
                    ready.wait_for(timeout=7000)
                    print(f'Capturing {name} ({scheme})', flush=True)
                    page.evaluate('document.fonts.ready')
                    assert page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1'), name
                    suffix = f'_{scheme}'
                    page.screenshot(path=str(Path(staging) / f'{name}{suffix}.jpg'),
                                    type='jpeg', quality=88, animations='disabled')

                page.goto(local_site + '/?semester=HS2026')
                capture('mobile_overview' if mobile else 'semesteroverview', page.get_by_text(COURSES[0][1], exact=True).and_(page.locator(':visible')).first)
                page.goto(local_site + '/?course=42')
                course_ready = page.get_by_text('Course handbook.pdf', exact=True).first
                capture('mobile_lecture_mms' if mobile else 'support_for_ilias_structures',
                        course_ready if mobile else page.locator('math'))
                if not mobile:
                    page.evaluate("""order => {
                        localStorage.setItem('ilias_sidebar_order_HS2026', JSON.stringify(order));
                        localStorage.setItem('ilias_hidden_sidebar_nav_HS2026', JSON.stringify(['repository']));
                    }""", SIDEBAR_ORDER)
                    page.reload()
                    page.get_by_text('Design & Computing', exact=True).first.wait_for()
                    page.get_by_role('button', name=tr('Vorlesungen anpassen'), exact=True).click()
                    sidebar_editor = page.locator('.app-overlay')
                    sidebar_editor.get_by_role('button', name=tr('sidebar.show_entry').format(name=tr('Magazin'))).evaluate(
                        "(button) => button.scrollIntoView({block: 'start'})")
                    capture('customizable_sidenav_result', sidebar_editor)
                    page.keyboard.press('Escape')
                    page.locator('.app-overlay').wait_for(state='hidden')
                    page.evaluate("localStorage.setItem('betterilias_accent_color', '#f43f5e')")
                    page.reload()
                    page.get_by_role('button', name=tr('Design & Einstellungen'), exact=True).click()
                    settings = page.get_by_role('dialog', name=tr('Einstellungen & Design'))
                    settings.get_by_text('#f43f5e', exact=False).first.wait_for()
                    assert not settings.get_by_role('switch', name=tr('unisport.autosign_in')).is_visible()
                    capture('customizable_settings', settings)
                    saver_info = settings.get_by_role('button', name=tr('Informationen zu ILIAS Saver'), exact=True)
                    saver_info.click()
                    settings.get_by_role('switch', name=tr('unisport.autosign_in')).wait_for()
                    page.evaluate("localStorage.removeItem('betterilias_accent_color')")
                    page.set_viewport_size({'width': 1920, 'height': 1000})
                    page.goto(local_site + '/?view=calendar')
                    capture('calendar', page.get_by_text('HCI Exercise Session', exact=True).first)
                    page.set_viewport_size({'width': 1500, 'height': 1220})
                    page.goto(local_site + '/?course=42&exercise=200&tab=submissions')
                    capture('assignments_correction', page.locator('.submission-card').filter(has_text='Jordan Park'))
                    page.set_viewport_size({'width': 1360, 'height': 900})
                    page.goto(local_site + '/?course=42&exercise=200&tab=assignments')
                    page.get_by_role('button', name=tr('Details & Abgabe'), exact=False).click()
                    capture('assignments_details', page.get_by_role('dialog', name=ASSIGNMENT))
                    page.goto(local_site + '/?course=42')
                    page.get_by_text(RECORDINGS, exact=True).click()
                    page.locator('[data-recording-id=week-3]').get_by_role('button', name=tr('recordings.play'), exact=True).click()
                    dialog = page.locator('dialog.podcast-player-dialog')
                    dialog.locator('video').first.wait_for(state='attached')
                    page.wait_for_function("document.querySelector('dialog video')?.readyState >= 2")
                    capture('podcast_streaming_videoplayer', dialog)
                page.close()
        browser.close()
        for image in Path(staging).glob('*.jpg'):
            copyfile(image, ROOT / 'frontend/public' / image.name)
