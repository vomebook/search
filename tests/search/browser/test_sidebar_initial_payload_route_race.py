"""Initial payloads must not overwrite pending routes or change normal startup."""
import os
import unittest
from urllib.parse import parse_qs

from tests.search.browser import test_browser_smoke as smoke
from tests.search.browser.test_initial_intent_reader_routes import evaluate_bounded


def load_tests(loader, tests, pattern):
    # Keep the Sidebar class's exact discovery contract while exercising the
    # additional intent/Reader cases through this existing CI entry point.
    from tests.search.browser.test_initial_intent_reader_routes import InitialIntentReaderRouteTests
    tests.addTests(loader.loadTestsFromTestCase(InitialIntentReaderRouteTests))
    return tests


@unittest.skipIf(smoke.sync_playwright is None, "install requirements-test.txt to run browser tests")
class SidebarInitialPayloadRouteRaceTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        browser = os.environ.get("SIDEBAR_PAYLOAD_TEST_BROWSER", "chromium")
        if browser not in ("chromium", "firefox"):
            raise ValueError(f"unknown browser {browser}")
        cls.server = smoke.local_server()
        cls.origin, cls.server_state = cls.server.__enter__()
        cls.playwright = smoke.sync_playwright().start()
        try:
            cls.browser = getattr(cls.playwright, browser).launch(headless=True)
        except smoke.PlaywrightError as error:
            cls.playwright.stop()
            cls.server.__exit__(None, None, None)
            raise unittest.SkipTest(f"{browser} is unavailable: {error}")

    @classmethod
    def tearDownClass(cls):
        smoke.BrowserBehaviorTest.tearDownClass.__func__(cls)

    def setUp(self):
        smoke.BrowserBehaviorTest.setUp(self)

    def tearDown(self):
        smoke.BrowserBehaviorTest.tearDown(self)

    def test_route_regressions_are_discovered(self):
        tests = unittest.defaultTestLoader.getTestCaseNames(type(self))
        self.assertEqual(set(tests), {
            'test_actual_delayed_payload_survives_a_pending_folder_navigation',
            'test_first_global_payload_normalizes_and_persists_the_initial_url',
            'test_late_initial_payload_does_not_replace_pending_folder_navigation',
            'test_navigated_destination_is_persisted_before_hashchange',
            'test_payload_after_a_normal_state_write_still_normalizes_url',
            'test_pending_navigation_preserves_parameters_and_back_forward_history',
            'test_route_regressions_are_discovered',
        })

    def install_routes(self, page):
        smoke.BrowserBehaviorTest.install_routes(self, page)

    def load(self, suffix=""):
        smoke.BrowserBehaviorTest.load(self, suffix)

    def test_first_global_payload_normalizes_and_persists_the_initial_url(self):
        self.page.add_init_script('''(() => {
          const previous = window.fetch;
          window.fetch = function(url, ...options) {
            if (String(url).includes('data/initial/global.json')) {
              return new Promise(resolve => {
                window.__releaseInitialPayload = () => resolve(new Response(JSON.stringify({
                  mode:'global', page:1, page_size:100, total:1,
                  results:[{Repo:'VoiceOfML/VOMEBOOK',File:'first payload',Extension:'txt',Folder:[],Size:12}]
                }), {status:200,headers:{'Content-Type':'application/json'}}));
              });
            }
            return previous.call(this, url, ...options);
          };
        })();''')
        self.load()
        self.page.wait_for_function("typeof window.__releaseInitialPayload === 'function'")
        observed = evaluate_bounded(self.page, '''async () => {
          const before = {hash:location.hash, length:history.length};
          const applied = new Promise(resolve => {
            const original = applyInitialSearchPayload;
            applyInitialSearchPayload = function(data) {
              const result = original(data);
              resolve({result, hash:location.hash, length:history.length,
                active:STATE._initialActive, file:STATE.results[0]?.File});
              applyInitialSearchPayload = original;
              return result;
            };
          });
          window.__releaseInitialPayload();
          return {before, after:await applied};
        }''')
        self.assertEqual(observed["before"]["hash"], "")
        self.assertEqual(observed["after"], {"result": True, "hash": "#/",
                                             "length": observed["before"]["length"],
                                             "active": True, "file": "first payload"})
        # The original URL synchronization also writes the normalized route to
        # the existing search session; wait for that actual IndexedDB write.
        self.page.wait_for_function('''async () => {
          const db = await searchSession.openSearchSessionDB();
          try {
            const record = await new Promise((resolve, reject) => {
              const request = db.transaction('session', 'readonly').objectStore('session').get('last-search');
              request.onsuccess = () => resolve(request.result);
              request.onerror = () => reject(request.error);
            });
            return record?.url === location.href;
          } finally { db.close(); }
        }''')
        self.assertEqual(self.page_errors, [])

    def test_late_initial_payload_does_not_replace_pending_folder_navigation(self):
        self.load()
        self.page.wait_for_function("STATE.dataLoaded && !STATE.isLoading", timeout=30000)
        result = self.page.evaluate('''async () => {
          const before = {hash:location.hash, repo:STATE.browserRepo, path:STATE.browserPath};
          ROUTER.navigate('repo', 'VOMEBOOK', 'docs');
          const pending = {hash:location.hash, repo:STATE.browserRepo, path:STATE.browserPath};
          const applied = applyInitialSearchPayload({mode:'global', page:1, page_size:STATE.pageSize, total:0, results:[]});
          await new Promise(resolve => setTimeout(resolve, 0));
          return {before, pending, applied, after:{hash:location.hash, repo:STATE.browserRepo, path:STATE.browserPath}};
        }''')
        self.assertEqual(result["before"]["path"], "")
        self.assertEqual(result["pending"]["path"], "docs")
        self.assertNotEqual(result["pending"]["hash"], result["before"]["hash"])
        self.assertTrue(result["applied"])
        self.assertEqual(result["after"], result["pending"])
        parameters = parse_qs(result["pending"]["hash"].partition("?")[2])
        self.assertEqual(parameters.get("view"), ["VOMEBOOK"])
        self.assertEqual(parameters.get("view_path"), ["docs"])
        self.assertNotIn("path", parameters)
        self.assertEqual(self.page_errors, [])

    def test_pending_navigation_preserves_parameters_and_back_forward_history(self):
        self.load("#/?local=0&history=0&mirror=0&sidebar=0")
        self.page.wait_for_function("!STATE.isLoading && STATE._loadedPage >= 1")
        transition = self.page.evaluate('''() => {
          const before = {hash: location.hash, length: history.length};
          ROUTER.navigate('repo', 'VOMEBOOK', 'docs/子');
          const pending = {hash: location.hash, length: history.length, path: STATE.browserPath};
          const applied = applyInitialSearchPayload({mode:'global', page:1, page_size:STATE.pageSize, total:0, results:[]});
          const after = {hash: location.hash, length: history.length};
          return {before, pending, applied, after};
        }''')
        self.assertTrue(transition["applied"])
        self.assertEqual(transition["pending"]["path"], "docs/子")
        self.assertEqual(transition["pending"]["length"], transition["before"]["length"])
        self.assertEqual(transition["after"]["hash"], transition["pending"]["hash"])
        self.assertEqual(transition["after"]["length"], transition["pending"]["length"])
        parameters = parse_qs(transition["pending"]["hash"].partition("?")[2])
        for key in ("local", "history", "mirror"):
            self.assertEqual(parameters.get(key), ["0"])
        self.assertNotIn("path", parameters)
        self.assertNotIn("folder_self", parameters)
        self.assertEqual(self.page.evaluate("STATE.browserPath"), "docs/子")
        self.assertEqual(self.page_errors, [])

    def test_navigated_destination_is_persisted_before_hashchange(self):
        self.load("#/?local=0")
        self.page.wait_for_function("!STATE.isLoading && STATE._loadedPage >= 1")
        result = evaluate_bounded(self.page, '''async () => {
          ROUTER.navigate('repo', 'VOMEBOOK', 'docs');
          const destination = location.href;
          const applied = applyInitialSearchPayload({mode:'global', page:1, page_size:STATE.pageSize, total:0, results:[]});
          await new Promise(resolve => setTimeout(resolve, 0));
          return {destination, applied, path:STATE.browserPath, hash:location.hash};
        }''')
        self.assertTrue(result["applied"])
        self.assertEqual(result["path"], "docs")
        parameters = parse_qs(result["hash"].partition("?")[2])
        self.assertEqual(parameters.get("view"), ["VOMEBOOK"])
        self.assertEqual(parameters.get("view_path"), ["docs"])
        self.assertIsNone(parameters.get("path"))
        self.page.wait_for_function('''async expected => {
          const db = await searchSession.openSearchSessionDB();
          try {
            const record = await new Promise((resolve, reject) => {
              const request = db.transaction('session', 'readonly').objectStore('session').get('last-search');
              request.onsuccess = () => resolve(request.result);
              request.onerror = () => reject(request.error);
            });
            return record?.url === expected;
          } finally { db.close(); }
        }''', arg=result["destination"])
        self.assertEqual(self.page_errors, [])

    def test_payload_after_a_normal_state_write_still_normalizes_url(self):
        self.load("#/?local=0")
        self.page.wait_for_function("!STATE.isLoading && STATE._loadedPage >= 1")
        observed = self.page.evaluate('''() => {
          STATE.recordHistory = false;
          syncStateToURL();
          const afterFirstSync = location.hash;
          STATE.useMirrorLinks = false;
          const applied = applyInitialSearchPayload({mode:'global', page:1, page_size:STATE.pageSize, total:0, results:[]});
          return {afterFirstSync, applied, afterPayload:location.hash};
        }''')
        self.assertTrue(observed["applied"])
        first = parse_qs(observed["afterFirstSync"].partition("?")[2])
        last = parse_qs(observed["afterPayload"].partition("?")[2])
        self.assertEqual(first.get("history"), ["0"])
        self.assertNotIn("mirror", first)
        self.assertEqual(last.get("mirror"), ["0"])
        self.assertEqual(last.get("history"), ["0"])
        self.assertEqual(self.page_errors, [])

    def test_actual_delayed_payload_survives_a_pending_folder_navigation(self):
        self.load()
        self.page.wait_for_function("STATE.dataLoaded && !STATE.isLoading", timeout=30000)
        result = evaluate_bounded(self.page, '''async () => {
          const previous = fetchJsonWithTimeout;
          let release;
          const held = new Promise(resolve => { release = resolve; });
          const originalApply = applyInitialSearchPayload;
          const initialUrl = getInitialPayloadUrl();
          initialPayloadCache.delete(initialUrl);
          searchResponseStore.cache.clear();
          fetchJsonWithTimeout = (url, ...args) => url === initialUrl ? held : previous(url, ...args);
          try {
            const pending = tryInitialSearchPayload(STATE.mode, STATE.repo);
            ROUTER.navigate('repo', 'VOMEBOOK', 'docs');
            const wanted = location.hash;
            const applied = new Promise(resolve => {
              applyInitialSearchPayload = function(data) {
                const before = location.hash, result = originalApply(data);
                resolve({before, after:location.hash, result}); return result;
              };
            });
            release({mode:'global', page:1, page_size:STATE.pageSize, total:0, results:[]});
            const state = await applied;
            return {wanted, applied:await pending, state, path:STATE.browserPath};
          } finally {
            fetchJsonWithTimeout = previous;
            applyInitialSearchPayload = originalApply;
          }
        }''')
        self.assertTrue(result["applied"])
        self.assertTrue(result["state"]["result"])
        self.assertEqual(result["state"]["before"], result["wanted"])
        self.assertEqual(result["state"]["after"], result["wanted"])
        self.assertEqual(result["path"], "docs")
        self.assertEqual(self.page.evaluate("STATE.browserPath"), "docs")
        parameters = parse_qs(self.page.evaluate("location.hash").partition("?")[2])
        self.assertEqual(parameters.get("view"), ["VOMEBOOK"])
        self.assertEqual(parameters.get("view_path"), ["docs"])
        self.assertNotIn("path", parameters)
        self.assertEqual(self.page_errors, [])
