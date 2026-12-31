import json
import time
import unittest
from urllib.parse import parse_qs, urlsplit

from tests.support.browser_support import local_server

try:
    from playwright.sync_api import Error as PlaywrightError
    from playwright.sync_api import sync_playwright
except ImportError:
    PlaywrightError = Exception
    sync_playwright = None


@unittest.skipIf(sync_playwright is None, "install requirements-test.txt to run browser tests")
class BrowserBehaviorTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = local_server()
        cls.origin, cls.server_state = cls.server.__enter__()
        cls.playwright = sync_playwright().start()
        try:
            cls.browser = cls.playwright.chromium.launch(headless=True)
        except PlaywrightError as error:
            cls.playwright.stop()
            cls.server.__exit__(None, None, None)
            raise unittest.SkipTest(f"Chromium is unavailable: {error}")

    @classmethod
    def tearDownClass(cls):
        cls.browser.close()
        cls.playwright.stop()
        cls.server.__exit__(None, None, None)

    def setUp(self):
        self.context = self.browser.new_context(viewport={"width": 1280, "height": 800})
        self.page = self.context.new_page()
        self.page_errors = []
        self.api_requests = []
        self.page.on("pageerror", lambda error: self.page_errors.append(str(error)))

        self.install_routes(self.page)

    def install_routes(self, page):

        def api(route):
            url = route.request.url
            self.api_requests.append((route.request.method, url, route.request.post_data))
            path = url.split("?", 1)[0]
            if path.endswith("/api/repos"):
                body = [{"name": "VoiceOfML/VOMEBOOK", "count": 1}]
            elif path.endswith("/api/extensions"):
                body = [{"name": "txt", "count": 1}]
            elif "/api/search" in path:
                body = {
                    "page": 1,
                    "page_size": 100,
                    "total": 1,
                    "results": [{
                        "Repo": "VoiceOfML/VOMEBOOK",
                        "File": "API deterministic result",
                        "Extension": "txt",
                        "Folder": [],
                        "Size": 12,
                        "HasTxt": True,
                    }],
                }
            elif path.endswith("/api/random-txt/status"):
                body = {"available": False}
            else:
                body = {}
            route.fulfill(status=200, content_type="application/json", body=json.dumps(body))

        page.route("https://voiceofml-search.hf.space/**", api)
        page.route(
            "https://vomebook-hitokoto.hf.space/**",
            lambda route: route.fulfill(status=200, content_type="application/json", body='{"hitokoto":"test"}'),
        )

    def tearDown(self):
        self.context.close()

    def load(self, suffix=""):
        response = self.page.goto(self.origin + "/search/" + suffix, wait_until="domcontentloaded")
        self.assertEqual(response.status, 200)
        self.page.locator("#search-input").wait_for(state="visible")

    def open_viewer(self, repo="VOMEBOOK", path=""):
        self.page.wait_for_function("STATE.dataLoaded === true", timeout=30000)
        self.page.evaluate("([repo, path]) => ROUTER.navigate('repo', repo, path)", [repo, path])
        self.page.wait_for_function("([repo, path]) => STATE.browserRepo === repo && STATE.browserPath === path", arg=[repo, path])

    def wait_for_local_results(self):
        self.page.locator("#results-list .result-item").first.wait_for(timeout=30000)

    def test_early_random_click_queues_until_app_initializes(self):
        held = []
        self.page.route(self.origin + "/search/static/app.js", lambda route: held.append(route))
        self.page.goto(self.origin + "/search/", wait_until="commit")
        self.page.locator("#random-txt-btn").wait_for(state="visible", timeout=15000)
        self.page.locator("#random-txt-btn").click()
        self.page.locator("#toast").filter(has_text="页面正在加载，已记录随机请求...").wait_for(timeout=5000)
        self.assertEqual(self.page.locator(".reader-overlay").count(), 0)
        held.pop(0).continue_()
        self.page.locator(".reader-overlay").first.wait_for(state="attached", timeout=30000)
        self.assertEqual(self.page_errors, [])

    def test_desktop_loads_real_assets_and_local_initial_data(self):
        self.load()
        self.wait_for_local_results()
        self.assertEqual(self.page.title(), "马列之声")
        self.assertGreater(self.page.locator("#results-list .result-item").count(), 0)
        self.assertEqual(self.page.locator("link[href='static/style.css']").count(), 1)
        self.assertFalse(self.page.locator("body").evaluate("el => el.classList.contains('mobile')"))
        self.assertEqual(self.page_errors, [])

    def test_odt_and_rtf_default_bucket_assets_render_reader_actions(self):
        self.load()
        self.wait_for_local_results()
        records = [
            ("odt", "SovMaterials", "1929.05.06在共产国际执委会主席团美国委员会的讲话-5609",
             ["重要中文文献", "斯大林著作各种", "斯大林论美国党的右倾", "斯大林论美国党的右倾"],
             "55" + "d09db1d0731cb7b36340d2611139acf1acb9c0f87df9887e297b4db09f45ba"),
            ("rtf", "VOMEBOOK", "发过的传单原稿",
             ["马列之声ebook小组第三批成果集成赞助部分", "jiang2-贡献", "关于转基因公害的网页等资料"],
             "3f" + "e397d913b7cba487c05debfb8be7001249d813747aeb70cc1f494be22c448b"),
        ]
        for extension, repo, name, folder, digest in records:
            with self.subTest(extension=extension):
                rendered = self.page.evaluate("""input => {
                  const [extension, repoShort, name, folder, digest] = input;
                  const repo = `VoiceOfML/${repoShort}`;
                  const record = {Repo: repo, File: name, Extension: extension, Folder: folder, Size: 100};
                  const relative = buildRecordRelativePath(record);
                  const profile = extension === 'odt' ? 'calibre-odt-html-v1' : 'calibre-rtf-html-v1';
                  const key = `${repo}\\0${relative}`;
                  readerAssetController.state.assets = {[key]: {s: 2, m: 'h', p: `objects/${digest.slice(0, 2)}/${digest}/${profile}/document.html`}};
                  const enriched = applyReaderAsset(record, repo, relative, buildRecordLink(record));
                  return {readerLink: enriched.ReaderLink, readerExtension: enriched.ReaderExtension,
                    readable: isReadableRecord(enriched), html: getResultRows().buildHTML(record, 0)};
                }""", [extension, repo, name, folder, digest])
                self.assertTrue(rendered["readable"], extension)
                self.assertEqual(rendered["readerExtension"], "html", extension)
                link = urlsplit(rendered["readerLink"])
                self.assertEqual((link.scheme, link.netloc, link.path),
                                 ("https", "voiceofml-search.hf.space", "/api/reader-bucket-resource"))
                profile = f"calibre-{extension}-html-v1"
                self.assertEqual(parse_qs(link.query),
                                 {"path": [f"objects/{digest[:2]}/{digest}/{profile}/document.html"]})
                self.assertIn('data-action="read"', rendered["html"], extension)
                self.assertIn("在线阅读", rendered["html"], extension)

    def test_aac_filter_count_and_converted_audio_action_preserve_original(self):
        self.load()
        self.page.wait_for_function("STATE.dataLoaded === true", timeout=30000)
        self.page.locator('#settings-btn').click()
        self.page.evaluate("document.querySelector('#filter-ext-section').open = true")
        aac = self.page.locator('#filter-ext-list input[value="aac"]')
        aac.wait_for(state='attached')
        self.assertEqual(int(aac.locator('..').locator('.checkbox-count').inner_text().replace(',', '')),
                         self.page.evaluate('extensionCounts.aac'))
        self.assertEqual(self.page.locator('#filter-ext-list .ext-other-children input[value="aac"]').count(), 0)
        aac.check()
        self.page.wait_for_function("STATE.filterExtensions.includes('aac') && !filterSearchTimer && !STATE.isLoading")
        self.assertEqual(self.page.evaluate("STATE.filterExtensions"), ['aac'])
        result = self.page.evaluate('''() => {
          const repo='VoiceOfML/MLMRL-Hub';
          const record={Repo:repo,File:'sample',Extension:'aac',Folder:['music'],Size:100};
          const path=buildRecordRelativePath(record),source=buildRecordLink(record),hash='a'.repeat(64);
          readerAssetController.state.assets = {[repo+'\\0'+path]:{s:2,m:'a',b:'vomebook/reader-assets-v2',p:`media/audio/aac/${hash}/audio.mp3`}};
          const converted=applyReaderAsset(record,repo,path,source);
          return {source,download:converted.DownloadLink,readerLink:converted.ReaderLink,
            mode:converted.ReaderExtension,icon:getFileIconType('aac'),html:getResultRows().buildHTML(record,0)};
        }''')
        self.assertEqual(result['icon'], 'audio')
        self.assertEqual(result['mode'], 'audio')
        self.assertEqual(result['download'], result['source'])
        self.assertIn('media%2Faudio%2Faac%2F', result['readerLink'])
        self.assertIn('在线播放', result['html'])
        self.assertEqual(self.page_errors, [])

    def test_system_back_exits_reader_in_one_step_with_panel_or_search_open(self):
        # Like the Back button, one system back leaves the Reader. It must not
        # re-push a history entry (Chromium would mark the search page skippable).
        self.page.route("https://voiceofml-search.hf.space/api/reader-content**",
                        lambda route: route.fulfill(content_type="text/plain", body="find-me in the book",
                                                  headers={"Access-Control-Allow-Origin": "*"}))
        self.load("#/")
        url = "/search/static/reader.html?id=system-back&url=https%3A%2F%2Fhuggingface.co%2Fdatasets%2FVoiceOfML%2FTest%2Fresolve%2Fmain%2Fback.txt&ext=txt"
        # Use Chromium's joint History, not the renderer's cached history.length.
        cdp = self.context.new_cdp_session(self.page)
        for view in ("panel", "full-search"):
            before = self.page.url
            search_history = cdp.send("Page.getNavigationHistory")
            self.page.evaluate("url => navigateToReader(url)", url)
            reader = self.page.frame_locator("iframe.reader-overlay")
            reader.locator(".reader-text").wait_for()
            reader_history = cdp.send("Page.getNavigationHistory")
            self.assertEqual(reader_history["currentIndex"], search_history["currentIndex"] + 1, view)
            self.assertEqual(len(reader_history["entries"]), reader_history["currentIndex"] + 1, view)
            reader.locator("#history").click()
            reader.locator("#history-panel.is-open").wait_for(state="visible")
            if view == "full-search":
                reader.locator("#full-search-toggle").click()
                reader.locator("#full-search-view").wait_for(state="visible")
                reader.locator("#full-search-input").fill("find-me")
                reader.locator(".full-search-result").wait_for(state="visible")
            else:
                reader.locator("#toc-panel").wait_for(state="visible")
            self.assertEqual(cdp.send("Page.getNavigationHistory"), reader_history, view)
            self.page.go_back(wait_until="commit")
            self.page.locator("iframe.reader-overlay").wait_for(state="detached")
            self.assertEqual(self.page.url, before, view)
            after = cdp.send("Page.getNavigationHistory")
            self.assertEqual(after["currentIndex"], search_history["currentIndex"], view)
            self.assertEqual(after["entries"], reader_history["entries"], view)
        self.assertEqual(self.page_errors, [])

    def test_global_filters_recover_from_unavailable_api_after_local_metadata_loads(self):
        self.page.unroute("https://voiceofml-search.hf.space/**")
        self.page.route("https://voiceofml-search.hf.space/**", lambda route: route.abort())
        self.load()
        self.page.wait_for_function("STATE.dataLoaded === true", timeout=30000)
        self.page.locator("#filter-folder-tree .filter-folder-item[data-repo] input").first.wait_for(state="attached", timeout=10000)
        self.page.locator("#filter-ext-list input").first.wait_for(state="attached", timeout=10000)
        self.assertEqual(self.page.locator("#filter-folder-tree").get_by_text("暂无").count(), 0)
        self.assertEqual(self.page.locator("#filter-ext-list").get_by_text("暂无").count(), 0)
        self.assertEqual(self.page_errors, [])

    def test_late_initial_payload_fallback_does_not_restart_a_newer_query(self):
        self.load()
        self.wait_for_local_results()
        result = self.page.evaluate('''() => new Promise(async done => {
              const original = {fetchJsonWithTimeout, doSearch};
              let release, searches = 0;
              fetchJsonWithTimeout = (url, timeout) => {
                if (String(url).includes("data/initial/")) return new Promise(resolve => { release = resolve; });
                return original.fetchJsonWithTimeout(url, timeout);
              };
              doSearch = () => { searches++; };
              if (typeof readInitialSearchPayload === "function") {
                original.readInitialSearchPayload = readInitialSearchPayload;
                readInitialSearchPayload = () => null;
              }
              initialPayloadCache.clear();
              searchResponseStore.cache.clear();
              cancelPendingSearchCacheWrites();
              STATE.query = ""; STATE.page = 1;
              const pending = searchWithInitialFallbackFresh();
              await new Promise(resolve => setTimeout(resolve, 50));
              const held = typeof release === "function";
              STATE.query = "late-payload-query";
              if (held) release(null);
              await pending;
              Object.assign(window, original);
              done({held, searches});
            })''')
        self.assertEqual(result, {"held": True, "searches": 0})
        self.assertEqual(self.page_errors, [])

    def test_late_extension_api_response_cannot_overwrite_local_metadata(self):
        self.page.unroute("https://voiceofml-search.hf.space/**")
        def delayed_api(route):
            if route.request.url.split("?", 1)[0].endswith("/api/extensions"):
                time.sleep(2.0)
                body = [{"name": "stale-api-only", "count": 1}]
            else:
                body = {}
            route.fulfill(status=200, content_type="application/json", body=json.dumps(body))
        self.page.route("https://voiceofml-search.hf.space/**", delayed_api)
        self.load()
        self.page.wait_for_function("STATE.dataLoaded === true", timeout=30000)
        self.page.wait_for_function("STATE.extensionList.includes('txt')", timeout=10000)
        self.page.wait_for_timeout(2500)
        self.assertIn("txt", self.page.evaluate("STATE.extensionList"))
        self.assertNotIn("stale-api-only", self.page.evaluate("STATE.extensionList"))
        self.assertEqual(self.page_errors, [])

    def test_desktop_result_path_uses_space_below_actions(self):
        self.load()
        self.wait_for_local_results()
        layout = self.page.locator("#results-list .result-item").first.evaluate("""row => {
          const title = row.querySelector('.result-title').getBoundingClientRect();
          const actions = row.querySelector('.result-actions').getBoundingClientRect();
          const meta = row.querySelector('.result-meta').getBoundingClientRect();
          const path = row.querySelector('.result-path').getBoundingClientRect();
          return {
            titleTop: title.top,
            actionsLeft: actions.left,
            actionsTop: actions.top,
            actionsBottom: actions.bottom,
            metaTop: meta.top,
            metaBottom: meta.bottom,
            pathTop: path.top,
            pathBottom: path.bottom,
            pathRight: path.right,
          };
        }""")
        self.assertAlmostEqual(layout["titleTop"], layout["actionsTop"], delta=1)
        self.assertGreaterEqual(layout["pathTop"], layout["actionsBottom"] - 1)
        self.assertGreaterEqual(layout["metaTop"], layout["pathBottom"])
        self.assertGreater(layout["pathRight"], layout["actionsLeft"])
        self.assertEqual(self.page_errors, [])

    def test_mobile_result_actions_use_compact_column(self):
        self.context.close()
        self.context = self.browser.new_context(viewport={"width": 390, "height": 844}, is_mobile=True)
        self.page = self.context.new_page()
        self.page_errors = []
        self.page.on("pageerror", lambda error: self.page_errors.append(str(error)))
        self.install_routes(self.page)
        self.load()
        self.wait_for_local_results()
        layout = self.page.locator("#results-list .result-item").first.evaluate("""row => {
          const actions = row.querySelector('.result-actions').getBoundingClientRect();
          const buttons = [...row.querySelectorAll('.result-action-btn')].map(item => {
            const rect = item.getBoundingClientRect();
            return {text: item.innerText.trim(), height: rect.height, top: rect.top, width: rect.width};
          });
          return {height: actions.height, buttons, html: row.querySelector('.result-actions').innerHTML,
            primary: (row.querySelector('.result-action-btn.primary') || {innerText: ''}).innerText.trim()};
        }""")
        self.assertEqual([button["text"] for button in layout["buttons"]], ["在线阅读", "下载"])
        self.assertEqual(layout["primary"], "下载")
        self.assertTrue(all(abs(button["height"] - 24) < 0.1 for button in layout["buttons"]))
        self.assertTrue(all(button["width"] <= 68 for button in layout["buttons"]))
        self.assertAlmostEqual(layout["buttons"][1]["top"] - layout["buttons"][0]["top"], 28, delta=1)
        self.assertLess(layout["buttons"][0]["top"], layout["buttons"][1]["top"])
        self.assertNotIn("复制链接", layout["html"])
        self.assertNotIn("仓库查看", layout["html"])
        self.assertEqual(self.page_errors, [])

    def test_mobile_initial_drawer_closed_and_explicit_sidebar_url_opens_it(self):
        self.context.close()
        self.context = self.browser.new_context(viewport={"width": 390, "height": 844}, is_mobile=True)
        self.page = self.context.new_page()
        self.page_errors = []
        self.page.on("pageerror", lambda error: self.page_errors.append(str(error)))
        self.install_routes(self.page)
        self.load()
        self.page.wait_for_function("STATE.isMobile && STATE.dataLoaded")
        self.assertFalse(self.page.evaluate("STATE.leftSidebarOpen"))
        self.assertFalse(self.page.locator("#left-sidebar").evaluate("node => node.classList.contains('open')"))
        self.assertEqual(self.page.locator("#hamburger-btn").get_attribute("aria-label"), "打开仓库导航")
        self.page.goto(self.origin + "/search/#/?sidebar=1", wait_until="domcontentloaded")
        self.page.wait_for_function("STATE.isMobile && STATE.leftSidebarOpen")
        self.assertTrue(self.page.locator("#left-sidebar").evaluate("node => node.classList.contains('open')"))
        self.assertEqual(self.page_errors, [])

    def test_mobile_reader_loading_bar_has_large_back_target_and_title(self):
        self.context.close()
        self.context = self.browser.new_context(viewport={"width": 390, "height": 844}, is_mobile=True, service_workers="block")
        self.page = self.context.new_page()
        self.page_errors = []
        self.page.on("pageerror", lambda error: self.page_errors.append(str(error)))
        self.install_routes(self.page)
        self.load()
        self.page.wait_for_function("STATE.isMobile && STATE.dataLoaded")
        held = []
        self.page.route("**/static/reader.html?**", lambda route: held.append(route))
        self.page.evaluate("navigateToReader('/search/static/reader.html?id=loading&ext=txt&title=加载中的书.txt')")
        opening = self.page.locator(".reader-overlay-opening")
        opening.wait_for(state="visible")
        box = opening.locator("button").bounding_box()
        self.assertGreaterEqual(box["width"], 43.5)
        self.assertGreaterEqual(box["height"], 43.5)
        self.assertIn("正在打开阅读器…", opening.inner_text())
        self.assertIn("加载中的书.txt", opening.inner_text())
        opening.locator("button").click()
        self.page.wait_for_function("!document.querySelector('.reader-overlay-opening')")
        self.assertEqual(self.page_errors, [])

    def test_mobile_position_counter_does_not_reserve_total_digit_width(self):
        self.context.close()
        self.context = self.browser.new_context(viewport={"width": 390, "height": 844}, is_mobile=True)
        self.page = self.context.new_page()
        self.page_errors = []
        self.page.on("pageerror", lambda error: self.page_errors.append(str(error)))
        self.install_routes(self.page)
        self.load()
        self.page.wait_for_function("STATE.isMobile && STATE.dataLoaded && STATE.results.length > 0")
        self.page.evaluate("STATE.total=7846; updateLoadInfo()")
        width = self.page.locator("#edit-result-position").evaluate("node => node.getBoundingClientRect().width")
        input_width = self.page.locator("#current-result-position").evaluate("node => parseFloat(getComputedStyle(node).width)")
        self.assertLess(width, 30)
        self.assertGreater(input_width, 40)
        self.assertLess(input_width, 48)
        self.assertEqual(self.page_errors, [])

    def test_mobile_long_folder_uses_remaining_path_line(self):
        self.context.close()
        self.context = self.browser.new_context(viewport={"width": 390, "height": 844}, is_mobile=True)
        self.page = self.context.new_page()
        self.page_errors = []
        self.page.on("pageerror", lambda error: self.page_errors.append(str(error)))
        self.install_routes(self.page)
        self.load()
        layout = self.page.evaluate("""async () => {
          STATE.results = [{
            Repo: "VoiceOfML/VOMEBOOK", File: "路径换行测试", Extension: "pdf",
            Folder: [
              "马列之声ebook小组第七批成果集成(2018.8.17)",
              "马列之声ebook小组第七批成果集成(2018.8.17)part 1a",
              "2018.8 part 1",
            ], Size: 1,
          }];
          STATE.total = 1; STATE.hasMore = false;
          resetVirtualScrollState(); renderResults();
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          const path = document.querySelector('.result-path');
          const folders = [...path.querySelectorAll('.path-folder')];
          const first = document.createRange(); first.selectNodeContents(folders[1]);
          const repo = folders[0].getBoundingClientRect(), firstRect = first.getClientRects()[0];
          return {
            repoTop: repo.top, firstTop: firstRect.top, firstLeft: firstRect.left,
            separatorsNested: [...path.querySelectorAll('.path-sep')].every(sep => sep.parentElement.classList.contains('path-folder')),
          };
        }""")
        self.assertAlmostEqual(layout["firstTop"], layout["repoTop"], delta=1)
        self.assertGreater(layout["firstLeft"], 0)
        self.assertTrue(layout["separatorsNested"])
        self.assertEqual(self.page_errors, [])

    def test_repository_browser_does_not_wait_for_reader_assets(self):
        asset_path = "/search/data/reader_assets.json.gz"
        self.server_state.delays[asset_path] = 3
        try:
            started = time.perf_counter()
            self.load()
            self.page.locator("#sidebar-content .repo-list-item").first.wait_for(state="visible", timeout=5000)
            self.page.locator("#sidebar-content .repo-list-item").first.click()
            self.page.locator(".sidebar-breadcrumb .crumb-item.current").wait_for(state="visible", timeout=1000)
            self.assertLess(time.perf_counter() - started, 2)
            self.assertEqual(self.page_errors, [])
        finally:
            self.server_state.delays.pop(asset_path, None)

    def test_sidebar_header_breadcrumb_and_expanded_viewer_state(self):
        self.load()
        heights = self.page.evaluate("[document.querySelector('.sidebar-header').getBoundingClientRect().height, document.querySelector('.status-bar').getBoundingClientRect().height]")
        self.assertEqual(heights[0], heights[1])
        self.assertEqual(self.page.locator("#sidebar-title").inner_text(), "文件查看")
        self.assertEqual(self.page.locator("#sidebar-back-btn").count(), 0)
        self.page.locator("#sidebar-content .repo-list-item").first.wait_for(state="visible")
        self.assertEqual(self.page.locator(".sidebar-breadcrumb").inner_text(), "根目录")
        repo = self.page.locator("#sidebar-content .repo-list-item").first.get_attribute("data-repo")
        self.page.locator("#sidebar-content").get_by_role("button", name=f"打开文件夹：{repo}", exact=True).click()
        self.page.wait_for_function("repo => STATE.browserRepo === repo", arg=repo)
        self.assertEqual(self.page.locator("#sidebar-title").inner_text(), "文件查看")
        self.assertIn("VOMEBOOK", self.page.locator(".sidebar-breadcrumb").inner_text())
        self.page.evaluate("ROUTER.navigate('repo', 'VOMEBOOK', 'docs')")
        self.page.wait_for_function("STATE.browserPath === 'docs'")
        self.assertIn("docs", self.page.locator(".sidebar-breadcrumb").inner_text())
        self.page.locator(".sidebar-breadcrumb .crumb-item").first.click()
        self.page.wait_for_function("STATE.browserRepo === null && STATE.browserPath === ''")
        self.assertEqual(self.page.locator(".sidebar-breadcrumb").inner_text(), "根目录")
        self.page.locator("#sidebar-expand-btn").click()
        self.assertTrue(self.page.locator("#left-sidebar").evaluate("el => el.classList.contains('expanded-wide')"))
        self.page.locator("#sidebar-expand-btn").click()
        self.assertFalse(self.page.locator("#left-sidebar").evaluate("el => el.classList.contains('expanded-wide')"))
        self.assertEqual(self.page_errors, [])

    def test_local_search_updates_hash_and_visible_results(self):
        self.load()
        self.wait_for_local_results()
        self.page.wait_for_function("STATE.dataLoaded === true", timeout=30000)
        self.api_requests.clear()
        search = self.page.locator("#search-input")
        search.fill("目录")
        self.page.wait_for_function("location.hash.includes('q=%E7%9B%AE%E5%BD%95')", timeout=10000)
        self.page.locator("#results-list .result-item").first.wait_for(timeout=30000)
        self.assertGreater(self.page.locator("#results-list .result-item").count(), 0)
        self.assertIn("目录", self.page.locator("#results-list").inner_text())
        self.assertFalse(any("/api/search" in request[1] for request in self.api_requests))
        self.assertEqual(self.page_errors, [])

    def test_search_results_enter_with_staggered_motion(self):
        self.load()
        self.wait_for_local_results()
        self.page.evaluate("""() => {
            document.querySelectorAll('#results-list .result-item.result-enter').forEach(row => row.dispatchEvent(new Event('animationend')));
        }""")
        self.page.locator("#search-input").fill("目录")
        self.page.locator("#search-input").press("Enter")
        self.page.wait_for_function("STATE.query === '目录' && !STATE.isLoading", timeout=10000)
        self.page.locator("#results-list .result-item.result-enter").first.wait_for(timeout=10000)
        integration = self.page.evaluate("""() => {
            const rows = [...document.querySelectorAll('#results-list .result-item')];
            const animated = rows.filter(row => row.classList.contains('result-enter'));
            const style = animated[0] ? getComputedStyle(animated[0]) : null;
            const animation = animated[0]?.getAnimations().find(item => item.animationName === 'result-enter');
            const keyframes = animation?.effect ? animation.effect.getKeyframes() : [];
            const result = {
                animated: animated.length,
                names: [...new Set(animated.map(row => getComputedStyle(row).animationName))],
                duration: style?.animationDuration || '',
                delays: [...new Set(animated.map(row => getComputedStyle(row).animationDelay))],
                transforms: [...new Set(animated.map(row => getComputedStyle(row).transform))],
                properties: [...new Set(keyframes.flatMap(frame => Object.keys(frame)
                    .filter(key => !['offset', 'computedOffset', 'easing', 'composite'].includes(key))))].sort(),
            };
            animated.forEach(row => row.dispatchEvent(new Event('animationend')));
            return result;
        }""")
        self.assertGreater(integration["animated"], 0)
        self.assertEqual(integration["names"], ["result-enter"])
        self.assertEqual(integration["duration"], "0.32s")
        self.assertEqual(integration["delays"], ["0s"])
        self.assertEqual(integration["transforms"], ["none"])
        self.assertEqual(integration["properties"], ["opacity"])
        self.assertEqual(self.page.locator("#results-list .result-item.result-enter").count(), 0)
        self.assertEqual(self.page.evaluate("() => [...document.querySelectorAll('#results-list .result-item')].filter(row => row.style.getPropertyValue('--result-enter-delay')).length"), 0)

        stagger = self.page.evaluate("""() => {
            STATE.results = Array.from({length: 20}, (_, index) => ({
                Repo: 'VoiceOfML/Test', Source: 'Test', SourceName: 'Test',
                File: '结果-' + index + '.txt', Extension: 'txt', Folder: [],
                Size: 100 + index, HasTxt: true,
                Link: 'https://example.com/result-' + index + '.txt',
                Path: 'https://example.com/result-' + index,
            }));
            STATE.total = 20;
            STATE.page = 1;
            renderResults(true);
            const rows = [...document.querySelectorAll('#results-list .result-item')];
            const animated = rows.filter(row => row.classList.contains('result-enter'));
            const animation = animated[0]?.getAnimations().find(item => item.animationName === 'result-enter');
            const keyframes = animation?.effect ? animation.effect.getKeyframes() : [];
            const properties = [...new Set(keyframes.flatMap(frame => Object.keys(frame)
                .filter(key => !['offset', 'computedOffset', 'easing', 'composite'].includes(key))))].sort();
            const result = {
                rows: rows.length,
                animated: animated.length,
                names: [...new Set(animated.map(row => getComputedStyle(row).animationName))],
                durations: [...new Set(animated.map(row => getComputedStyle(row).animationDuration))],
                delays: [...new Set(animated.map(row => getComputedStyle(row).animationDelay))],
                transforms: [...new Set(animated.map(row => getComputedStyle(row).transform))],
                properties,
                beyond: rows.slice(15).filter(row => row.classList.contains('result-enter')).length,
            };
            animated.forEach(row => row.dispatchEvent(new Event('animationend')));
            result.after = rows.filter(row => row.classList.contains('result-enter')).length;
            result.leftoverDelays = rows.filter(row => row.style.getPropertyValue('--result-enter-delay')).length;
            return result;
        }""")
        self.assertGreater(stagger["rows"], 15, stagger)
        self.assertEqual(stagger["animated"], stagger["rows"], stagger)
        self.assertEqual(stagger["names"], ["result-enter"])
        self.assertEqual(stagger["durations"], ["0.32s"])
        self.assertEqual(stagger["delays"], ["0s"], stagger)
        self.assertEqual(stagger["transforms"], ["none"], stagger)
        self.assertEqual(stagger["properties"], ["opacity"], stagger)
        self.assertEqual(stagger["beyond"], stagger["rows"] - 15, stagger)
        self.assertEqual(stagger["after"], 0)
        self.assertEqual(stagger["leftoverDelays"], 0)
        self.assertEqual(self.page_errors, [])

    def test_search_clear_control_tracks_query_state(self):
        self.load()
        search = self.page.locator("#search-input")
        self.assertEqual(search.get_attribute("data-has-query"), "false")
        self.assertFalse(self.page.locator("#search-box").evaluate("el => el.classList.contains('has-query')"))
        search.fill("目录")
        self.page.wait_for_function("document.getElementById('search-input').dataset.hasQuery === 'true'")
        self.assertTrue(self.page.locator("#search-box").evaluate("el => el.classList.contains('has-query')"))
        search.fill("")
        self.page.wait_for_function("document.getElementById('search-input').dataset.hasQuery === 'false'")
        self.assertFalse(self.page.locator("#search-box").evaluate("el => el.classList.contains('has-query')"))
        self.assertEqual(self.page_errors, [])

    def test_virtual_scroll_settles_after_jumps_and_preserves_append(self):
        self.load()
        # Give the original results taller geometry so the appended rows start
        # with a substantial overestimate, independently of the runner's fonts.
        self.page.add_style_tag(content="""
            .result-path, .result-title { letter-spacing: 5px; }
            .result-item:has([data-filename^='virtual-']) { min-height: 220px; }
        """)
        result = self.page.evaluate("""async () => {
            const repeat = (value, count) => Array(count).fill(value).join("");
            STATE.results = Array.from({length: 800}, (_, index) => ({
                Repo: "VoiceOfML/Test",
                File: index % 4 === 1 ? `virtual-${index}-` + repeat("长标题", 45) : `virtual-${index}`,
                Extension: "txt",
                Folder: index % 4 >= 2 ? Array.from({length: 10}, (_, part) => `很长的目录-${index}-${part}`) : [],
                Size: index + 1,
                HasTxt: index % 4 === 3,
            }));
            STATE.total = STATE.results.length;
            STATE.hasMore = false;
            STATE.isLoading = false;
            DOM.resultsContainer.scrollTop = 0;
            resetVirtualScrollState();
            renderResultsSkeleton();
            renderResults();
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            const skeletonCount = DOM.resultsList.querySelectorAll(".result-skeleton-item").length;
            DOM.resultsContainer.scrollTop = 0.88 * (DOM.resultsContainer.scrollHeight - DOM.resultsContainer.clientHeight);
            DOM.resultsContainer.dispatchEvent(new Event("scroll"));
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            const settledRect = DOM.resultsContainer.getBoundingClientRect();
            const settledHit = document.elementFromPoint(
                settledRect.left + settledRect.width / 2,
                settledRect.top + settledRect.height / 2,
            );
            const domVisibleAfterJump = !!(settledHit && settledHit.closest(".result-item"));

            const samples = [];
            updateScrollTrack();
            const trackTopBeforeScroll = DOM.scrollTrack.style.top;
            const trackHeightBeforeScroll = DOM.scrollTrack.style.height;
            const thumbHeightBeforeScroll = DOM.scrollThumb.style.height;
            for (const ratio of [0.82, 0.17, 0.94, 0.33, 0.7, 0.05, 1]) {
                const container = DOM.resultsContainer;
                container.scrollTop = ratio * (container.scrollHeight - container.clientHeight);
                container.dispatchEvent(new Event("scroll"));
                await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
                const rect = container.getBoundingClientRect();
                const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
                samples.push(hit && hit.closest(".result-item") ? Number(hit.closest(".result-item").dataset.index) : null);
            }

            const container = DOM.resultsContainer;
            container.scrollTop = 0.4 * (container.scrollHeight - container.clientHeight);
            container.dispatchEvent(new Event("scroll"));
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            const appendRect = container.getBoundingClientRect();
            const preservedRow = document.elementFromPoint(
                appendRect.left + appendRect.width / 2,
                appendRect.top + appendRect.height / 2,
            ).closest(".result-item");
            const preservedIndex = preservedRow.dataset.index;
            const heightBeforeAppend = container.scrollHeight;
            const oldLength = STATE.results.length;
            ensureHeightTree();
            const heightTreeBeforeAppend = VSCROLL.heightTree;
            STATE.results = STATE.results.concat(Array.from({length: 100}, (_, index) => ({
                Repo: "VoiceOfML/Test", File: `appended-${index}`, Extension: "txt", Folder: [], Size: oldLength + index,
            })));
            refreshVirtualAfterAppend();
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            let naiveHeight = 0;
            let prefixMatches = true;
            for (let index = 0; index < VSCROLL.heights.length; index++) {
                naiveHeight += VSCROLL.heights[index];
                if (Math.abs(getVirtualOffset(index + 1) - naiveHeight) > 0.01) prefixMatches = false;
            }
            const measuredRow = DOM.resultsList.querySelector(`.result-item[data-index="${preservedIndex}"]`);
            let repeatedReads = 0;
            const originalRect = measuredRow.getBoundingClientRect.bind(measuredRow);
            measuredRow.getBoundingClientRect = () => { repeatedReads++; return originalRect(); };
            VSCROLL.measuredWindowKey = "";
            getVirtualResults().measureHeights();
            const readsAtSameWidth = repeatedReads;
            const originalWidth = DOM.resultsContainer.style.width;
            DOM.resultsContainer.style.width = Math.max(200, container.clientWidth - 1) + "px";
            VSCROLL.measuredWindowKey = "";
            getVirtualResults().measureHeights();
            DOM.resultsContainer.style.width = originalWidth;
            const preservedAfterAppend = preservedRow === DOM.resultsList.querySelector(`.result-item[data-index="${preservedIndex}"]`);
            const treeExtendedInPlace = heightTreeBeforeAppend === VSCROLL.heightTree;
            const heightAfterAppend = container.scrollHeight;

            updateScrollTrack();
            container.scrollTop = 0;
            renderVisible();
            const thumbRect = DOM.scrollThumb.getBoundingClientRect();
            const trackRect = DOM.scrollTrack.getBoundingClientRect();
            DOM.scrollThumb.dispatchEvent(new MouseEvent("mousedown", {
                bubbles: true,
                clientY: thumbRect.top + thumbRect.height / 2,
            }));
            for (let step = 1; step <= 40; step++) {
                document.dispatchEvent(new MouseEvent("mousemove", {
                    bubbles: true,
                    clientY: thumbRect.top + thumbRect.height / 2 + (trackRect.height - thumbRect.height) * step / 40,
                }));
            }
            const scrollTopBeforeDragFrame = container.scrollTop;
            await new Promise(resolve => requestAnimationFrame(resolve));
            const scrollTopAfterDragFrame = container.scrollTop;
            const dragRect = container.getBoundingClientRect();
            const dragHit = document.elementFromPoint(
                dragRect.left + dragRect.width / 2,
                dragRect.top + dragRect.height / 2,
            );
            const dragHitIndex = dragHit && dragHit.closest(".result-item")
                ? Number(dragHit.closest(".result-item").dataset.index)
                : null;
            const dragDomCount = DOM.resultsList.querySelectorAll(".result-item").length;
            document.dispatchEvent(new MouseEvent("mouseup", {bubbles: true}));
            const scrollTopAfterMouseUp = container.scrollTop;
            let maxReleaseJump = Math.abs(scrollTopAfterMouseUp - scrollTopAfterDragFrame);
            for (let frame = 0; frame < 5; frame++) {
                await new Promise(requestAnimationFrame);
                maxReleaseJump = Math.max(maxReleaseJump, Math.abs(container.scrollTop - scrollTopAfterDragFrame));
            }
            const trackTopStable = trackTopBeforeScroll === DOM.scrollTrack.style.top;
            const trackHeightStable = trackHeightBeforeScroll === DOM.scrollTrack.style.height;
            const thumbHeightStable = thumbHeightBeforeScroll === DOM.scrollThumb.style.height;
            const settledBottomGap = container.scrollHeight - container.clientHeight - container.scrollTop;
            const lastRow = DOM.resultsList.querySelector(`.result-item[data-index="${STATE.results.length - 1}"]`);
            const lastRowBottomError = lastRow
                ? Math.abs(lastRow.getBoundingClientRect().bottom - container.getBoundingClientRect().bottom)
                : null;

            // Release inside the newly appended, still mostly unmeasured rows.
            // The same row should remain at the same viewport-relative offset.
            container.scrollTop = 0;
            renderVisible();
            const interiorThumb = DOM.scrollThumb.getBoundingClientRect();
            const startY = interiorThumb.top + interiorThumb.height / 2;
            const frozenRange = getVirtualTotalHeight() - container.clientHeight;
            const travel = DOM.scrollTrack.clientHeight - DOM.scrollThumb.clientHeight;
            const interiorY = startY + travel * (getVirtualOffset(820) + 30) / frozenRange;
            const moveInterior = () => document.dispatchEvent(new MouseEvent("mousemove", {
                bubbles: true, clientY: interiorY,
            }));
            DOM.scrollThumb.dispatchEvent(new MouseEvent("mousedown", {bubbles: true, clientY: startY}));
            moveInterior();
            await new Promise(requestAnimationFrame);
            const anchorIndex = findVirtualIndex(getResultScrollTop());
            const anchorRow = DOM.resultsList.querySelector(`.result-item[data-index="${anchorIndex}"]`);
            const anchorY = anchorRow.getBoundingClientRect().top - container.getBoundingClientRect().top;
            let sameInteriorRow = true;
            let interiorOffsetError = 0;
            const checkInteriorAnchor = () => {
                sameInteriorRow &&= anchorRow.isConnected && findVirtualIndex(getResultScrollTop()) === anchorIndex;
                interiorOffsetError = Math.max(interiorOffsetError, Math.abs(
                    anchorRow.getBoundingClientRect().top - container.getBoundingClientRect().top - anchorY,
                ));
            };
            // Flush a queued move at the same pointer position on release.
            moveInterior();
            document.dispatchEvent(new MouseEvent("mouseup", {bubbles: true}));
            checkInteriorAnchor();
            for (let frame = 0; frame < 5; frame++) {
                await new Promise(requestAnimationFrame);
                checkInteriorAnchor();
            }
            return {
                samples, trackTopStable, trackHeightStable, thumbHeightStable,
                settledBottomGap, lastRowBottomError, sameInteriorRow, interiorOffsetError,
                skeletonCount,
                domVisibleAfterJump,
                preservedAfterAppend,
                heightBeforeAppend,
                heightAfterAppend,
                treeExtendedInPlace,
                prefixMatches,
                readsAtSameWidth,
                readsAfterWidthChange: repeatedReads,
                scrollTopBeforeDragFrame,
                scrollTopAfterDragFrame,
                maxReleaseJump,
                clientHeight: container.clientHeight,
                dragHitIndex,
                dragDomCount,
                draggingAfterMouseUp: VSCROLL.isDraggingThumb,
            };
        }""")
        self.assertTrue(all(index is not None for index in result["samples"]))
        self.assertTrue(result["trackTopStable"])
        self.assertTrue(result["trackHeightStable"])
        self.assertTrue(result["thumbHeightStable"])
        self.assertEqual(result["skeletonCount"], 0)
        self.assertTrue(result["domVisibleAfterJump"])
        self.assertTrue(result["preservedAfterAppend"])
        self.assertGreater(result["heightAfterAppend"], result["heightBeforeAppend"])
        self.assertTrue(result["treeExtendedInPlace"])
        self.assertTrue(result["prefixMatches"])
        self.assertEqual(result["readsAtSameWidth"], 0)
        self.assertGreater(result["readsAfterWidthChange"], result["readsAtSameWidth"])
        self.assertEqual(result["scrollTopBeforeDragFrame"], 0)
        self.assertGreater(result["scrollTopAfterDragFrame"], result["scrollTopBeforeDragFrame"])
        self.assertLess(result["maxReleaseJump"], result["clientHeight"])
        self.assertIsNotNone(result["dragHitIndex"])
        self.assertLess(result["dragDomCount"], 50)
        self.assertLessEqual(abs(result["settledBottomGap"]), 1)
        self.assertIsNotNone(result["lastRowBottomError"])
        self.assertLessEqual(result["lastRowBottomError"], 1)
        self.assertTrue(result["sameInteriorRow"])
        self.assertLessEqual(result["interiorOffsetError"], 1)
        self.assertFalse(result["draggingAfterMouseUp"])
        self.assertEqual(self.page_errors, [])

    def test_theme_toggle_changes_body_and_persists_in_new_page(self):
        self.load()
        self.assertFalse(self.page.locator("body").evaluate("el => el.classList.contains('light')"))
        self.page.locator("#theme-btn").click()
        self.assertTrue(self.page.locator("body").evaluate("el => el.classList.contains('light')"))
        self.assertEqual(self.page.evaluate("localStorage.getItem('theme')"), "light")
        second = self.context.new_page()
        second.goto(self.origin + "/search/", wait_until="domcontentloaded")
        second.locator("#search-input").wait_for(state="visible")
        self.assertTrue(second.locator("body").evaluate("el => el.classList.contains('light')"))
        self.assertEqual(self.page_errors, [])

    def test_desktop_sidebar_and_filter_buttons_update_state_and_url(self):
        self.load()
        left = self.page.locator("#left-sidebar")
        right = self.page.locator("#right-sidebar")
        self.assertFalse(left.evaluate("el => el.classList.contains('collapsed')"))
        self.page.locator("#hamburger-btn").click()
        self.assertTrue(left.evaluate("el => el.classList.contains('collapsed')"))
        self.assertIn("sidebar=0", self.page.evaluate("location.hash"))
        self.page.locator("#settings-btn").click()
        self.assertTrue(right.evaluate("el => el.classList.contains('open')"))
        self.assertIn("filters=1", self.page.evaluate("location.hash"))
        self.page.locator("#close-filters-btn").click()
        self.assertTrue(right.evaluate("el => el.classList.contains('collapsed')"))

    def test_literal_x_buttons_use_centered_svg_icons(self):
        self.load()
        self.wait_for_local_results()
        self.page.locator("#settings-btn").click()
        self.page.wait_for_function("() => document.querySelector('#right-sidebar')?.classList.contains('open')")
        self.page.evaluate("() => { DOM.searchInput.focus(); addHistoryItem('图标对齐'); getSearchHistoryController().renderDropdown(); }")
        self.page.locator(".history-del").wait_for(state="visible")
        self.page.wait_for_function("() => { const d = document.querySelector('.search-history-dropdown'); return !!d && d.getAnimations().every(a => a.playState === 'finished'); }")
        result = self.page.evaluate("""() => {
          const center = (element) => {
            const rect = element.getBoundingClientRect();
            return {x: rect.x + rect.width / 2, y: rect.y + rect.height / 2, width: rect.width, height: rect.height};
          };
          const measure = (button) => {
            const icon = button?.querySelector('svg.close-icon');
            if (!button || !icon) return null;
            const b = center(button), i = center(icon);
            return {text: button.textContent.trim(), dx: Math.abs(i.x - b.x), dy: Math.abs(i.y - b.y), width: i.width, height: i.height};
          };
          const filters = measure(document.querySelector('#close-filters-btn'));
          const history = measure(document.querySelector('.history-del'));
          const searchClear = document.querySelector('#search-clear');
          const searchClearIcon = searchClear?.querySelector('svg');
          const literalXButtons = [...document.querySelectorAll('button')].filter(button => button.textContent.trim() === '×').length;
          return {filters, history, searchClearHasSvg: !!searchClearIcon, literalXButtons};
        }""")
        self.assertIsNotNone(result["filters"])
        self.assertEqual(result["filters"]["text"], "")
        self.assertLessEqual(result["filters"]["dx"], 0.5)
        self.assertLessEqual(result["filters"]["dy"], 0.5)
        self.assertAlmostEqual(result["filters"]["width"], 18, delta=0.5)
        self.assertAlmostEqual(result["filters"]["height"], 18, delta=0.5)
        self.assertIsNotNone(result["history"])
        self.assertEqual(result["history"]["text"], "")
        self.assertLessEqual(result["history"]["dx"], 0.5)
        self.assertLessEqual(result["history"]["dy"], 0.5)
        self.assertAlmostEqual(result["history"]["width"], 14, delta=0.5)
        self.assertAlmostEqual(result["history"]["height"], 14, delta=0.5)
        self.assertTrue(result["searchClearHasSvg"])
        self.assertEqual(result["literalXButtons"], 0)
        self.assertEqual(self.page_errors, [])

    def test_viewer_navigation_reuses_repo_cache_without_rerunning_search(self):
        self.load("#/?q=keep&ext=txt")
        self.page.wait_for_function("STATE.dataLoaded === true && STATE.query === 'keep' && !STATE.isLoading", timeout=30000)
        result = self.page.evaluate("""async () => {
            const before = {results: STATE.results, query: STATE.query, hash: location.hash};
            const native = window.fetch;
            window.__folderCalls = [];
            window.fetch = (input, options) => {
              const url = String(input);
              if (url.includes('/api/folders/')) {
                window.__folderCalls.push(url);
                return Promise.resolve(new Response(JSON.stringify({folders: [], files: []}), {
                  headers: {'Content-Type': 'application/json'}
                }));
              }
              return native(input, options);
            };
            const priorInitial = loadSidebarInitial;
            loadSidebarInitial = async () => null;
            STATE.useLocalMode = false; apiAvailable = true;
            try {
              await navigateFileViewer('Cache-A', '');
              await navigateFileViewer('Cache-B', '');
              await navigateFileViewer('Cache-A', '');
              return {calls: window.__folderCalls, unchanged: STATE.results === before.results &&
                STATE.query === before.query,
                hash: location.hash, browserRepo: STATE.browserRepo, mode: STATE.mode};
            } finally {
              window.fetch = native; loadSidebarInitial = priorInitial;
            }
        }""")
        self.assertEqual([url.rsplit('/api/', 1)[-1] for url in result['calls']],
                         ['folders/Cache-A/contents', 'folders/Cache-B/contents'])
        self.assertTrue(result['unchanged'])
        params = parse_qs(result['hash'].split('?', 1)[1])
        self.assertEqual(params.get('view'), ['Cache-A'])
        self.assertNotIn('view=Cache-A?', result['hash'])
        self.assertEqual(result['browserRepo'], 'Cache-A')
        self.assertEqual(result['mode'], 'global')
        self.assertEqual(self.page_errors, [])

    def test_viewer_directory_navigation_keeps_search_filters_without_repo_routes(self):
        self.load("#/?q=keep&ext=txt&filters=1&sidebar=1")
        self.page.wait_for_function("STATE.dataLoaded === true && STATE.query === 'keep'", timeout=30000)
        self.page.route("https://voiceofml-search.hf.space/api/folders/VOMEBOOK/contents**",
                        lambda route: route.fulfill(status=200, content_type="application/json",
                            body=json.dumps({"folders": [], "files": [{"name": "inside.txt", "ext": "txt", "size": 1}]})))
        self.page.evaluate("ROUTER.navigate('repo', 'VOMEBOOK', 'docs')")
        self.page.wait_for_function("STATE.browserRepo === 'VOMEBOOK' && STATE.browserPath === 'docs'")
        self.assertIn("VOMEBOOK", self.page.locator(".sidebar-breadcrumb").inner_text())
        self.assertIn("docs", self.page.locator(".sidebar-breadcrumb").inner_text())
        self.assertEqual(self.page.evaluate("STATE.query"), "keep")
        self.assertEqual(self.page.evaluate("STATE.filterExtensions"), ["txt"])
        params = parse_qs(urlsplit(self.page.evaluate("location.href")).fragment.split("?", 1)[-1])
        self.assertNotIn("path", params)
        self.assertNotIn("folder_self", params)
        self.assertEqual(params.get("view"), ["VOMEBOOK"])
        self.assertEqual(params.get("view_path"), ["docs"])
        self.assertNotIn("VOMEBOOK?", self.page.evaluate("location.hash"))
        self.page.evaluate("ROUTER.navigate('repo', 'MLMRL-Hub', '')")
        self.page.wait_for_function("STATE.browserRepo === 'MLMRL-Hub'")
        self.assertEqual(self.page.evaluate("STATE.query"), "keep")
        self.assertEqual(self.page_errors, [])

    def test_local_directory_skips_slow_remote_api(self):
        self.load()
        self.open_viewer("VOMEBOOK", "")
        path = self.page.evaluate("""async () => {
            const root = await getFolderContents(STATE.browserRepoFull, '');
            return root.folders[0].path;
        }""")
        pending = []
        self.page.route("https://voiceofml-search.hf.space/api/folders/VOMEBOOK/contents**", lambda route: pending.append(route))
        self.page.evaluate("path => ROUTER.navigate('repo', STATE.browserRepo, path)", path)
        self.page.wait_for_function("""path => STATE.browserPath === path &&
            !document.querySelector('.browser-list .sidebar-loading')""", arg=path, timeout=5000)
        expected = self.page.evaluate("path => getFolderContents(STATE.browserRepoFull, path)", path)
        self.assertEqual(self.page.locator(".browser-list .browser-item").count(),
                         len(expected["folders"]) + len(expected["files"]))
        self.assertEqual(pending, [])
        self.assertEqual(self.page_errors, [])

    def test_late_reader_assets_update_directory_without_replacing_rows(self):
        self.load()
        self.open_viewer("VOMEBOOK", "")
        manifest_path = f"chapters/ebook/epub/{'a' * 64}/0123456789abcdef/chapter-manifest.json"
        self.page.evaluate("""async manifest => {
            await loadReaderAssets();
            const state = readerAssetController.state;
            state.assets = state.converted = state.byRepo = null;
            const key = STATE.browserRepoFull + '\0late-assets/book.epub';
            const bucket = 'vomebook/reader-assets-v2';
            const pendingAssets = new Promise(resolve => {
                window.finishDirectoryAssets = () => {
                    state.assets = {[key]: {s: 2, m: 'e', b: bucket, p: manifest, cb: bucket, c: manifest}};
                    resolve(state.assets);
                };
            });
            loadReaderAssets = () => pendingAssets;
            getFolderContents = () => Promise.resolve({
                folders: [], files: [{name: 'book', ext: 'epub', size: 1}]
            });
            ROUTER.navigate('repo', STATE.browserRepo, 'late-assets');
        }""", manifest_path)
        row = self.page.locator('.browser-list .browser-item[data-filename="book.epub"]')
        self.assertEqual(row.evaluate("""el => {
            window.directoryFileRow = el;
            return el.dataset.readerUrl || '';
        }"""), '')
        self.page.evaluate("window.finishDirectoryAssets()")
        self.page.wait_for_function("() => !!window.directoryFileRow.dataset.readerUrl")
        self.assertTrue(row.evaluate("el => el === window.directoryFileRow"))
        params = parse_qs(urlsplit(row.get_attribute('data-reader-url')).query)
        self.assertEqual(params['ext'], ['epub-chapters'])
        self.assertEqual(row.locator('.browser-name').get_attribute('aria-label'), '打开阅读器：book.epub')
        converted = self.page.evaluate("getConvertedReaderRecords(STATE.browserRepoFull)")
        self.assertEqual(len(converted), 1)
        self.assertEqual(converted[0]['ReaderExtension'], 'epub-chapters')
        manifest_url = urlsplit(converted[0]['ReaderChapterManifest'])
        self.assertEqual(manifest_url.path, '/api/reader-bucket-resource')
        self.assertEqual(parse_qs(manifest_url.query), {'path': [manifest_path]})
        self.assertEqual(self.page_errors, [])

    def test_late_reader_assets_keep_mixed_directory_and_file_action_in_sync(self):
        self.load()
        self.open_viewer("VOMEBOOK", "")
        state = self.page.evaluate("""async () => {
          if (readerAssetController.state.pending) await readerAssetController.state.pending.catch(()=>{});
          readerAssetController.state.assets=null;
          readerAssetController.state.pending=null;
          const pendingAssets=new Promise(resolve=>{
            window.releaseMixedAssets=()=>{
              const digest='a'.repeat(64);
              readerAssetController.state.assets={[STATE.browserRepoFull+'\0mixed-assets/book.chm']:
                {s:2,m:'h',p:`objects/aa/${digest}/0123456789abcdef/document.html`}};
              resolve(readerAssetController.state.assets);
            };
          });
          loadReaderAssets=()=>pendingAssets;
          getFolderContents=async()=>({folders:[{name:'目录',path:'mixed-assets/目录',count:1}],
            files:[{name:'book',ext:'chm',size:1}]});
          browserRenderId++;STATE.browserPath='mixed-assets';
          await renderBrowser('mixed-assets',browserRenderId);
          const folder=DOM.sidebarContent.querySelector('[data-type="folder"]');
          const row=DOM.sidebarContent.querySelector('[data-type="file"]');
          window.mixedFolder=folder;window.mixedRow=row;
          folder.focus();
          const before={reader:row.dataset.readerUrl||'',label:row.querySelector('.browser-name').getAttribute('aria-label'),
            link:row.dataset.link,filename:row.dataset.filename,focused:document.activeElement===folder};
          releaseMixedAssets();await new Promise(resolve=>setTimeout(resolve,0));
          const expected=getBrowserReaderUrl({name:'book',ext:'chm',size:1},STATE.browserRepoFull,'mixed-assets');
          const after={reader:row.dataset.readerUrl||'',label:row.querySelector('.browser-name').getAttribute('aria-label'),
            link:row.dataset.link,filename:row.dataset.filename,focused:document.activeElement===folder,
            same:row.isConnected&&folder.isConnected,expected};
          return {before,after};
        }""")
        self.assertEqual(state['before']['reader'], '')
        self.assertEqual(state['before']['label'], '下载文件：book.chm')
        self.assertTrue(state['before']['focused'])
        self.assertTrue(state['after']['reader'], state)
        self.assertEqual(state['after']['reader'], state['after']['expected'])
        self.assertEqual(state['after']['label'], '打开阅读器：book.chm')
        self.assertEqual(state['after']['link'], state['before']['link'])
        self.assertEqual(state['after']['filename'], state['before']['filename'])
        self.assertTrue(state['after']['same'])
        self.assertTrue(state['after']['focused'])
        self.assertEqual(self.page_errors, [])

    def test_directory_falls_back_to_api_when_local_worker_fails(self):
        self.load()
        self.open_viewer("VOMEBOOK", "")
        self.page.evaluate("""() => {
            apiAvailable = true;
            getFolderContents = () => Promise.reject(new Error('Worker unavailable'));
        }""")
        requests = []
        self.page.route("https://voiceofml-search.hf.space/api/folders/VOMEBOOK/contents?path=remote-only",
            lambda route: (requests.append(route.request.url), route.fulfill(status=200,
                content_type="application/json", body=json.dumps({
                    "folders": [], "files": [{"name": "remote.txt", "ext": "txt", "size": 100}]
                }))))
        self.page.evaluate("ROUTER.navigate('repo', STATE.browserRepo, 'remote-only')")
        self.page.locator('.browser-list .browser-name').filter(has_text="remote.txt").wait_for(timeout=5000)
        self.assertEqual(len(requests), 1)
        self.assertEqual(self.page_errors, [])

    def test_large_browser_listing_keeps_all_rows_and_folder_navigation(self):
        self.load()
        self.open_viewer("VOMEBOOK", "")
        listing = self.page.evaluate("""() => {
            const list = document.createElement('div');
            list.className = 'browser-list';
            DOM.sidebarContent.appendChild(list);
            getSidebarDirectoryView().items(list, {
                folders: [{name:'nested', path:'nested', count:1000}],
                files: Array.from({length:1000}, (_, i) => ({
                    name:`file-${i}`, ext:'txt', size:100, hasTxt:true
                }))
            }, STATE.browserRepoFull, '');
            const result = {
                count: list.children.length,
                first: list.children[1]?.querySelector('.browser-name')?.textContent,
                last: list.lastElementChild?.querySelector('.browser-name')?.textContent
            };
            list.firstElementChild.click();
            return result;
        }""")
        self.assertEqual(listing, {"count": 1001, "first": "file-0.txt", "last": "file-999.txt"})
        self.page.wait_for_function("() => STATE.browserPath === 'nested'")
        self.assertEqual(self.page_errors, [])

    def test_section_filter_cancel_buttons_follow_selected_state(self):
        self.load()
        self.page.locator("#settings-btn").click()
        self.assertEqual(self.page.locator("#right-sidebar details").count(), 0)
        self.assertEqual(self.page.locator("#filter-repo-section").count(), 0)
        self.assertTrue(self.page.locator("#filter-folder-section").is_visible())
        self.assertTrue(self.page.locator("#ext-filter-cancel").is_hidden())
        self.assertTrue(self.page.locator("#folder-filter-cancel").is_hidden())
        self.page.locator("#filter-ext-list input").first.check()
        self.page.locator("#ext-filter-cancel").wait_for(state="visible")
        stale_reader_url = self.page.evaluate("""() => getReaderLink({
          Repo: "VoiceOfML/VOMEBOOK", File: "路径测试", Extension: "txt", Folder: ["docs"], HasTxt: true,
          Link: "https://huggingface.co/datasets/VoiceOfML/VOMEBOOK/resolve/main/path.txt"
        })""")
        repo_input = self.page.locator('#filter-folder-tree .filter-folder-item input[value^="@"]').first
        repo_input.wait_for(state="attached", timeout=10000)
        repo_input.check()
        self.page.locator("#folder-filter-cancel").wait_for(state="visible")
        self.assertNotEqual(self.page.evaluate("STATE.filterRepos.length"), 0)
        self.assertNotEqual(self.page.evaluate("STATE.filterExtensions.length"), 0)
        self.page.locator("#folder-filter-cancel").click()
        self.assertEqual(self.page.evaluate("STATE.filterRepos"), [])
        self.assertEqual(self.page.evaluate("STATE.filterFolderSubtrees.length + STATE.filterFolderSelfs.length"), 0)
        self.assertNotEqual(self.page.evaluate("STATE.filterExtensions"), [])
        self.page.locator("#ext-filter-cancel").click()
        self.assertEqual(self.page.evaluate("STATE.filterExtensions"), [])
        self.assertNotIn("ext=", self.page.evaluate("url => new URL(syncReaderFolderFilter(url), location.origin).searchParams.get('folder_url') || ''", stale_reader_url))
        self.page.locator("#sidebar-content .repo-list-item").first.click()
        self.assertEqual(self.page.locator("#filter-folder-section").count(), 1)
        self.assertEqual(self.page.evaluate("STATE.filterRepos"), [])
        self.page.locator('#filter-folder-tree .filter-folder-item input[value^="@"]').first.check()
        self.page.locator("#folder-filter-cancel").wait_for(state="visible")
        self.assertNotEqual(self.page.evaluate("STATE.filterFolderSubtrees.length + STATE.filterFolderSelfs.length"), 0)
        self.assertNotEqual(self.page.evaluate("STATE.filterRepos.length"), 0)
        self.page.locator("#folder-filter-cancel").click()
        self.assertEqual(self.page.evaluate("STATE.filterFolderSubtrees.length + STATE.filterFolderSelfs.length"), 0)
        self.assertEqual(self.page.evaluate("STATE.filterRepos"), [])
        self.assertTrue(self.page.locator("#folder-filter-cancel").is_hidden())
        self.assertEqual(self.page.locator("#filter-folder-section").count(), 1)
        self.assertEqual(self.page_errors, [])

    def test_mobile_drawers_are_mutually_exclusive_and_overlay_closes_them(self):
        self.context.close()
        self.context = self.browser.new_context(viewport={"width": 390, "height": 844}, is_mobile=True)
        self.page = self.context.new_page()
        self.page_errors = []
        self.page.on("pageerror", lambda error: self.page_errors.append(str(error)))
        self.install_routes(self.page)
        self.load("#/?sidebar=0")
        self.assertTrue(self.page.locator("body").evaluate("el => el.classList.contains('mobile')"))
        self.page.locator("#hamburger-btn").click()
        self.assertTrue(self.page.locator("#left-sidebar").evaluate("el => el.classList.contains('open')"))
        self.assertTrue(self.page.locator("#overlay").evaluate("el => el.classList.contains('open')"))
        self.page.locator("#settings-btn").click()
        self.assertFalse(self.page.locator("#left-sidebar").evaluate("el => el.classList.contains('open')"))
        self.assertTrue(self.page.locator("#right-sidebar").evaluate("el => el.classList.contains('open')"))
        self.page.locator("#overlay").dispatch_event("click")
        self.assertFalse(self.page.locator("#right-sidebar").evaluate("el => el.classList.contains('open')"))
        self.assertEqual(self.page_errors, [])

    def test_mobile_history_restores_routes_without_drawer_guards(self):
        self.context.close()
        self.context = self.browser.new_context(viewport={"width": 390, "height": 844}, is_mobile=True)
        self.page = self.context.new_page()
        self.page_errors = []
        self.page.on("pageerror", lambda error: self.page_errors.append(str(error)))
        self.install_routes(self.page)
        self.load("#/?sidebar=0")
        cdp = self.context.new_cdp_session(self.page)
        initial_history = cdp.send("Page.getNavigationHistory")
        initial_index = initial_history["currentIndex"]
        initial_entries = len(initial_history["entries"])
        marker = self.page.evaluate("window.__mobileHistoryMarker = Math.random()")
        self.page.evaluate("history.replaceState({...history.state, foreignMobile: {keep: 1}}, '', location.href)")
        self.page.locator("#hamburger-btn").click()
        self.page.wait_for_function("() => STATE.leftSidebarOpen && history.state?.voiceSearchDrawer === 'left'")
        opened_history = cdp.send("Page.getNavigationHistory")
        self.assertEqual(opened_history["currentIndex"], initial_index + 1)
        self.assertEqual(len(opened_history["entries"]), initial_entries + 1)
        self.page.locator("#sidebar-content .repo-list-item").first.wait_for(state="visible")
        repo = self.page.locator("#sidebar-content .repo-list-item").first.get_attribute("data-repo")
        self.page.locator("#sidebar-content").get_by_role("button", name=f"打开文件夹：{repo}", exact=True).click()
        self.page.wait_for_function("repo => STATE.browserRepo === repo", arg=repo)
        folder_history = cdp.send("Page.getNavigationHistory")
        self.assertEqual(folder_history["currentIndex"], initial_index + 1)
        self.assertEqual(len(folder_history["entries"]), initial_entries + 1)
        self.assertTrue(self.page.evaluate("STATE.leftSidebarOpen"))
        self.assertEqual(self.page.locator("#sidebar-back-btn").count(), 0)
        self.assertTrue(self.page.evaluate("!!history.state?.voiceSearchBaseToken"))
        self.page.locator("#hamburger-btn").click()
        self.page.wait_for_function("!STATE.leftSidebarOpen")
        self.page.wait_for_function("() => !history.state?.voiceSearchDrawer")
        closed_history = cdp.send("Page.getNavigationHistory")
        self.assertEqual(closed_history["currentIndex"], initial_index)
        self.assertEqual(len(closed_history["entries"]), initial_entries + 1)
        self.assertFalse(self.page.evaluate("history.state?.voiceSidebarGuard || history.state?.voiceSidebarOverlay"))
        self.assertEqual(self.page.evaluate("history.state.foreignMobile"), {"keep": 1})
        self.assertEqual(self.page.evaluate("window.__mobileHistoryMarker"), marker)
        hash_value = self.page.evaluate("location.hash")
        self.assertTrue(hash_value.startswith("#/?"))
        self.assertNotIn("VOMEBOOK?", hash_value)
        base_params = parse_qs(urlsplit(self.page.url).fragment.split("?", 1)[-1])
        self.assertEqual(base_params.get("sidebar"), ["0"])
        self.assertEqual(base_params.get("view"), [repo])
        self.page.go_forward()
        self.page.wait_for_function("() => STATE.leftSidebarOpen && history.state?.voiceSearchDrawer === 'left'")
        self.assertEqual(cdp.send("Page.getNavigationHistory")["currentIndex"], initial_index + 1)
        self.assertEqual(parse_qs(urlsplit(self.page.url).fragment.split("?", 1)[-1]).get("view"), [repo])
        self.page.evaluate("history.back()")
        self.page.wait_for_function("() => !STATE.leftSidebarOpen && !history.state?.voiceSearchDrawer")
        self.assertEqual(self.page.evaluate("history.state.foreignMobile"), {"keep": 1})
        self.assertEqual(cdp.send("Page.getNavigationHistory")["currentIndex"], initial_index)
        self.assertEqual(parse_qs(urlsplit(self.page.url).fragment.split("?", 1)[-1]).get("sidebar"), ["0"])
        self.assertEqual(self.page_errors, [])

    def test_mobile_sidebars_do_not_add_history_guards(self):
        self.context.close()
        self.context = self.browser.new_context(viewport={"width": 390, "height": 844}, is_mobile=True)
        self.page = self.context.new_page()
        self.page_errors = []
        self.page.on("pageerror", lambda error: self.page_errors.append(str(error)))
        self.install_routes(self.page)
        self.load("#/?sidebar=0")
        cdp = self.context.new_cdp_session(self.page)
        initial_history = cdp.send("Page.getNavigationHistory")
        initial_index = initial_history["currentIndex"]
        initial_entries = len(initial_history["entries"])
        self.assertFalse(self.page.evaluate("history.state?.voiceSidebarGuard || history.state?.voiceSidebarOverlay"))
        self.page.locator("#hamburger-btn").click()
        self.page.wait_for_function("() => STATE.leftSidebarOpen && history.state?.voiceSearchDrawer === 'left'")
        opened_history = cdp.send("Page.getNavigationHistory")
        self.assertEqual(opened_history["currentIndex"], initial_index + 1)
        self.assertEqual(len(opened_history["entries"]), initial_entries + 1)
        self.assertFalse(self.page.evaluate("history.state?.voiceSidebarGuard || history.state?.voiceSidebarOverlay"))
        self.page.locator("#settings-btn").click()
        self.page.wait_for_function("() => STATE.rightSidebarOpen && !STATE.leftSidebarOpen && history.state?.voiceSearchDrawer === 'right'")
        switched_history = cdp.send("Page.getNavigationHistory")
        self.assertEqual(switched_history["currentIndex"], initial_index + 1)
        self.assertEqual(len(switched_history["entries"]), initial_entries + 1)
        self.assertFalse(self.page.evaluate("history.state?.voiceSidebarGuard || history.state?.voiceSidebarOverlay"))
        self.page.evaluate("history.back()")
        self.page.wait_for_function("() => !STATE.leftSidebarOpen && !STATE.rightSidebarOpen && !history.state?.voiceSearchDrawer")
        self.assertEqual(cdp.send("Page.getNavigationHistory")["currentIndex"], initial_index)
        self.assertIn("sidebar=0", self.page.evaluate("location.hash"))
        self.assertEqual(self.page_errors, [])

    def test_mobile_drawer_back_preserves_live_filters_and_reader_order(self):
        self.context.close()
        self.context = self.browser.new_context(viewport={"width": 390, "height": 844}, is_mobile=True, has_touch=True)
        self.page = self.context.new_page()
        self.page_errors = []
        self.page.on("pageerror", lambda error: self.page_errors.append(str(error)))
        self.install_routes(self.page)
        self.page.route("https://voiceofml-search.hf.space/api/reader-content**",
                        lambda route: route.fulfill(content_type="text/plain", body="Reader navigation",
                                                    headers={"Access-Control-Allow-Origin": "*"}))
        self.load("#/?q=keep&ext=txt&sidebar=0")
        self.page.wait_for_function("STATE.dataLoaded === true && STATE.query === 'keep' && STATE.filterExtensions.includes('txt')", timeout=30000)
        cdp = self.context.new_cdp_session(self.page)
        initial_history = cdp.send("Page.getNavigationHistory")
        root_index = initial_history["currentIndex"]
        # A filter edit inside the open mobile drawer updates that entry in
        # place; leaving the drawer must keep the live filter on the base entry.
        self.page.locator("#settings-btn").tap()
        self.page.wait_for_function("() => STATE.rightSidebarOpen && history.state?.voiceSearchDrawer === 'right'")
        self.assertEqual(cdp.send("Page.getNavigationHistory")["currentIndex"], root_index + 1)
        self.page.evaluate("STATE.filterExtensions = ['txt', 'pdf']; updateFilterCancelButtons(); syncStateToURL()")
        self.page.wait_for_function("location.hash.includes('ext=txt%2Cpdf') && location.hash.includes('filters=1')")
        self.assertEqual(cdp.send("Page.getNavigationHistory")["currentIndex"], root_index + 1)
        self.page.locator("#close-filters-btn").tap()
        self.page.wait_for_function("() => !STATE.rightSidebarOpen && !history.state?.voiceSearchDrawer")
        self.assertEqual(cdp.send("Page.getNavigationHistory")["currentIndex"], root_index)
        self.assertEqual(self.page.evaluate("STATE.filterExtensions"), ["txt", "pdf"])
        self.page.wait_for_function("location.hash.includes('ext=txt%2Cpdf') && location.hash.includes('sidebar=0') && !location.hash.includes('filters=1')")
        self.page.go_forward()
        self.page.wait_for_function("() => STATE.rightSidebarOpen && history.state?.voiceSearchDrawer === 'right'")
        self.page.wait_for_function("location.hash.includes('ext=txt%2Cpdf') && location.hash.includes('filters=1')")
        self.assertEqual(self.page.evaluate("STATE.filterExtensions"), ["txt", "pdf"])
        self.page.evaluate("history.back()")
        self.page.wait_for_function("() => !STATE.rightSidebarOpen && !history.state?.voiceSearchDrawer")
        self.page.wait_for_function("location.hash.includes('ext=txt%2Cpdf') && location.hash.includes('sidebar=0') && !location.hash.includes('filters=1')")
        self.assertIn("q=keep", self.page.evaluate("location.hash"))
        self.assertEqual(self.page.evaluate("STATE.query"), "keep")
        self.assertEqual(cdp.send("Page.getNavigationHistory")["currentIndex"], root_index)
        # Reader opened from a sidebar file sits on top of its drawer entry:
        # one back closes Reader, the next back closes the drawer, not the search.
        self.page.locator("#hamburger-btn").tap()
        self.page.wait_for_function("STATE.leftSidebarOpen")
        self.assertEqual(cdp.send("Page.getNavigationHistory")["currentIndex"], root_index + 1)
        self.page.evaluate("""() => {
            getFolderContents = async () => ({folders: [], files: [{name: 'back', ext: 'txt', size: 1}]});
            ROUTER.navigate('repo', 'VOMEBOOK', 'docs');
        }""")
        self.page.wait_for_function("STATE.browserRepo === 'VOMEBOOK' && STATE.browserPath === 'docs'")
        book = self.page.get_by_role("button", name="打开阅读器：back.txt", exact=True)
        book.wait_for()
        drawer_url = self.page.url
        book.tap()
        reader = self.page.frame_locator("iframe.reader-overlay")
        reader.locator(".reader-text").wait_for()
        self.assertEqual(cdp.send("Page.getNavigationHistory")["currentIndex"], root_index + 2)
        self.page.evaluate("history.back()")
        self.page.locator("iframe.reader-overlay").wait_for(state="detached")
        self.page.wait_for_function("() => STATE.leftSidebarOpen && history.state?.voiceSearchDrawer === 'left'")
        self.assertEqual(cdp.send("Page.getNavigationHistory")["currentIndex"], root_index + 1)
        self.assertEqual(self.page.url, drawer_url)
        self.assertEqual(self.page.evaluate("STATE.filterExtensions"), ["txt", "pdf"])
        self.page.evaluate("history.back()")
        self.page.wait_for_function("() => !STATE.leftSidebarOpen && !history.state?.voiceSearchDrawer")
        self.assertEqual(cdp.send("Page.getNavigationHistory")["currentIndex"], root_index)
        self.assertEqual(self.page.evaluate("STATE.query"), "keep")
        self.assertEqual(self.page.evaluate("STATE.filterExtensions"), ["txt", "pdf"])
        self.assertEqual(self.page.evaluate("STATE.browserPath"), "docs")
        self.page.wait_for_function("location.hash.includes('sidebar=0') && location.hash.includes('view=VOMEBOOK') && location.hash.includes('view_path=docs')")
        self.page.go_forward()
        self.page.wait_for_function("() => STATE.leftSidebarOpen && history.state?.voiceSearchDrawer === 'left'")
        self.assertEqual(cdp.send("Page.getNavigationHistory")["currentIndex"], root_index + 1)
        self.page.go_forward()
        reader = self.page.frame_locator("iframe.reader-overlay")
        reader.locator(".reader-text").wait_for()
        self.assertEqual(cdp.send("Page.getNavigationHistory")["currentIndex"], root_index + 2)
        self.page.evaluate("history.back()")
        self.page.locator("iframe.reader-overlay").wait_for(state="detached")
        self.page.wait_for_function("() => STATE.leftSidebarOpen && history.state?.voiceSearchDrawer === 'left'")
        self.page.evaluate("history.back()")
        self.page.wait_for_function("() => !STATE.leftSidebarOpen && !history.state?.voiceSearchDrawer")
        self.page.wait_for_function("location.hash.includes('sidebar=0') && location.hash.includes('view_path=docs')")
        self.assertEqual(self.page.evaluate("STATE.browserPath"), "docs")
        self.assertEqual(self.page_errors, [])

    def test_mobile_reader_return_does_not_restore_closed_sidebar(self):
        self.context.close()
        self.context = self.browser.new_context(viewport={"width": 390, "height": 844}, is_mobile=True)
        self.page = self.context.new_page()
        self.page_errors = []
        self.page.on("pageerror", lambda error: self.page_errors.append(str(error)))
        self.install_routes(self.page)
        self.page.route("https://voiceofml-search.hf.space/api/reader-content**",
                        lambda route: route.fulfill(content_type="text/plain", body="Reader navigation",
                                                  headers={"Access-Control-Allow-Origin": "*"}))
        self.load()
        self.page.wait_for_function("() => !STATE.leftSidebarOpen")
        url = "/search/static/reader.html?id=search-mobile&url=https%3A%2F%2Fhuggingface.co%2Fdatasets%2FVoiceOfML%2FTest%2Fresolve%2Fmain%2Fback.txt&ext=txt"
        self.assertTrue(self.page.evaluate("url => navigateToReader(url)", url))
        self.page.frame_locator("iframe.reader-overlay").locator(".reader-text").wait_for()
        self.page.evaluate("history.back()")
        self.page.locator("iframe.reader-overlay").wait_for(state="detached")
        self.assertFalse(self.page.evaluate("STATE.leftSidebarOpen || STATE.rightSidebarOpen"))
        self.assertIn("sidebar=0", self.page.url)
        self.assertEqual(self.page_errors, [])

    def test_mobile_reader_return_keeps_sidebar_directory_open(self):
        self.context.close()
        self.context = self.browser.new_context(viewport={"width": 390, "height": 844}, is_mobile=True, has_touch=True)
        self.page = self.context.new_page()
        self.page.on("pageerror", lambda error: self.page_errors.append(str(error)))
        self.install_routes(self.page)
        self.page.route("https://voiceofml-search.hf.space/api/reader-content**",
                        lambda route: route.fulfill(content_type="text/plain", body="Reader navigation",
                                                  headers={"Access-Control-Allow-Origin": "*"}))
        self.load("#/?sidebar=0")
        self.page.wait_for_function("STATE.isMobile && STATE.dataLoaded")
        self.page.locator("#hamburger-btn").tap()
        self.page.evaluate("""() => {
            getFolderContents = async () => ({folders: [], files: [{name: 'back', ext: 'txt', size: 1}]});
            ROUTER.navigate('repo', 'VOMEBOOK', 'docs');
        }""")
        book = self.page.get_by_role("button", name="打开阅读器：back.txt", exact=True)
        book.wait_for()
        source = self.page.url
        for exit_reader in (lambda reader: reader.locator("#back").tap(),
                            lambda reader: self.page.evaluate("history.back()")):
            book.tap()
            reader = self.page.frame_locator("iframe.reader-overlay")
            reader.locator(".reader-text").wait_for()
            exit_reader(reader)
            self.page.locator("iframe.reader-overlay").wait_for(state="detached")
            self.page.wait_for_function("source => location.href === source", arg=source)
            self.assertEqual(self.page.url, source)
            self.assertTrue(self.page.locator("#left-sidebar").evaluate("el => el.classList.contains('open') && !el.inert"))
            self.assertEqual(self.page.evaluate("STATE.browserPath"), "docs")
            self.assertTrue(book.evaluate("el => el === document.activeElement"))
        self.assertEqual(self.page_errors, [])

    def test_ime_defers_search_then_api_mode_uses_mocked_search(self):
        self.load()
        search = self.page.locator("#search-input")
        search.dispatch_event("compositionstart")
        search.evaluate("el => { el.value = '目录'; el.dispatchEvent(new Event('input', {bubbles: true})); }")
        self.page.wait_for_timeout(450)
        self.assertNotIn("q=", self.page.evaluate("location.hash"))
        search.dispatch_event("compositionend")
        self.page.wait_for_function("location.hash.includes('q=%E7%9B%AE%E5%BD%95')", timeout=10000)
        self.page.locator("#settings-btn").click()
        self.page.locator("#local-mode-toggle").evaluate(
            "el => { el.checked = false; el.dispatchEvent(new Event('change', {bubbles: true})); }"
        )
        search.fill("api-only-query")
        self.page.locator("#results-list").get_by_text("API deterministic result").wait_for(timeout=10000)
        self.assertTrue(any("/api/search" in request[1] for request in self.api_requests))
        self.assertIn("local=0", self.page.evaluate("location.hash"))
        self.assertEqual(self.page_errors, [])

    def test_reader_path_is_not_clickable(self):
        self.load()
        reader_url = self.page.evaluate("""() => getReaderLink({
          Repo: "VoiceOfML/VOMEBOOK", File: "路径测试", Extension: "txt",
          Folder: ["一级目录", "二级目录"], HasTxt: true,
          Link: "https://huggingface.co/datasets/VoiceOfML/VOMEBOOK/resolve/main/reader.txt",
        })""")
        self.page.goto(self.origin + reader_url, wait_until="domcontentloaded")
        path = self.page.locator("#reader-path")
        path.wait_for(state="visible", timeout=10000)
        self.assertEqual(path.text_content(), "VOMEBOOK/一级目录/二级目录")
        geometry = path.evaluate("""n => { const r = n.getBoundingClientRect(), h = n.parentElement.getBoundingClientRect();
          const range = document.createRange(); range.selectNodeContents(n);
          return {button: r.width, heading: h.width, text: range.getBoundingClientRect().width}; }""")
        self.assertLess(geometry["button"], geometry["heading"] - 40, geometry)
        self.assertLessEqual(geometry["button"], geometry["text"] + 2, geometry)
        self.assertTrue(self.page.locator("#status").is_hidden())
        self.assertEqual(path.evaluate("node => node.tagName"), "SPAN")
        self.assertEqual(path.evaluate("node => getComputedStyle(node).cursor"), "default")
        self.assertEqual(self.page.locator("#reader-panel-location").count(), 0)
        self.assertEqual(self.page.locator("#reader-panel-path").count(), 0)
        before = self.page.url
        path.click()
        self.page.wait_for_timeout(250)
        self.assertEqual(self.page.url, before)
        self.assertTrue(path.is_visible())
        self.assertEqual(self.page_errors, [])

    def test_mobile_reader_overlay_back_returns_to_search_and_survives_reload(self):
        self.page.set_viewport_size({'width': 390, 'height': 844})
        self.load('#/?q=目录&ext=txt&sort=name&sidebar=0')
        self.page.wait_for_function("STATE.query === '目录' && STATE.filterExtensions.includes('txt')")
        self.page.evaluate('''()=>{
          getFolderContents=async (_repo,path)=>({folders:[],files:[{name:'sample',ext:'txt',size:1}]});
          const url=getReaderLink({Repo:'VoiceOfML/VOMEBOOK',File:'测试',Extension:'txt',
            Folder:['一级目录','二级目录'],Link:'https://huggingface.co/datasets/VoiceOfML/VOMEBOOK/resolve/main/reader.txt'});
          navigateToReader(url);
        }''')
        reader = self.page.frame_locator('iframe.reader-overlay')
        reader.locator('#back').wait_for(state='visible')
        reader.locator('html[data-reader-phase="ready"]').wait_for(state='attached')
        self.assertEqual(reader.locator('#reader-panel-location').count(), 0)
        self.assertEqual(reader.locator('#reader-panel-path').count(), 0)
        reader.locator('#history').click()
        reader.locator('#history-tab').click()
        self.assertIn('测试', reader.locator('#title').text_content())
        reader.locator('#history-close').click()
        reader.locator('#history-panel').wait_for(state='hidden')
        reader.locator('#back').click()
        self.page.locator('iframe.reader-overlay').wait_for(state='detached')
        self.page.wait_for_function("!STATE.browserRepo")
        self.assertEqual(self.page.evaluate('[STATE.query,STATE.filterExtensions,STATE.sort]'), ['目录', ['txt'], 'name'])
        self.assertFalse(self.page.evaluate('STATE.leftSidebarOpen'))
        self.assertEqual(self.page.evaluate('STATE.browserPath'), '')
        self.assertEqual(self.page.evaluate('STATE.filterFolderSelfs'), [])
        self.page.reload(wait_until='domcontentloaded')
        self.page.wait_for_function("STATE.query === '目录' && STATE.filterExtensions.includes('txt') && STATE.sort === 'name'")
        self.assertEqual(self.page_errors, [])

    def test_reader_back_closes_overlay_without_reloading_search(self):
        self.load("#/?q=目录&ext=txt&filters=1")
        self.page.wait_for_function("() => STATE.query === '目录' && STATE.filterExtensions.includes('txt') && STATE.rightSidebarOpen")
        marker = self.page.evaluate("() => { window.__readerReturnMarker = Math.random(); return window.__readerReturnMarker; }")
        reader_url = self.page.evaluate("""() => getReaderLink({
          Repo: "VoiceOfML/VOMEBOOK", File: "返回测试", Extension: "txt", Folder: [], HasTxt: true,
          Link: "https://huggingface.co/datasets/VoiceOfML/VOMEBOOK/resolve/main/return.txt"
        })""")
        search_url = self.page.url
        self.page.locator("#search-input").focus()
        self.page.evaluate("""() => {
          const stale = new URL('/search/static/reader.html?nav=stale', location.origin).href;
          sessionStorage.setItem('reader-return:stale', location.href);
          sessionStorage.setItem('reader-navigation-current', JSON.stringify({readerUrl: stale, shareUrl: stale}));
        }""")
        self.page.evaluate("url => navigateToReader(url)", reader_url)
        self.assertEqual(self.page.evaluate("() => location.pathname"), "/search/")
        self.assertTrue(self.page.evaluate("() => new URL(location.href).searchParams.has('reader')"))
        self.assertIn("return=", self.page.url) if False else None
        self.assertNotIn("return=", self.page.url)
        self.assertNotIn("nav=", self.page.url)
        self.assertIsNone(self.page.evaluate("() => sessionStorage.getItem('reader-return:stale')"))
        self.assertEqual(self.page.evaluate("() => Object.keys(sessionStorage).filter(key => key.startsWith('reader-return:')).length"), 1)
        reader = self.page.frame_locator("iframe.reader-overlay")
        reader.locator("#back").wait_for(state="visible")
        reader.locator("html[data-reader-phase]").wait_for(state="attached")
        initial_dark = self.page.evaluate("() => STATE.isDark")
        reader.locator("#history").click()
        reader.locator("#history-panel.is-open").wait_for(state="visible")
        reader.locator("#theme-toggle").click()
        self.page.wait_for_function("initial => STATE.isDark !== initial", arg=initial_dark)
        self.assertEqual(reader.locator("html").get_attribute("data-theme"), "light" if initial_dark else "dark")
        reader.locator("#theme-toggle").click()
        self.page.wait_for_function("initial => STATE.isDark === initial", arg=initial_dark)
        reader.locator("#history-close").click()
        self.page.wait_for_function("() => document.activeElement === document.querySelector('iframe.reader-overlay')")
        self.assertGreater(self.page.locator("body > [inert]").count(), 0)
        reader.locator("#back").click()
        self.page.locator("iframe.reader-overlay").wait_for(state="detached")
        self.page.wait_for_function("expected => location.href === expected", arg=search_url)
        self.assertEqual(self.page.url, search_url)
        self.assertEqual(self.page.evaluate("() => window.__readerReturnMarker"), marker)
        self.assertTrue(self.page.locator("#search-input").evaluate("el => el === document.activeElement"))
        self.assertEqual(self.page.locator("body > [inert]").count(), 0)
        self.assertEqual(self.page.evaluate("() => performance.getEntriesByType('navigation')[0].type"), "navigate")
        self.page.go_forward(wait_until="commit")
        self.page.locator("iframe.reader-overlay").wait_for(state="attached")
        self.assertEqual(self.page.evaluate("() => location.pathname"), "/search/")
        self.assertEqual(self.page.evaluate("() => history.state.voiceReaderOverlay"), True)
        self.page.reload(wait_until="domcontentloaded")
        self.page.frame_locator("iframe.reader-overlay").locator("#back").click()
        self.page.locator("iframe.reader-overlay").wait_for(state="detached")
        self.page.locator("#search-input").wait_for(state="visible")
        self.page.wait_for_function("expected => location.href === expected", arg=search_url)
        self.assertEqual(self.page.url, search_url)
        self.page.wait_for_function("() => typeof STATE !== 'undefined' && STATE.query === '目录' && STATE.filterExtensions.includes('txt') && STATE.rightSidebarOpen")
        self.assertEqual(self.page.evaluate("() => Object.keys(sessionStorage).filter(key => key.startsWith('reader-return:')).length"), 0)
        self.assertIsNone(self.page.evaluate("() => sessionStorage.getItem('reader-navigation-current')"))
        self.assertEqual(self.page_errors, [])

    def test_reader_back_restores_virtual_search_scroll(self):
        self.load()
        self.page.wait_for_function("STATE.dataLoaded === true", timeout=30000)
        before = self.page.evaluate("""async () => {
            STATE.results = Array.from({length: 240}, (_, index) => ({
                Repo: "VoiceOfML/VOMEBOOK",
                File: `返回滚动-${index}`,
                Extension: "txt",
                Folder: index % 3 === 0 ? ["目录", `分组-${index}`] : [],
                Size: index + 1,
                HasTxt: true,
            }));
            STATE.total = STATE.results.length;
            STATE.hasMore = false;
            STATE.isLoading = false;
            resetVirtualScrollState();
            renderResults();
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            DOM.resultsContainer.scrollTop = 520;
            DOM.resultsContainer.dispatchEvent(new Event("scroll"));
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            return DOM.resultsContainer.scrollTop;
        }""")
        self.assertGreater(before, 0)
        self.page.evaluate("url => navigateToReader(url)", "/search/static/reader.html?id=return-scroll&title=返回滚动")
        self.page.locator("iframe.reader-overlay").wait_for(state="attached")
        self.page.evaluate("history.back()")
        self.page.locator("iframe.reader-overlay").wait_for(state="detached")
        self.page.wait_for_function(
            "expected => Math.abs(DOM.resultsContainer.scrollTop - expected) <= 1",
            arg=before,
            timeout=10000,
        )
        self.assertEqual(self.page.evaluate("DOM.resultsContainer.scrollTop"), before)
        self.assertEqual(self.page_errors, [])

    def test_search_snapshot_restores_results_and_page_cache(self):
        self.load()
        restored = self.page.evaluate("""async () => {
            const first = [
                {Repo: "VoiceOfML/VOMEBOOK", File: "快照一", Extension: "txt", Folder: ["目录"], Size: 1},
                {Repo: "VoiceOfML/VOMEBOOK", File: "快照二", Extension: "txt", Folder: [], Size: 2},
            ];
            STATE.query = "快照查询";
            DOM.searchInput.value = STATE.query;
            STATE.results = first;
            STATE.total = 2;
            STATE.page = 2;
            STATE._loadedPage = 2;
            STATE._pageCache = {1: first.slice(0, 1), 2: first.slice(1)};
            STATE.hasMore = true;
            STATE.isLoading = false;
            resetVirtualScrollState();
            renderResults();
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            const key = getSearchViewKey();
            saveSearchViewSnapshot(key);
            STATE.query = "另一个查询";
            DOM.searchInput.value = STATE.query;
            STATE.results = [];
            STATE.total = 0;
            STATE.page = 1;
            STATE._loadedPage = 0;
            STATE._pageCache = {};
            renderResults();
            STATE.query = "快照查询";
            DOM.searchInput.value = STATE.query;
            const didRestore = restoreSearchViewSnapshot(getSearchViewKey(), false);
            return {
                didRestore,
                files: STATE.results.map(result => result.File),
                total: STATE.total,
                page: STATE.page,
                loadedPage: STATE._loadedPage,
                cachedPages: Object.keys(STATE._pageCache).sort(),
            };
        }""")
        self.assertTrue(restored["didRestore"])
        self.assertEqual(restored["files"], ["快照一", "快照二"])
        self.assertEqual(restored["total"], 2)
        self.assertEqual(restored["page"], 2)
        self.assertEqual(restored["loadedPage"], 2)
        self.assertEqual(restored["cachedPages"], ["1", "2"])
        self.assertEqual(self.page_errors, [])

    def test_reader_root_return_url_is_normalized_to_search(self):
        self.load()
        reader_url = self.page.evaluate("""() => getReaderLink({
          Repo: "VoiceOfML/VOMEBOOK", File: "根路径返回", Extension: "txt", Folder: [], HasTxt: true,
          Link: "https://huggingface.co/datasets/VoiceOfML/VOMEBOOK/resolve/main/root.txt"
        })""")
        self.page.evaluate("url => navigateToReader(url, location.origin + '/')", reader_url)
        self.page.frame_locator("iframe.reader-overlay").locator("#back").click()
        # Back saves progress (bounded to 300 ms) before asking the host to close.
        self.page.locator("iframe.reader-overlay").wait_for(state="detached", timeout=5000)
        self.page.locator("#search-input").wait_for(state="visible")
        self.assertEqual(self.page.evaluate("() => location.pathname"), "/search/")

    def test_reader_history_switch_updates_parent_url_and_state(self):
        self.load("#/?q=历史切书")
        first_url = self.page.evaluate("""() => getReaderLink({
          Repo: "VoiceOfML/VOMEBOOK", File: "第一本", Extension: "txt", Folder: [], HasTxt: true,
          Link: "https://huggingface.co/datasets/VoiceOfML/VOMEBOOK/resolve/main/first.txt"
        })""")
        second_url = self.page.evaluate("""() => new URL(getReaderLink({
          Repo: "VoiceOfML/VOMEBOOK", File: "第二本", Extension: "txt", Folder: [], HasTxt: true,
          Link: "https://huggingface.co/datasets/VoiceOfML/VOMEBOOK/resolve/main/second.txt"
        }), location.origin).href""")
        search_url = self.page.url
        # A deferred history-store script can finish after the visible toolbar.
        # Force that timing so this regression does not depend on CI load.
        store_path = "/search/static/reader/core/reader-store.js"
        with self.server_state.lock:
            self.server_state.delays[store_path] = 1
        self.addCleanup(self.clear_server_delay, store_path)
        self.page.evaluate("url => navigateToReader(url)", first_url)
        self.page.frame_locator("iframe.reader-overlay").locator("#back").wait_for()
        reader_frame = next(frame for frame in self.page.frames if frame.parent_frame is not None and "/search/static/reader.html" in frame.url)
        # The toolbar is parsed before deferred reader-store.js executes. A
        # visible #back button therefore does not imply the history API exists.
        reader_frame.wait_for_function("() => typeof window.VoiceOfMLReaderStore?.put === 'function'")
        reader_frame.evaluate("""async (readerUrl) => VoiceOfMLReaderStore.put({
          url: 'https://huggingface.co/datasets/VoiceOfML/VOMEBOOK/resolve/main/second.txt',
          title: '第二本.txt', extension: 'txt', readerUrl, page: 1, pageCount: 0, lastReadAt: Date.now()
        })""", second_url)
        # The panel can open by itself after loading; open it idempotently
        # instead of toggling it closed again.
        reader_frame.wait_for_function("() => document.documentElement.dataset.readerPhase === 'ready'")
        if reader_frame.locator("#history").get_attribute("aria-expanded") != "true":
            reader_frame.locator("#history").click()
        reader_frame.wait_for_function("() => document.querySelector('#history-panel').classList.contains('is-open')")
        reader_frame.locator('.reader-panel-tabs button[data-panel="history"]').click()
        reader_frame.locator("#history-list .panel-item-main").filter(has_text="第二本.txt").click()
        second_id = self.page.evaluate("url => new URL(url).searchParams.get('id')", second_url)
        self.page.wait_for_function("id => new URL(location.href).searchParams.get('reader') === id", arg=second_id)
        self.assertEqual(self.page.evaluate("() => new URL(history.state.readerUrl).searchParams.get('title')"), "第二本.txt")
        self.page.frame_locator("iframe.reader-overlay").locator("#title").filter(has_text="第二本.txt").wait_for()
        self.page.frame_locator("iframe.reader-overlay").locator("#back").click()
        self.page.locator("iframe.reader-overlay").wait_for(state="detached")
        self.page.wait_for_function("expected => location.href === expected", arg=search_url)
        self.assertEqual(self.page.url, search_url)
        self.assertEqual(self.page_errors, [])

    def clear_server_delay(self, path):
        with self.server_state.lock:
            self.server_state.delays.pop(path, None)

    def test_path_filter_tree_owns_repository_filtering_without_separate_section(self):
        self.load()
        self.page.wait_for_function("STATE.dataLoaded === true", timeout=30000)
        self.page.locator("#settings-btn").click()
        result = self.page.evaluate("""async () => {
          repoList = Array.from({length: 13}, (_, i) => ({name: 'VoiceOfML/Repo-' + String(i).padStart(2, '0'), count: i + 1}));
          await renderFilters(routeRenderId);
          await new Promise(resolve => {
            const check = () => document.querySelectorAll('#filter-folder-tree .filter-folder-item[data-path^="Repo-"]').length === 13
              ? resolve() : setTimeout(check, 0);
            check();
          });
          const rows = Array.from(document.querySelectorAll('#filter-folder-tree > .filter-folder-item'));
          return {repoSection: document.querySelectorAll('#filter-repo-section, #filter-repo-list, #repo-filter-toggle, #repo-filter-cancel').length,
            treeRepoRows: rows.length,
            firstRepo: rows[0]?.dataset.repo,
            lastRepo: rows.at(-1)?.dataset.repo,
            rootRows: document.querySelectorAll('#filter-folder-tree .filter-folder-item[data-path=""]').length,
            sectionTitle: document.querySelector('#filter-folder-section .filter-title-leading > span')?.textContent,
            details: document.querySelectorAll('#right-sidebar details').length};
        }""")
        self.assertEqual(result, {'repoSection': 0, 'treeRepoRows': 13, 'firstRepo': 'Repo-12',
            'lastRepo': 'Repo-00', 'rootRows': 0, 'sectionTitle': '路径过滤', 'details': 0})
        checkbox = self.page.locator('#filter-folder-tree input[value="@Repo-00"]')
        checkbox.check()
        self.page.wait_for_function("STATE.filterRepos.includes('VoiceOfML/Repo-00') && STATE.filterFolderSubtrees.includes('@Repo-00')", timeout=10000)
        self.assertTrue(checkbox.is_checked())
        self.assertTrue(self.page.locator("#folder-filter-cancel").is_visible())
        self.page.locator("#folder-filter-cancel").click()
        self.page.wait_for_function("STATE.filterRepos.length === 0 && STATE.filterFolderSubtrees.length === 0", timeout=10000)
        self.assertFalse(checkbox.is_checked())
        self.assertTrue(self.page.locator("#folder-filter-cancel").is_hidden())
        self.assertEqual(self.page_errors, [])

    def test_legacy_repository_link_selects_repository_filter(self):
        self.load("#/VOMEBOOK?q=legacy&ext=txt")
        self.page.wait_for_function("STATE.dataLoaded === true && STATE.query === 'legacy' && STATE.browserRepo === 'VOMEBOOK'", timeout=30000)
        self.assertEqual(self.page.evaluate("STATE.mode"), "global")
        self.assertIsNone(self.page.evaluate("STATE.repo"))
        self.assertEqual(self.page.evaluate("STATE.browserRepo"), "VOMEBOOK")
        self.assertEqual(self.page.evaluate("STATE.browserRepoFull"), "VoiceOfML/VOMEBOOK")
        self.assertEqual(self.page.evaluate("STATE.filterRepos"), ["VoiceOfML/VOMEBOOK"])
        params = parse_qs(urlsplit(self.page.evaluate("location.href")).fragment.split("?", 1)[-1])
        self.assertEqual(params.get("repo"), ["VOMEBOOK"])
        self.assertEqual(params.get("view"), ["VOMEBOOK"])
        self.page.wait_for_function("document.querySelector('.sidebar-breadcrumb')?.textContent.includes('VOMEBOOK')", timeout=10000)
        self.assertNotIn("VOMEBOOK?", self.page.evaluate("location.hash"))
        self.page.locator("#settings-btn").click()
        checkbox = self.page.locator('#filter-folder-tree input[value="@VOMEBOOK"]')
        checkbox.wait_for(state="attached", timeout=10000)
        self.assertTrue(checkbox.is_checked())
        self.assertTrue(self.page.locator("#folder-filter-cancel").is_visible())
        self.assertEqual(self.page.evaluate("STATE.filterExtensions"), ["txt"])
        self.assertEqual(self.page_errors, [])

    def test_file_filter_tree_merges_repositories_and_loads_lazy_folders(self):
        self.load()
        self.page.wait_for_function("STATE.dataLoaded === true", timeout=30000)
        sidebar_bundles = []
        self.page.route("**/search/static/sidebar-static/**", lambda route: sidebar_bundles.append(route))
        self.page.evaluate("""() => {
          window.__localFilterTreeCalls = [];
          loadLocalFilterTree = async repo => {
            window.__localFilterTreeCalls.push(repo);
            return [{"name": "VOMEBOOK", "path": "", "count": 2, "hasDirectFiles": true, "hasChildren": true,
              "showSelfToggle": false, "children": [{"name": "docs", "path": "docs", "count": 1,
                "hasDirectFiles": true, "hasChildren": false, "showSelfToggle": false, "children": []}]}];
          };
        }""")
        self.page.locator("#settings-btn").click()
        repo_row = self.page.locator('#filter-folder-tree .filter-folder-item[data-path="VOMEBOOK"]')
        repo_row.wait_for(state="attached", timeout=10000)
        self.assertEqual(self.page.locator("#filter-folder-section .filter-title-leading > span").inner_text(), "路径过滤")
        self.assertEqual(self.page.locator('#filter-folder-tree .filter-folder-item[data-path=""]').count(), 0)
        self.assertEqual(self.page.locator("#filter-folder-tree .filter-folder-item").count(),
                         self.page.evaluate("STATE.folderTree.length"))
        self.assertTrue(self.page.evaluate("STATE.folderTree.every(node => node.isRepoNode && !node.isRoot)"))
        self.assertEqual(self.page.locator('#filter-folder-tree .filter-folder-item[data-path="docs"]').count(), 0)
        self.assertEqual(repo_row.get_attribute("data-repo"), "VOMEBOOK")
        repo_row.locator(".tree-toggle").click()
        child = self.page.locator('#filter-folder-tree .filter-folder-item[data-path="docs"]')
        child.wait_for(state="attached", timeout=10000)
        self.assertTrue(repo_row.locator(".folder-self-toggle").is_visible())
        self.assertEqual(child.get_attribute("data-repo"), "VOMEBOOK")
        self.assertEqual(child.locator("input").get_attribute("value"), "@VOMEBOOK/docs")
        self.page.evaluate("""() => {
          window.__folderSearchParams = [];
          const original = doSearchLocal;
          doSearchLocal = params => { window.__folderSearchParams.push(params); return original(params); };
        }""")
        child.locator("input").check()
        self.page.wait_for_function("STATE.filterFolderSubtrees.includes('@VOMEBOOK/docs') && STATE.filterRepos.includes('VoiceOfML/VOMEBOOK') && !STATE.isLoading && !DOM.folderFilterCancel.hidden", timeout=10000)
        self.assertEqual(sidebar_bundles, [])
        self.assertTrue(child.locator("input").is_checked())
        local_query = self.page.evaluate("window.__folderSearchParams.at(-1)")
        self.assertEqual(local_query["folderMatchMode"], "mixed")
        self.assertEqual(local_query["folderSubtrees"], ["docs"])
        self.assertEqual(local_query["folderSelfs"], [])
        self.assertEqual(local_query["folders"], ["docs"])
        self.assertEqual(local_query["repos"], ["VoiceOfML/VOMEBOOK"])
        body = self.page.evaluate("buildSearchApiBody(buildLocalSearchParams(1), false)")
        self.assertEqual(body["folder_match_mode"], "mixed")
        self.assertEqual(body["folder_subtrees"], ["docs"])
        self.assertEqual(body["folder_selfs"], [])
        self.assertEqual(body["folders"], ["docs"])
        self.assertEqual(body["repos"], ["VoiceOfML/VOMEBOOK"])
        self.page.locator("#folder-filter-cancel").click()
        self.page.wait_for_function("STATE.filterRepos.length === 0 && STATE.filterFolderSubtrees.length === 0 && STATE.filterFolderSelfs.length === 0", timeout=10000)
        self.assertTrue(self.page.locator("#folder-filter-cancel").is_hidden())
        self.assertFalse(child.locator("input").is_checked())
        repo_row.locator(".folder-self-toggle").click()
        self.page.wait_for_function("STATE.filterFolderSelfs.includes('@VOMEBOOK') && STATE.filterFolderSubtrees.length === 0 && STATE.filterRepos.includes('VoiceOfML/VOMEBOOK') && !STATE.isLoading", timeout=10000)
        root_body = self.page.evaluate("buildSearchApiBody(buildLocalSearchParams(1), false)")
        self.assertEqual(root_body["folder_match_mode"], "mixed")
        self.assertEqual(root_body["folder_selfs"], [""])
        self.assertEqual(root_body["folder_subtrees"], [])
        self.assertEqual(root_body["folders"], [""])
        self.assertEqual(root_body["repos"], ["VoiceOfML/VOMEBOOK"])
        self.assertEqual(self.page_errors, [])

    def test_route_application_refreshes_path_filter_selection_synchronously(self):
        self.load()
        self.page.wait_for_function("STATE.dataLoaded === true", timeout=30000)
        self.page.locator("#settings-btn").click()
        self.page.locator("#filter-folder-tree .filter-folder-item[data-repo]").first.wait_for(state="attached", timeout=10000)
        result = self.page.evaluate("""() => {
          const row = document.querySelector('#filter-folder-tree .filter-folder-item[data-repo]');
          const node = STATE.folderTree.find(item => item.repoShort === row.dataset.repo);
          const input = row.querySelector('input');
          const original = searchWithInitialFallback;
          searchWithInitialFallback = () => {};
          try {
            history.replaceState(null, '', '#/?repo=' + encodeURIComponent(node.repoFull));
            ROUTER.apply();
            const selected = {checked: input.checked, cancel: !DOM.folderFilterCancel.hidden, repos: STATE.filterRepos.slice()};
            history.replaceState(null, '', '#/?');
            ROUTER.apply();
            const cleared = {unchecked: !input.checked, hidden: DOM.folderFilterCancel.hidden, repos: STATE.filterRepos.slice()};
            return {path: node.path, repoFull: node.repoFull, selected, cleared};
          } finally { searchWithInitialFallback = original; }
        }""")
        self.assertEqual(result['selected'], {'checked': True, 'cancel': True, 'repos': [result['repoFull']]})
        self.assertEqual(result['cleared'], {'unchecked': True, 'hidden': True, 'repos': []})
        self.assertEqual(self.page_errors, [])

    def test_path_filter_tree_bulk_controls_update_lazy_branches(self):
        self.load()
        self.page.wait_for_function("STATE.dataLoaded === true", timeout=30000)
        self.page.evaluate("""() => {
          loadLocalFilterTree = async () => [{"name": "VOMEBOOK", "path": "", "count": 2,
            "hasDirectFiles": true, "hasChildren": true, "showSelfToggle": false,
            "children": [{"name": "docs", "path": "docs", "count": 1, "hasDirectFiles": true,
              "hasChildren": false, "showSelfToggle": false, "children": []}]}];
        }""")
        self.page.locator("#settings-btn").click()
        self.page.evaluate("""async () => {
          repoList = [{name: 'VoiceOfML/VOMEBOOK', count: 2}];
          await renderFilters(routeRenderId);
        }""")
        row = self.page.locator('#filter-folder-tree .filter-folder-item[data-repo="VOMEBOOK"]')
        row.wait_for(state="attached", timeout=10000)
        checkbox = row.locator('input')
        self.page.locator("#folder-deselect-all").click()
        self.page.wait_for_function("STATE.filterFolderSubtrees.join(',') === '@VOMEBOOK' && STATE.filterRepos.includes('VoiceOfML/VOMEBOOK') && !STATE.isLoading", timeout=10000)
        self.assertTrue(checkbox.is_checked())
        self.page.locator("#folder-deselect-all").click()
        self.page.wait_for_function("STATE.filterFolderSubtrees.length === 0 && STATE.filterRepos.length === 0 && !STATE.isLoading", timeout=10000)
        self.assertFalse(checkbox.is_checked())
        toggle = self.page.locator("#folder-toggle-all")
        self.assertEqual(toggle.inner_text(), "展开")
        toggle.click()
        child = self.page.locator('#filter-folder-tree .filter-folder-item[data-path="docs"]')
        child.wait_for(state="attached", timeout=10000)
        self.assertEqual(toggle.get_attribute("aria-expanded"), "true")
        self.assertEqual(toggle.inner_text(), "收起")
        toggle.click()
        self.page.wait_for_function("document.querySelector('#folder-toggle-all').getAttribute('aria-expanded') === 'false'", timeout=10000)
        self.assertEqual(toggle.inner_text(), "展开")
        self.assertEqual(child.count(), 0)
        self.assertEqual(self.page_errors, [])

    def test_lazy_path_filter_ignores_stale_failure_and_marks_expanded_loading_branch(self):
        self.load()
        self.page.wait_for_function("STATE.dataLoaded === true", timeout=30000)
        pending = []
        self.page.evaluate("loadLocalFilterTree = async () => []; catalog.loadStaticTree = async () => null")
        self.page.route("https://voiceofml-search.hf.space/api/folders/VOMEBOOK",
            lambda route: pending.append(route))
        self.page.locator("#settings-btn").click()
        self.page.evaluate("""async () => {
          repoList = [{name: 'VoiceOfML/VOMEBOOK', count: 2}];
          await renderFilters(routeRenderId);
        }""")
        repo_row = self.page.locator('#filter-folder-tree .filter-folder-item[data-repo="VOMEBOOK"]')
        repo_row.wait_for(state="attached", timeout=10000)
        toggle = repo_row.locator(".tree-toggle")
        toggle.click()
        deadline = time.time() + 5
        while len(pending) < 1 and time.time() < deadline:
            self.page.wait_for_timeout(20)
        self.assertIn("expanded", toggle.get_attribute("class") or "")
        toggle.click()
        toggle.click()
        while len(pending) < 2 and time.time() < deadline:
            self.page.wait_for_timeout(20)
        self.assertGreaterEqual(len(pending), 2)
        pending[1].fulfill(status=200, content_type="application/json", body=json.dumps([
            {"name": "VOMEBOOK", "path": "", "count": 2, "hasDirectFiles": True, "hasChildren": True,
             "children": [{"name": "docs", "path": "docs", "count": 1, "hasDirectFiles": True,
                           "hasChildren": False, "children": []}]}
        ]))
        child = self.page.locator('#filter-folder-tree .filter-folder-item[data-path="docs"]')
        child.wait_for(state="attached", timeout=10000)
        pending[0].abort()
        self.page.wait_for_timeout(100)
        self.assertEqual(child.count(), 1)
        self.assertNotIn("加载失败", self.page.locator("#filter-folder-tree").inner_text())
        self.assertEqual(self.page_errors, [])

    def test_at_prefixed_folder_paths_are_normalized_once(self):
        self.load()
        result = self.page.evaluate("""() => {
          const saved = {mode: STATE.mode, repo: STATE.repo, repoFull: STATE.repoFull,
            repos: STATE.filterRepos.slice(), folderRepos: STATE.folderFilterRepos.slice(),
            selfs: STATE.filterFolderSelfs.slice(), subtrees: STATE.filterFolderSubtrees.slice()};
          try {
            STATE.mode = 'global'; STATE.repo = null; STATE.repoFull = null;
            STATE.filterRepos = ['VoiceOfML/Test']; STATE.folderFilterRepos = ['VoiceOfML/Test'];
            STATE.filterFolderSelfs = ['@Test/@cache']; STATE.filterFolderSubtrees = ['@Test/@cache/sub'];
            const body = buildCurrentSearchBody(1);
            const direct = buildSearchApiBody({folderMatchMode: 'mixed', folders: ['@Test/@cache'],
              folderSelfs: ['@Test/@cache'], folderSubtrees: ['@Test/@cache/sub']});
            const query = {query: '', mode: 'global', repos: ['VoiceOfML/Test'], extensions: [],
              folders: {self: ['@Test/@cache'], subtree: ['@Test/@cache/sub']}, minSize: null, maxSize: null,
              sort: 'relevance', searchFolders: true, exact: false, page: 1, pageSize: 100};
            const position = buildSearchApiBody(buildPositionPageParams(query, 1), false, true);
            return {
              body: {folders: body.folders, selfs: body.folder_selfs, subtrees: body.folder_subtrees},
              direct: {folders: direct.folders, selfs: direct.folder_selfs, subtrees: direct.folder_subtrees},
              position: {folders: position.folders, selfs: position.folder_selfs, subtrees: position.folder_subtrees},
            };
          } finally { Object.assign(STATE, saved); }
        }""")
        self.assertEqual(result['body'], {'folders': ['@cache', '@cache/sub'], 'selfs': ['@cache'], 'subtrees': ['@cache/sub']})
        self.assertEqual(result['direct'], {'folders': ['@cache'], 'selfs': ['@cache'], 'subtrees': ['@cache/sub']})
        self.assertEqual(result['position'], {'folders': ['@cache', '@cache/sub'], 'selfs': ['@cache'], 'subtrees': ['@cache/sub']})
        self.assertEqual(self.page_errors, [])

    def test_result_path_filters_right_sidebar_without_changing_left_viewer(self):
        self.load()
        self.page.wait_for_function("STATE.dataLoaded === true && !STATE.isLoading", timeout=30000)
        self.page.route("https://voiceofml-search.hf.space/api/folders/VOMEBOOK/contents**",
            lambda route: route.fulfill(status=200, content_type="application/json",
                body=json.dumps({"folders": [], "files": [{"name": "inside.txt", "ext": "txt", "size": 1}]})))
        self.page.evaluate("ROUTER.navigate('repo', 'VOMEBOOK', 'docs')")
        self.page.wait_for_function("STATE.browserRepo === 'VOMEBOOK' && STATE.browserPath === 'docs'", timeout=10000)
        viewer_params = lambda: parse_qs(urlsplit(self.page.evaluate("location.href")).fragment.split("?", 1)[-1])
        self.assertEqual(viewer_params().get("view"), ["VOMEBOOK"])
        self.assertEqual(viewer_params().get("view_path"), ["docs"])
        path_link = self.page.locator("#results-list .result-item .path-folder").first
        path_link.wait_for(state="visible", timeout=10000)
        path_link.click()
        self.page.wait_for_function("STATE.filterRepos.includes('VoiceOfML/VOMEBOOK') && STATE.filterFolderSubtrees.includes('@VOMEBOOK') && !STATE.isLoading", timeout=10000)
        self.assertEqual(self.page.evaluate("STATE.browserRepo"), "VOMEBOOK")
        self.assertEqual(self.page.evaluate("STATE.browserPath"), "docs")
        self.assertEqual(viewer_params().get("view"), ["VOMEBOOK"])
        self.assertEqual(viewer_params().get("view_path"), ["docs"])
        self.assertFalse(self.page.locator("#folder-filter-cancel").is_hidden())
        self.assertTrue(self.page.locator('#filter-folder-tree input[value="@VOMEBOOK"]').is_checked())
        self.page.locator("#settings-btn").click()
        repo_tag = self.page.locator("#results-list .result-item .result-repo-tag").first
        repo_tag.wait_for(state="visible", timeout=10000)
        repo_tag.click()
        self.page.wait_for_function("STATE.filterRepos.includes('VoiceOfML/VOMEBOOK') && STATE.filterFolderSubtrees.join(',') === '@VOMEBOOK' && !STATE.isLoading", timeout=10000)
        self.assertTrue(self.page.locator('#filter-folder-tree input[value="@VOMEBOOK"]').is_checked())
        self.assertEqual(self.page.evaluate("STATE.browserRepo"), "VOMEBOOK")
        self.assertEqual(self.page.evaluate("STATE.browserPath"), "docs")
        self.assertEqual(viewer_params().get("view"), ["VOMEBOOK"])
        self.assertEqual(viewer_params().get("view_path"), ["docs"])
        self.assertEqual(self.page_errors, [])

    def test_viewer_navigation_persists_position_in_url_across_reload(self):
        self.load()
        self.page.wait_for_function("STATE.dataLoaded === true", timeout=30000)
        self.page.route("https://voiceofml-search.hf.space/api/folders/VOMEBOOK/contents?path=docs",
            lambda route: route.fulfill(status=200, content_type="application/json",
                body=json.dumps({"folders": [], "files": [{"name": "inside.txt", "ext": "txt", "size": 1}]})))
        self.page.evaluate("ROUTER.navigate('repo', 'VOMEBOOK', 'docs')")
        self.page.wait_for_function("STATE.browserRepo === 'VOMEBOOK' && STATE.browserPath === 'docs'", timeout=10000)
        self.assertIn("view=VOMEBOOK", self.page.evaluate("location.hash"))
        self.assertIn("view_path=docs", self.page.evaluate("location.hash"))
        self.page.reload(wait_until="domcontentloaded")
        self.page.locator("#search-input").wait_for(state="visible")
        self.page.wait_for_function("STATE.dataLoaded === true && STATE.browserRepo === 'VOMEBOOK' && STATE.browserPath === 'docs'", timeout=30000)
        self.assertEqual(self.page.locator("#sidebar-title").inner_text(), "文件查看")
        self.assertIn("根目录", self.page.locator(".sidebar-breadcrumb").inner_text())
        self.assertIn("VOMEBOOK", self.page.locator(".sidebar-breadcrumb").inner_text())
        self.assertIn("docs", self.page.locator(".sidebar-breadcrumb").inner_text())
        self.assertIn("view_path=docs", self.page.evaluate("location.hash"))
        self.assertEqual(self.page_errors, [])

    def test_indexeddb_restores_last_search_but_explicit_url_wins(self):
        self.load("#/?q=持久搜索&ext=pdf&filters=1")
        self.page.wait_for_function("() => STATE.query === '持久搜索' && STATE.filterExtensions.includes('pdf')")
        self.page.wait_for_function("""async () => {
          const db = await searchSession.openSearchSessionDB();
          const tx = db.transaction('session', 'readonly');
          const request = tx.objectStore('session').get('last-search');
          const saved = await new Promise((resolve, reject) => { request.onsuccess = () => resolve(request.result); request.onerror = reject; });
          db.close();
          return saved && saved.url.includes(encodeURIComponent('持久搜索'));
        }""")
        self.page.close()
        self.page = self.context.new_page()
        self.page.on("pageerror", lambda error: self.page_errors.append(str(error)))
        self.install_routes(self.page)
        self.load()
        self.page.wait_for_function("() => STATE.query === '持久搜索' && STATE.filterExtensions.includes('pdf') && STATE.rightSidebarOpen")
        self.page.goto(self.origin + "/search/#/?q=显式搜索&ext=txt", wait_until="domcontentloaded")
        self.page.locator("#search-input").wait_for(state="visible")
        self.page.wait_for_function("() => STATE.query === '显式搜索' && STATE.filterExtensions.length === 1 && STATE.filterExtensions[0] === 'txt'")
        self.assertEqual(self.page_errors, [])


    def test_file_filter_toggle_all_expands_and_collapses_lazy_repositories(self):
        self.load()
        self.page.wait_for_function("STATE.dataLoaded === true && STATE.folderTree && STATE.folderTree.length > 0", timeout=30000)
        self.page.evaluate("""() => {
          window.__localFilterTreeCalls = [];
          loadLocalFilterTree = async repo => {
            window.__localFilterTreeCalls.push(repo);
            const short = String(repo).split('/').pop();
            return [{"name": short, "path": "", "count": 2, "hasDirectFiles": true, "hasChildren": true,
              "showSelfToggle": false, "children": [{"name": "docs", "path": "docs", "count": 1,
                "hasDirectFiles": true, "hasChildren": false, "showSelfToggle": false, "children": []}]}];
          };
        }""")
        self.page.locator("#settings-btn").click()
        self.page.wait_for_function("!document.querySelector('#folder-toggle-all').closest('[inert]')", timeout=5000)
        initial = self.page.evaluate("STATE.folderTree.length")
        self.page.wait_for_function("!document.querySelector('#folder-toggle-all').disabled", timeout=5000)
        toggle = self.page.locator("#folder-toggle-all")
        self.assertEqual((toggle.inner_text(), toggle.get_attribute("aria-expanded")), ("展开", "false"))
        toggle.click()
        self.page.wait_for_function("n => STATE.folderTree.every(node => !node.lazy && node.children.length === 1) && document.querySelectorAll('#filter-folder-tree .filter-folder-item').length === n * 2", arg=initial, timeout=10000)
        self.assertEqual((toggle.inner_text(), toggle.get_attribute("aria-expanded")), ("收起", "true"))
        self.assertEqual(self.page.locator('#filter-folder-tree .filter-folder-item[data-path="docs"]').count(), initial)
        self.assertNotIn("加载中", self.page.locator("#filter-folder-tree").inner_text())
        self.assertGreaterEqual(self.page.evaluate("window.__localFilterTreeCalls.length"), initial)
        toggle.click()
        self.page.wait_for_function("n => document.querySelectorAll('#filter-folder-tree .filter-folder-item').length === n", arg=initial, timeout=5000)
        self.assertEqual((toggle.inner_text(), toggle.get_attribute("aria-expanded")), ("展开", "false"))
        self.assertEqual(self.page.locator("#filter-folder-tree .filter-folder-item").count(), initial)
        self.assertEqual(self.page.locator("#filter-folder-tree .tree-children").first.evaluate("el => getComputedStyle(el).display"), "none")
        self.assertEqual(self.page_errors, [])

    def test_loaded_local_corpus_navigates_sidebar_without_waiting_for_sidebar_payloads(self):
        self.load()
        self.page.wait_for_function("STATE.dataLoaded === true", timeout=30000)
        held = []
        self.page.route("**/search/data/sidebar/repos/VOMEBOOK.json*", lambda route: held.append(route))
        self.page.route("**/search/static/sidebar-static/VOMEBOOK/**", lambda route: held.append(route))
        self.page.evaluate("ROUTER.navigate('repo', 'VOMEBOOK', '')")
        self.page.wait_for_function("STATE.browserRepo === 'VOMEBOOK' && STATE.browserPath === '' && !document.querySelector('.browser-list .sidebar-loading')", timeout=10000)
        folder = self.page.evaluate("""async () => {
          const root = await getFolderContents(STATE.browserRepoFull, '');
          return (root.folders && root.folders[0] && root.folders[0].path) || '';
        }""")
        self.assertTrue(folder)
        self.page.evaluate("path => ROUTER.navigate('repo', STATE.browserRepo, path)", folder)
        self.page.wait_for_function("path => STATE.browserPath === path && !document.querySelector('.browser-list .sidebar-loading')", arg=folder, timeout=10000)
        self.assertGreater(self.page.locator(".browser-list .browser-item").count(), 0)
        self.assertEqual(held, [])
        self.assertEqual(self.page_errors, [])

    def test_sidebar_file_opens_reader_with_prepared_source_metadata(self):
        self.load()
        self.page.wait_for_function("STATE.dataLoaded === true", timeout=30000)
        self.page.route("**/api/reader-content**", lambda route: route.fulfill(
            content_type="text/plain", body="侧边栏阅读器正文"))
        self.page.route("**/api/folders/Test/contents?path=docs", lambda route: route.fulfill(
            status=200, content_type="application/json", body=json.dumps({
                "folders": [], "files": [{"name": "back", "ext": "txt", "size": 1}],
                "current_path": ""}, ensure_ascii=False)))
        self.page.evaluate("STATE.useLocalMode = false; ROUTER.navigate('repo', 'Test', 'docs')")
        book = self.page.get_by_role("button", name="打开阅读器：back.txt", exact=True)
        book.wait_for(timeout=10000)
        book.click()
        reader = self.page.frame_locator("iframe.reader-overlay")
        reader.locator(".reader-text").wait_for(timeout=10000)
        self.assertIn("侧边栏阅读器正文", reader.locator(".reader-text").inner_text())
        self.assertEqual(self.page_errors, [])

    def test_opening_path_filter_does_not_prefetch_repository_tree_payloads(self):
        self.load()
        self.page.wait_for_function("STATE.dataLoaded === true", timeout=30000)
        held = []
        self.page.route("**/search/data/sidebar/repos/*.json", lambda route: held.append(route))
        self.page.route("**/search/static/sidebar-static/**", lambda route: held.append(route))
        self.page.locator("#settings-btn").click()
        self.page.locator('#filter-folder-tree .filter-folder-item[data-repo]').first.wait_for(state="attached", timeout=10000)
        self.page.wait_for_timeout(100)
        self.assertEqual(held, [])
        self.assertEqual(self.page_errors, [])

    def test_immediate_repository_filter_uses_static_repository_page(self):
        self.server_state.delays["/search/data/search_data.json.gz"] = 5
        try:
            self.load()
            self.page.locator("#settings-btn").click()
            checkbox = self.page.locator('#filter-folder-tree input[value="@Omnibus"]')
            checkbox.wait_for(state="attached", timeout=10000)
            checkbox.check()
            self.page.wait_for_function("STATE.filterRepos.includes('VoiceOfML/Omnibus') && !STATE.isLoading && STATE.total === 127", timeout=5000)
            self.assertFalse(self.page.evaluate("STATE.dataLoaded"))
            self.assertEqual(self.page.evaluate("STATE._resultBackend"), None)
            self.assertEqual(self.page.evaluate("STATE.results.length"), 100)
            self.assertGreater(self.page.locator("#results-list .result-item").count(), 0)
            self.assertEqual(self.page.evaluate("STATE.results[0]?.Repo"), "VoiceOfML/Omnibus")
            params = parse_qs(urlsplit(self.page.evaluate("location.href")).fragment.split("?", 1)[-1])
            self.assertEqual(params.get("repo"), ["Omnibus"])
            self.assertEqual(self.page_errors, [])
        finally:
            self.clear_server_delay("/search/data/search_data.json.gz")

if __name__ == "__main__":
    unittest.main(verbosity=2)
