"""Real search/Reader history: reload restores the overlay, Back returns cleanly.

Serve the repository's actual documents/modules. Only search API data and the
text book are synthetic; no replacement Reader shell or extra search reload.
Both engines are required. Run through the task's namespace runner.
"""
import contextlib
import functools
import http.server
from pathlib import Path
import re
import threading
import time
import unittest
from urllib.parse import parse_qs, quote, urlencode, urlsplit

from playwright.sync_api import expect, sync_playwright
from tests.search.browser.test_paging_recovery import FETCH_SCRIPT


ROOT = Path(__file__).resolve().parents[3]
PREFIX = "/search" if '/search/static/' in (ROOT / "static/reader.html").read_text() else ""
TEXT = "Reader history forward content.\n" * 80
SOURCE = "https://huggingface.co/datasets/VoiceOfML/Test/resolve/main/history.txt"
LEGACY_SOURCE = "https://huggingface.co/datasets/VoiceOfML/Test/resolve/main/legacy-old-book.txt"


@contextlib.contextmanager
def source_server():
    control = {"failures": set(), "failed_requests": [], "failure_seen": threading.Event()}

    class Handler(http.server.SimpleHTTPRequestHandler):
        def translate_path(self, path):
            clean = urlsplit(path).path
            if PREFIX and clean.startswith(PREFIX + "/"):
                clean = clean[len(PREFIX):]
            # Production's SPA fallback serves known repository routes with
            # the search shell; static/API paths keep their own handlers.
            if (clean in ("/", "/index.html") or
                    clean.strip('/').split('/')[0] in ('Teachers', 'VOMEBOOK')):
                clean = "/static/index.html"
            elif clean in ('/sw.js', '/manifest.json') or clean.startswith('/icons/'):
                clean = '/static' + clean
            return super().translate_path(clean)

        def do_GET(self):
            path = urlsplit(self.path).path
            if path in control['failures']:
                control['failed_requests'].append(path)
                control['failure_seen'].set()
                self.send_error(503, 'Controlled cache fallback')
                return
            if path.startswith(PREFIX + '/data/') and path.endswith('.json'):
                body, content_type = b'{}', 'application/json'
            elif path.startswith('/api/reader-content'):
                body, content_type = TEXT.encode(), 'text/plain; charset=utf-8'
            else:
                return super().do_GET()
            self.send_response(200)
            self.send_header('Content-Type', content_type)
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def guess_type(self, path):
            if path.endswith((".mjs", ".js")):
                return "text/javascript"
            return super().guess_type(path)

        def log_message(self, *_args):
            pass

    server = http.server.ThreadingHTTPServer(
        ("127.0.0.1", 0), functools.partial(Handler, directory=str(ROOT)))
    thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}", control
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


class ReaderReloadSearchDocumentCases:
    engine = None

    @classmethod
    def setUpClass(cls):
        stack = contextlib.ExitStack()
        cls.addClassCleanup(stack.close)
        cls.origin, cls.server_control = stack.enter_context(source_server())
        playwright = stack.enter_context(sync_playwright())
        cls.browser = getattr(playwright, cls.engine).launch(
            headless=True, **({"args": ["--no-sandbox"]} if cls.engine == "chromium" else {}))
        stack.callback(cls.browser.close)

    def setUp(self):
        self.server_control['failures'].clear()
        self.server_control['failed_requests'].clear()
        self.server_control['failure_seen'].clear()
        self.addCleanup(self.server_control['failures'].clear)
        self.context = self.browser.new_context(service_workers='block',
                                                viewport={"width": 1280, "height": 800})
        self.addCleanup(self.context.close)
        self.page = self.context.new_page()
        self.install_page(self.page)

    def install_page(self, page):
        page.set_default_timeout(5000)
        page.set_default_navigation_timeout(5000)
        page.add_init_script(FETCH_SCRIPT)
        # Observation only: capture the handoff before app startup consumes it,
        # and record whether the traversal was a real browser popstate.
        page.add_init_script("""(() => {
          if (window !== window.top) return;
          window.__arrivalHandoff = sessionStorage.getItem('reader-navigation-restore');
          addEventListener('popstate', event => {
            sessionStorage.setItem('test-reader-popstate', JSON.stringify({
              trusted: event.isTrusted, url: location.href
            }));
          });
        })();""")
        page.route('**/api/**', lambda route: route.fulfill(
            content_type='application/json',
            body='[]' if route.request.url.endswith(('/repos', '/extensions')) else '{}'))
        page.route('https://vomebook-hitokoto.hf.space/**', lambda route: route.fulfill(body='{}'))
        for pattern in ('**/api/reader-content**', SOURCE, '**/legacy-old-book.txt**'):
            page.route(pattern, lambda route: route.fulfill(
                content_type='text/plain; charset=utf-8', body=TEXT,
                headers={'Access-Control-Allow-Origin': '*'}))
        page.goto(self.search_url('paging'), wait_until='domcontentloaded')
        self.wait_search(page, 'paging')

    def search_url(self, query):
        route = '/search/#/?' if PREFIX else '/?'
        return self.origin + route + urlencode({'q': query, **({'local': '0'} if PREFIX else {})})

    def reader_target(self, title='History book'):
        return PREFIX + '/static/reader.html?' + urlencode({
            'id': 'historybook01', 'ext': 'txt', 'url': SOURCE, 'title': title})

    def wait_search(self, page, query):
        page.locator('#search-input').wait_for(state='visible')
        page.wait_for_function('''query => typeof STATE !== 'undefined' &&
          STATE.query === query && !STATE.isLoading && STATE.results.length >= 100''', arg=query)
        page.wait_for_function("() => !document.querySelector('iframe.reader-overlay') && !document.querySelector('.reader-text')")
        self.assertEqual(page.locator('iframe.reader-overlay').count(), 0)
        self.assertEqual(page.locator('.reader-text').count(), 0)

    def overlay(self, page=None):
        page = page or self.page
        return page.frame_locator('iframe.reader-overlay')

    def open_reader(self, page=None, title='History book', from_sidebar=False):
        page = page or self.page
        target = self.reader_target(title)
        self.assertTrue(page.evaluate('([target, fromSidebar]) => navigateToReader(target, undefined, fromSidebar)',
                                      [target, from_sidebar]))
        self.overlay(page).locator('.reader-text').wait_for(state='visible')
        reader_url = page.url
        self.assertNotIn('/static/reader.html?', urlsplit(reader_url).path)
        self.assertTrue(parse_qs(urlsplit(reader_url).query).get('reader'), 'overlay entry keeps a reader parameter')
        return reader_url

    def open_and_reload(self):
        reader_url = self.open_reader()
        self.page.reload(wait_until='domcontentloaded')
        self.overlay().locator('.reader-text').wait_for(state='visible')
        expect(self.overlay().locator('.reader-text')).to_contain_text('Reader history forward content.')
        self.assertEqual(self.page.locator('iframe.reader-overlay').count(), 1)
        self.assertEqual(self.page.locator('.reader-text').count(), 0)
        self.assertEqual(self.page.url, reader_url)
        return reader_url

    def assert_forward_book(self, reader_url, text='Reader history forward content.'):
        self.page.go_forward(wait_until='domcontentloaded')
        self.page.wait_for_url(reader_url, wait_until='domcontentloaded')
        self.overlay().locator('.reader-text').wait_for(state='visible')
        expect(self.overlay().locator('.reader-text')).to_contain_text(text)

    def test_reload_restores_overlay_and_back_forward_preserves_book(self):
        search_url = self.page.url
        read = self.page.get_by_role('button', name='在线阅读：paging-4.txt', exact=True)
        read.focus()
        read.press('Enter')
        expect(self.overlay().locator('.reader-text')).to_contain_text('Reader history forward content.')
        reader_url = self.page.url
        self.assertNotIn('/static/reader.html?', urlsplit(reader_url).path)
        self.page.reload(wait_until='domcontentloaded')
        self.overlay().locator('.reader-text').wait_for(state='visible')
        expect(self.overlay().locator('.reader-text')).to_contain_text('Reader history forward content.')
        self.assertEqual(self.page.url, reader_url)
        self.assertEqual(self.page.locator('iframe.reader-overlay').count(), 1)
        self.assertEqual(self.page.locator('.reader-text').count(), 0)
        self.page.go_back(wait_until='domcontentloaded')
        self.wait_search(self.page, 'paging')
        self.assertEqual(self.page.url, search_url)
        self.assertEqual(self.page.evaluate('history.state?.voiceReaderOverlay'), None)
        self.page.go_forward(wait_until='domcontentloaded')
        self.page.wait_for_url(reader_url, wait_until='domcontentloaded')
        self.overlay().locator('.reader-text').wait_for(state='visible')
        expect(self.overlay().locator('.reader-text')).to_contain_text('Reader history forward content.')

    def test_toolbar_back_after_reload_restores_focus_and_forward(self):
        search_url = self.page.url
        read = self.page.get_by_role('button', name='在线阅读：paging-4.txt', exact=True)
        read.focus()
        read.press('Enter')
        expect(self.overlay().locator('.reader-text')).to_contain_text('Reader history forward content.')
        reader_url = self.page.url
        self.page.reload(wait_until='domcontentloaded')
        self.overlay().locator('.reader-text').wait_for(state='visible')
        self.page.locator('iframe.reader-overlay').wait_for(state='visible')
        self.overlay().locator('#back').click()
        self.wait_search(self.page, 'paging')
        self.assertEqual(self.page.url, search_url)
        expect(read).to_be_focused()
        self.page.go_forward(wait_until='domcontentloaded')
        self.page.wait_for_url(reader_url, wait_until='domcontentloaded')
        expect(self.overlay().locator('.reader-text')).to_contain_text('Reader history forward content.')
        self.page.locator('iframe.reader-overlay').wait_for(state='visible')
        self.assertEqual(self.page.evaluate('history.state.voiceReaderOverlay'), True)

    def test_back_restores_search_focus_scroll_and_forward_book(self):
        self.page.locator('#search-input').focus()
        before = self.page.evaluate('''async () => {
          history.replaceState({...history.state, foreign: {keep: 'search-entry'}}, '', location.href);
          DOM.searchInput.setSelectionRange(1, 4, 'backward');
          setResultScrollTop(520); renderVisible();
          await new Promise(resolve => requestAnimationFrame(resolve));
          return {url: location.href, top: getResultScrollTop(), length: history.length};
        }''')
        reader_url = self.open_and_reload()
        self.page.go_back(wait_until='domcontentloaded')
        self.wait_search(self.page, 'paging')
        self.assertEqual(self.page.url, before['url'])
        self.page.wait_for_function('''top => document.activeElement === DOM.searchInput &&
          Math.abs(getResultScrollTop() - top) <= 2''', arg=before['top'])
        self.assertEqual(self.page.evaluate('history.state.foreign'), {'keep': 'search-entry'})
        self.assertEqual(self.page.evaluate('''[DOM.searchInput.selectionStart,
          DOM.searchInput.selectionEnd, DOM.searchInput.selectionDirection]'''), [1, 4, 'backward'])
        self.page.go_forward(wait_until='domcontentloaded')
        self.page.wait_for_url(reader_url, wait_until='domcontentloaded')
        expect(self.overlay().locator('.reader-text')).to_contain_text('Reader history forward content.')

    def test_legacy_voice_reader_history_entry_cannot_reopen_old_book(self):
        search_url = self.page.url
        legacy = self.origin + self.reader_target('Legacy old book').replace('history.txt', 'legacy-old-book.txt')
        state = {
            'voiceReaderOverlay': True, 'readerUrl': legacy,
            'searchUrl': search_url, 'searchBaseUrl': search_url,
        }
        self.page.evaluate('''state => {
          window.__readerBookRequests = 0;
          window.fetch = new Proxy(window.fetch, {apply(target, thisArg, args) {
            if (String(args[0]).includes('legacy-old-book')) window.__readerBookRequests++;
            return Reflect.apply(target, thisArg, args);
          }});
          history.pushState(state, '', location.href);
        }''', state)
        self.page.go_back()
        self.page.go_forward()
        self.wait_search(self.page, 'paging')
        self.assertNotIn('reader=', self.page.url)
        self.assertEqual(self.page.evaluate('readerHost.overlay'), None)
        self.assertEqual(self.page.evaluate('window.__readerBookRequests'), 0)

    def test_legacy_standalone_reader_entry_redirects_to_search_not_old_book(self):
        search_url = self.page.url
        legacy = self.origin + self.reader_target('Legacy old book').replace('history.txt', 'legacy-old-book.txt')
        self.page.evaluate('''({state, legacy}) => {
          window.__legacyBookRequests = 0;
          history.pushState(state, '', legacy);
        }''', {'state': {'voiceReaderOverlay': True, 'readerUrl': legacy,
                         'searchUrl': search_url, 'searchBaseUrl': search_url},
               'legacy': legacy})
        self.page.reload(wait_until='domcontentloaded')
        self.page.wait_for_url(search_url, timeout=5000)
        self.wait_search(self.page, 'paging')
        self.assertEqual(self.page.locator('iframe.reader-overlay').count(), 0)
        self.assertEqual(self.page.locator('.reader-text').count(), 0)
        self.assertNotIn('Legacy+old+book', self.page.url)

    def test_standalone_reader_refresh_stays_standalone_and_back_replaces(self):
        search_url = self.page.url
        target = PREFIX + '/static/reader.html?' + urlencode({
            'ext': 'txt', 'url': SOURCE, 'title': 'Standalone book', 'return': search_url})
        self.page.goto(self.origin + target, wait_until='domcontentloaded')
        self.page.locator('.reader-text').wait_for(state='visible')
        self.assertEqual(self.page.locator('iframe.reader-overlay').count(), 0)
        self.page.reload(wait_until='domcontentloaded')
        self.page.locator('.reader-text').wait_for(state='visible')
        expect(self.page.locator('.reader-text')).to_contain_text('Reader history forward content.')
        self.assertEqual(self.page.locator('iframe.reader-overlay').count(), 0)
        self.assertEqual(self.page.locator('#back').count(), 1)
        self.page.locator('#back').click()
        self.page.wait_for_url(search_url, wait_until='domcontentloaded')
        self.wait_search(self.page, 'paging')

    def test_overlay_fragment_scrolls_without_consuming_the_only_back(self):
        search_url = self.page.url
        base = SOURCE.rsplit('/', 1)[0] + '/'
        source = base + 'anchors.md'
        markdown = ('[Direct fragment](#section) · [Same file](anchors.md#section) · '
                    '[Missing fragment](#missing) · [Unsupported relative](../archive.chm?dl=1#ref)\n\n'
                    + 'Filler paragraph.\n\n' * 150 + '<a id="section"></a>\n\n## End\n\n' + 'More.\n\n' * 60)
        for pattern in ('**/api/reader-content**', source):
            self.page.route(pattern, lambda route: route.fulfill(
                content_type='text/markdown', body=markdown, headers={'Access-Control-Allow-Origin': '*'}))
        target = PREFIX + '/static/reader.html?' + urlencode({'id': 'anchorbook001', 'ext': 'md', 'url': source})
        self.assertTrue(self.page.evaluate('target => navigateToReader(target)', target))
        reader_url = self.page.url
        article = self.overlay().locator('.reader-markdown')
        self.assertEqual(article.get_by_role('link', name='Unsupported relative').get_attribute('href'),
                         base.removesuffix('main/') + 'archive.chm?dl=1#ref')
        for label in ('Direct fragment', 'Same file', 'Missing fragment'):
            link = article.get_by_role('link', name=label)
            link.press('Enter')
            self.assertEqual(link.evaluate('() => location.hash'), '')
            if label != 'Missing fragment':
                self.assertGreater(self.overlay().locator('#viewport').evaluate('node => node.scrollTop'), 100)
        self.assertEqual(self.page.url, reader_url)
        self.page.go_back(wait_until='domcontentloaded')
        self.wait_search(self.page, 'paging')
        self.assertEqual(self.page.url, search_url)
        self.page.go_forward(wait_until='domcontentloaded')
        self.page.wait_for_url(reader_url, wait_until='domcontentloaded')
        expect(self.overlay().locator('.reader-markdown')).to_contain_text('Direct fragment')

    def test_missing_return_session_still_back_and_forward_work(self):
        search_url = self.page.url
        reader_url = self.open_and_reload()
        self.page.evaluate("sessionStorage.removeItem('reader-navigation-current')")
        self.page.go_back(wait_until='domcontentloaded')
        self.wait_search(self.page, 'paging')
        self.assertEqual(self.page.url, search_url)
        self.page.go_forward(wait_until='domcontentloaded')
        self.page.wait_for_url(reader_url, wait_until='domcontentloaded')
        expect(self.overlay().locator('.reader-text')).to_contain_text('Reader history forward content.')

    def test_failed_reader_reload_shows_error_inside_overlay_and_back_closes(self):
        search_url = self.page.url
        reader_url = self.open_reader()
        for pattern in ('**/api/reader-content**', SOURCE):
            self.page.route(pattern, lambda route: route.fulfill(
                status=404, content_type='text/plain', body='Book unavailable',
                headers={'Access-Control-Allow-Origin': '*'}))
        self.page.reload(wait_until='domcontentloaded')
        self.overlay().locator('.reader-error').wait_for(state='visible')
        self.assertEqual(self.page.locator('.reader-error').count(), 0)
        self.assertEqual(self.page.locator('.reader-text').count(), 0)
        self.page.go_back(wait_until='domcontentloaded')
        self.wait_search(self.page, 'paging')
        self.assertEqual(self.page.url, search_url)
        self.assertEqual(self.page.locator('.reader-error').count(), 0)
        self.page.go_forward(wait_until='domcontentloaded')
        self.page.wait_for_url(reader_url, wait_until='domcontentloaded')
        self.overlay().locator('.reader-error').wait_for(state='visible')

    def shared_overlay_url(self, reader_id, search_url):
        if PREFIX:
            return (self.origin + '/search/?reader=' + quote(reader_id, safe='') +
                    '#' + urlsplit(search_url).fragment)
        parts = urlsplit(search_url)
        query = parse_qs(parts.query, keep_blank_values=True)
        pairs = [(key, value) for key, values in query.items() for value in values]
        pairs.append(('reader', reader_id))
        return self.origin + parts.path + '?' + urlencode(pairs)

    def test_shared_reader_link_without_owned_history_opens_standalone(self):
        search_url = self.page.url
        self.page.route('**/api/reader-resolve?id=historybook01', lambda route: route.fulfill(
            content_type='application/json',
            body='{"url":"' + SOURCE + '","download":"' + SOURCE + '","extension":"txt",'
                 '"original_extension":"txt","title":"Shared history book"}',
            headers={'Access-Control-Allow-Origin': '*'}))
        shared = self.shared_overlay_url('historybook01', search_url)
        requests = []
        self.page.on('request', lambda request: requests.append(request.url))
        self.page.goto(shared, wait_until='domcontentloaded')
        self.page.wait_for_function("() => location.pathname.endsWith('/static/reader.html')")
        self.page.locator('.reader-text').wait_for(state='visible')
        expect(self.page.locator('.reader-text')).to_contain_text('Reader history forward content.')
        current = urlsplit(self.page.url)
        self.assertEqual(current.path, PREFIX + '/static/reader.html')
        query = parse_qs(current.query)
        self.assertEqual(query.get('id'), ['historybook01'])
        self.assertEqual(query.get('return'), [search_url])
        self.assertNotIn('url', query)
        self.assertNotIn('ext', query)
        self.assertNotIn('title', query)
        self.assertNotIn('nav', query)
        # Firefox's speculative preloader can fetch scripts from the initial search
        # HTML while the head redirect is navigating; assert the search application
        # never initialized or queried its API instead.
        self.assertFalse(any('/api/search' in url for url in requests), requests)
        self.assertTrue(self.page.evaluate("() => typeof STATE === 'undefined' && typeof DOM === 'undefined'"))
        self.assertEqual(self.page.locator('#search-input').count(), 0)
        self.assertEqual(self.page.locator('iframe.reader-overlay').count(), 0)
        self.page.locator('#back').click()
        self.page.wait_for_url(search_url, wait_until='domcontentloaded')
        self.wait_search(self.page, 'paging')

    def test_standalone_reader_warms_return_search_after_ready(self):
        generation = 'a' * 64
        search_url = self.origin + ('/search/#/?q=warm' if PREFIX else '/?q=warm')
        warm_html = (
            '<!doctype html><meta name="search-data-generation" content="' + generation + '">'
            f'<link rel="stylesheet" href="{PREFIX}/static/style.css">'
            f'<script src="{PREFIX}/static/app.js"></script>'
        )
        requests = []
        self.page.on('request', lambda request: requests.append(request.url))
        self.page.route(
            re.compile(re.escape(self.origin) + r'/(?:search/)?(?:\?q=warm)?$'),
            lambda route: route.fulfill(content_type='text/html', body=warm_html))
        self.page.route(
            re.compile(re.escape(self.origin) + re.escape(PREFIX) + r'/static/(?:style\.css|app\.js)$'),
            lambda route: route.fulfill(
                content_type='text/css' if route.request.url.endswith('.css') else 'text/javascript',
                body=''))
        self.page.route(
            '**/api/repos',
            lambda route: route.fulfill(content_type='application/json', body='[{"name":"VoiceOfML/Warm"}]'))
        self.page.route(
            re.compile(re.escape(self.origin) + re.escape(PREFIX) +
                       r'/static/sidebar-static/Warm/root\.json\?v=' + generation + r'$'),
            lambda route: route.fulfill(content_type='application/json', body='{}'))
        target = PREFIX + '/static/reader.html?' + urlencode({
            'ext': 'txt', 'url': SOURCE, 'title': 'Warm return book', 'return': search_url})
        self.page.goto(self.origin + target, wait_until='domcontentloaded')
        self.page.locator('.reader-text').wait_for(state='visible')
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            if any('/static/sidebar-static/Warm/root.json?v=' + generation in url for url in requests):
                break
            self.page.wait_for_timeout(100)
        self.assertTrue(any(url.endswith('/static/style.css') for url in requests), requests)
        self.assertTrue(any(url.endswith('/static/app.js') for url in requests), requests)
        self.assertTrue(any('/static/sidebar-static/Warm/root.json?v=' + generation in url for url in requests), requests)

    def test_stale_overlay_state_still_blocks_shared_reader_link(self):
        search_url = self.page.url
        shared = self.shared_overlay_url('historybook01', search_url)
        self.page.add_init_script("""(() => {
          if (new URL(location.href).searchParams.has('reader'))
            history.replaceState({voiceReaderOverlay:true}, '', location.href);
        })();""")
        self.page.goto(shared, wait_until='domcontentloaded')
        self.page.wait_for_url(search_url, wait_until='domcontentloaded')
        self.wait_search(self.page, 'paging')
        self.assertNotIn('reader=', self.page.url)
        self.assertEqual(self.page.locator('iframe.reader-overlay').count(), 0)
        self.assertEqual(self.page.locator('.reader-text').count(), 0)

    def test_reload_does_not_create_extra_history_entry(self):
        if self.engine != 'chromium':
            self.skipTest('CDP history identity is Chromium-only')
        cdp = self.context.new_cdp_session(self.page)
        self.addCleanup(cdp.detach)

        def entries():
            history = cdp.send('Page.getNavigationHistory')
            return [(entry['id'], entry['url']) for entry in history['entries']]

        search_url = self.page.url
        reader_url = self.open_reader()
        before = entries()
        self.assertEqual(before[-1][1], reader_url)
        self.assertEqual(before[-2][1], search_url)
        self.page.reload(wait_until='domcontentloaded')
        self.overlay().locator('.reader-text').wait_for(state='visible')
        self.assertEqual(entries(), before)

    def test_mobile_drawer_reader_back_returns_to_drawer_then_search(self):
        context = self.browser.new_context(service_workers='block',
                                           viewport={'width': 390, 'height': 800},
                                           is_mobile=True, has_touch=True)
        self.addCleanup(context.close)
        page = context.new_page()
        self.install_page(page)
        page.wait_for_function('STATE.isMobile')
        closed_url = self.search_url('paging') + '&sidebar=0'
        page.goto(closed_url, wait_until='domcontentloaded')
        self.wait_search(page, 'paging')
        page.wait_for_function('!STATE.leftSidebarOpen && !STATE.rightSidebarOpen')
        page.locator('#hamburger-btn').click()
        page.wait_for_function('STATE.leftSidebarOpen && history.state?.voiceSearchDrawer === "left"')
        drawer_url = page.url
        reader_url = self.open_reader(page, from_sidebar=True)
        self.assertNotEqual(reader_url, drawer_url)
        page.go_back(wait_until='domcontentloaded')
        page.wait_for_function('!readerHost.overlay && STATE.leftSidebarOpen')
        self.assertEqual(page.url, drawer_url)
        self.assertEqual(page.evaluate('history.state.voiceSearchDrawer'), 'left')
        page.go_back(wait_until='domcontentloaded')
        page.wait_for_function('!STATE.leftSidebarOpen && !STATE.rightSidebarOpen')
        self.assertEqual(page.url, closed_url)

    def test_desktop_mode_on_phone_reader_back_returns_only_search(self):
        page = self.page
        page.set_viewport_size({'width': 390, 'height': 800})
        page.locator('#mobile-toggle-btn').click()
        page.wait_for_function('!STATE.isMobile')
        search_url = page.url
        reader_url = self.open_reader(page)
        page.go_back(wait_until='domcontentloaded')
        self.wait_search(page, 'paging')
        self.assertEqual(page.url, search_url)
        self.assertEqual(page.locator('iframe.reader-overlay').count(), 0)
        page.go_forward(wait_until='domcontentloaded')
        page.wait_for_url(reader_url, wait_until='domcontentloaded')
        self.overlay().locator('.reader-text').wait_for(state='visible')


class ReaderReloadSearchDocumentChromium(ReaderReloadSearchDocumentCases, unittest.TestCase):
    engine = 'chromium'


class ReaderReloadSearchDocumentFirefox(ReaderReloadSearchDocumentCases, unittest.TestCase):
    engine = 'firefox'
