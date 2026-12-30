"""Focused browser checks for reader CSS, independent of format-engine suites."""

import io
import os
import unittest
import urllib.parse
from PIL import Image

from tests.support.browser_support import local_server
from tests.performance.test_reader_performance import STORE_SCRIPT, PlaywrightError, sync_playwright
from tests.performance import test_reader_performance as support
from tests.support.reader_native_fixture import install as install_native_djvu


@unittest.skipIf(sync_playwright is None, "install requirements-test.txt for reader style tests")
class ReaderStyleTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = local_server()
        cls.origin, _ = cls.server.__enter__()
        cls.addClassCleanup(cls.server.__exit__, None, None, None)
        cls.playwright = sync_playwright().start()
        cls.addClassCleanup(cls.playwright.stop)
        try:
            cls.browser = getattr(cls.playwright, os.environ.get("READER_STYLE_BROWSER", "chromium")).launch(headless=True)
        except PlaywrightError as error:
            raise unittest.SkipTest(str(error))
        cls.addClassCleanup(cls.browser.close)

    def setUp(self):
        context = self.browser.new_context(viewport={"width": 1440, "height": 900})
        self.addCleanup(context.close)
        self.page = context.new_page()
        self.page.add_init_script("localStorage.setItem('theme', 'dark')")
        self.page.route("**/static/reader/core/reader-store.js", lambda route: route.fulfill(
            content_type="text/javascript", body=STORE_SCRIPT
        ))
        self.page.route("**/api/reader-content**", lambda route: route.fulfill(
            content_type="text/plain", body="Reader style fixture\n" * 80
        ))
        source = urllib.parse.quote(
            "https://huggingface.co/datasets/VoiceOfML/Test/resolve/main/style.txt", safe=""
        )
        self.page.goto(
            f"{self.origin}/search/static/reader.html?url={source}&ext=txt&title=Style&path=Test",
            wait_until="domcontentloaded",
        )
        self.page.wait_for_function("() => document.documentElement.dataset.readerPhase === 'ready'")

    def settle(self):
        self.page.wait_for_function("""() =>
            !document.documentElement.classList.contains('theme-transition') &&
            !document.getAnimations().some(animation => animation.playState === 'running')
        """)

    def test_reader_entrance_and_panel_fades_respect_reduced_motion(self):
        self.page.wait_for_function("() => document.documentElement.classList.contains('reader-shell-revealed')")
        state = self.page.evaluate("""() => ({
            shell: document.documentElement.classList.contains('reader-shell-revealed'),
            toolbar: getComputedStyle(document.querySelector('.reader-toolbar')).animationName,
            contentReady: document.querySelector('#content').classList.contains('reader-content-ready'),
            viewport: getComputedStyle(document.querySelector('#viewport')).animationName,
        })""")
        self.assertEqual(state, { 'shell': True, 'toolbar': 'reader-fade-in',
                                  'contentReady': True, 'viewport': 'reader-fade-in' })
        self.assertEqual(self.page.evaluate("""() => {
            const node = document.createElement('div');
            node.className = 'reader-loading-indicator';
            document.querySelector('#content').append(node);
            const name = getComputedStyle(node).animationName;
            node.remove();
            return name;
        }"""), 'reader-fade-in')
        self.page.locator('#history').click()
        self.assertEqual(self.page.locator('#toc-panel').evaluate(
            "e => getComputedStyle(e).animationName"), 'reader-fade-in')
        self.page.locator('#bookmarks-tab').click()
        self.assertEqual(self.page.locator('#bookmarks-panel').evaluate(
            "e => getComputedStyle(e).animationName"), 'reader-fade-in')
        self.page.emulate_media(reduced_motion="reduce")
        for selector in ('.reader-toolbar', '#viewport', '#bookmarks-panel'):
            duration = self.page.locator(selector).evaluate(
                "e => getComputedStyle(e).animationDuration")
            self.assertEqual(duration, '0s', selector)

    def test_default_paper_follows_theme_and_mobile_prose_scales_with_zoom(self):
        viewport = self.page.locator('#viewport')
        text = self.page.locator('.reader-text').first
        self.assertEqual(text.evaluate('e=>getComputedStyle(e).fontSize'), '17px')
        self.page.set_viewport_size({'width':390,'height':740})
        self.assertEqual(text.evaluate('e=>getComputedStyle(e).fontSize'), '14px')
        self.page.locator('#history').click()
        self.page.wait_for_function("() => document.querySelector('#history-panel').classList.contains('is-open')")
        self.page.locator('#zoom-toggle').click()
        self.page.wait_for_function("() => !document.querySelector('#zoom-popover').hidden")
        self.page.locator('#zoom').fill('150')
        self.page.locator('#zoom').dispatch_event('change')
        self.assertEqual(text.evaluate('e=>getComputedStyle(e).fontSize'), '21px')
        dark = viewport.evaluate('e=>getComputedStyle(e).backgroundColor')
        self.assertEqual(dark, 'rgb(32, 34, 36)')
        self.assertEqual(viewport.evaluate('e=>getComputedStyle(e).backgroundImage'), 'none')
        self.assert_contrast('.reader-text')
        self.page.locator('#theme-toggle').click()
        self.settle()
        light = viewport.evaluate('e=>getComputedStyle(e).backgroundColor')
        self.assertEqual(light, 'rgb(247, 243, 235)')
        self.assertEqual(viewport.evaluate('e=>getComputedStyle(e).backgroundImage'), 'none')
        self.assert_contrast('.reader-text')
        for media in ({'contrast':'more'}, {'contrast':'no-preference','forced_colors':'active'}):
            self.page.emulate_media(**media)
            self.assertNotEqual(viewport.evaluate('e=>getComputedStyle(e).backgroundColor'), light)
        self.page.emulate_media(contrast='no-preference', forced_colors='none')
        for mode, markup, surface in (
            ('markdown','<article class="reader-markdown">Markdown</article>','#viewport'),
            ('epub-chapters','<div class="epub-frame"><article class="reader-markdown">Chapter</article></div>','.epub-frame'),
        ):
            with self.subTest(mode=mode):
                self.page.locator('#content').evaluate('''(e,[mode,markup])=>{
                  e.dataset.mode=mode;e.innerHTML=markup;
                }''', [mode,markup])
                self.assertEqual(self.page.locator(surface).evaluate('e=>getComputedStyle(e).backgroundColor'), light)
                self.assertEqual(self.page.locator('#content article').evaluate('e=>getComputedStyle(e).fontSize'), '21px')
        self.page.locator('#content').evaluate('''e => {
          e.dataset.mode = 'html';
          e.innerHTML = '<div class="html-frame"></div>';
        }''')
        self.assertEqual(viewport.evaluate('e=>getComputedStyle(e).backgroundColor'), light)
        self.assertEqual(self.page.locator('.html-frame').evaluate('e=>getComputedStyle(e).backgroundColor'), light)
        for mode in ('pdf','pdf-pages','image','video'):
            self.page.locator('#content').evaluate('(e,mode)=>e.dataset.mode=mode', mode)
            self.assertEqual(viewport.evaluate('e=>getComputedStyle(e).backgroundColor'), 'rgb(233, 236, 239)', mode)
        self.page.locator('#content').evaluate('''e => {
          e.className = 'reader-content reader-content--spreadsheet';
          e.dataset.mode = 'html';
          e.innerHTML = '<div class="html-frame spreadsheet-html-frame"></div>';
        }''')
        self.assertEqual(viewport.evaluate('e=>getComputedStyle(e).backgroundColor'), 'rgb(233, 236, 239)', 'html-spreadsheet')
        self.assertEqual(self.page.locator('.html-frame').evaluate('e=>getComputedStyle(e).backgroundColor'), 'rgb(255, 255, 255)', 'html-spreadsheet')

    def test_back_and_download_icons_have_stable_browser_independent_geometry(self):
        self.page.evaluate("""() => {
          document.querySelector('.page-controls').hidden = false;
          document.querySelector('.zoom-controls').hidden = false;
        }""")
        for theme in ("dark", "light"):
            self.page.evaluate("theme => document.documentElement.dataset.theme = theme", theme)
            for width in (1100, 390, 320):
                self.page.set_viewport_size({"width": width, "height": 900})
                for selector in ("#back", "#download"):
                    with self.subTest(theme=theme, width=width, selector=selector):
                        button = self.page.locator(selector)
                        geometry = button.evaluate("""button => {
                          const icon = button.querySelector('svg');
                          if (!icon) return null;
                          const b = button.getBoundingClientRect(), i = icon.getBoundingClientRect();
                          const toolbar = button.closest('header').getBoundingClientRect();
                          const style = getComputedStyle(button);
                          return {width: b.width, height: b.height, iconWidth: i.width, iconHeight: i.height,
                            dx: i.x + i.width / 2 - b.x - b.width / 2,
                            dy: i.y + i.height / 2 - b.y - b.height / 2,
                            fits: b.left >= 0 && b.right <= innerWidth && b.top >= toolbar.top && b.bottom <= toolbar.bottom,
                            padding: style.padding, appearance: style.appearance,
                            stroke: getComputedStyle(icon).stroke, color: style.color,
                            hiddenIcon: icon.getAttribute('aria-hidden'), focusable: icon.getAttribute('focusable')};
                        }""")
                        self.assertIsNotNone(geometry)
                        self.assertEqual((geometry["width"], geometry["height"]), (32, 32) if width > 600 else (26, 30))
                        self.assertEqual((geometry["iconWidth"], geometry["iconHeight"]), (18, 18))
                        self.assertAlmostEqual(geometry["dx"], 0, delta=0.5)
                        self.assertAlmostEqual(geometry["dy"], 0, delta=0.5)
                        self.assertTrue(geometry["fits"], geometry)
                        self.assertEqual((geometry["padding"], geometry["appearance"]), ("0px", "none"))
                        self.assertEqual(geometry["stroke"], geometry["color"])
                        self.assertEqual((geometry["hiddenIcon"], geometry["focusable"]), ("true", "false"))
                        self.assertTrue(button.get_attribute("title"))
                        self.assertTrue(button.get_attribute("aria-label"))
                        before = button.bounding_box()
                        button.hover()
                        button.focus()
                        self.assertEqual(button.bounding_box(), before)
                        self.assertEqual(button.evaluate("e => getComputedStyle(e).outlineStyle"), "solid")

    def assert_contrast(self, selector):
        result = self.page.locator(selector).first.evaluate("""element => {
            const rgb = value => value.match(/[\\d.]+/g).map(Number);
            const luminance = color => rgb(color).slice(0, 3).reduce((sum, value, index) => {
                const channel = value / 255;
                return sum + [0.2126, 0.7152, 0.0722][index] *
                    (channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);
            }, 0);
            const foreground = getComputedStyle(element).color;
            let background = getComputedStyle(element).backgroundColor;
            for (let parent = element.parentElement; rgb(background)[3] === 0 && parent;
                 parent = parent.parentElement) background = getComputedStyle(parent).backgroundColor;
            const a = luminance(foreground), b = luminance(background);
            return {foreground, background, ratio: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)};
        }""")
        self.assertGreaterEqual(result["ratio"], 4.5, (selector, result))

    def test_close_icons_use_centered_svg_and_align_with_icon_buttons(self):
        self.page.locator('#history').click()
        self.page.wait_for_function("() => document.querySelector('#history-panel')?.classList.contains('is-open')")
        self.settle()
        result = self.page.evaluate("""() => {
          const center = (element) => {
            const rect = element.getBoundingClientRect();
            return {x: rect.x + rect.width / 2, y: rect.y + rect.height / 2, width: rect.width, height: rect.height};
          };
          const measure = (button, icon) => {
            if (!button || !icon) return null;
            const b = center(button), i = center(icon);
            return {text: button.textContent.trim(), dx: Math.abs(i.x - b.x), dy: Math.abs(i.y - b.y), width: i.width, height: i.height};
          };
          const historyClose = document.querySelector('#history-close');
          const history = measure(historyClose, historyClose?.querySelector('svg.close-icon'));
          const themeCenter = center(document.querySelector('#theme-toggle'));
          history.headerCenterDeltaY = Math.abs(center(historyClose).y - themeCenter.y);
          const speechPanel = document.querySelector('#speech-panel');
          const wasHidden = speechPanel.hidden;
          speechPanel.hidden = false;
          const stop = document.querySelector('#speech-stop');
          const collapse = document.querySelector('#speech-collapse');
          const speech = measure(stop, stop?.querySelector('svg.close-icon'));
          speech.iconButtonCenterY = center(stop).y;
          speech.collapseCenterY = center(collapse).y;
          speechPanel.hidden = wasHidden;
          const view = document.querySelector('#full-search-view');
          const clear = document.querySelector('#full-search-clear');
          const viewHidden = view?.hidden;
          const clearHidden = clear?.hidden;
          if (view) view.hidden = false;
          if (clear) clear.hidden = false;
          const fullSearch = measure(clear, clear?.querySelector('svg.close-icon'));
          if (view) view.hidden = viewHidden;
          if (clear) clear.hidden = clearHidden;
          const literalXButtons = [...document.querySelectorAll('button')].filter(button => button.textContent.trim() === '×').length;
          const pageControls = [...document.querySelectorAll('.page-controls, .zoom-controls')];
          const priorHidden = pageControls.map(element => element.hidden);
          pageControls.forEach(element => { element.hidden = false; });
          const toolbarIcons = ['#back', '#page-prev', '#page-next', '#zoom-out', '#zoom-in', '#download', '#history'].map(selector => {
            const button = document.querySelector(selector);
            const icon = button?.querySelector('svg');
            const b = center(button), i = icon ? center(icon) : null;
            return {selector, text: button?.textContent.trim(), hasIcon: !!icon,
              dx: i ? Math.abs(i.x - b.x) : null, dy: i ? Math.abs(i.y - b.y) : null,
              width: i?.width ?? 0, height: i?.height ?? 0};
          });
          pageControls.forEach((element, index) => { element.hidden = priorHidden[index]; });
          return {history, speech, fullSearch, literalXButtons, toolbarIcons};
        }""")
        for key in ('history', 'speech', 'fullSearch'):
            with self.subTest(button=key):
                item = result[key]
                self.assertIsNotNone(item, result)
                self.assertEqual(item['text'], '')
                self.assertLessEqual(item['dx'], 0.5)
                self.assertLessEqual(item['dy'], 0.5)
                self.assertAlmostEqual(item['width'], 18, delta=0.5)
                self.assertAlmostEqual(item['height'], 18, delta=0.5)
        self.assertLessEqual(abs(result['speech']['iconButtonCenterY'] - result['speech']['collapseCenterY']), 0.5)
        self.assertLessEqual(result['history']['headerCenterDeltaY'], 0.5)
        self.assertEqual(result['literalXButtons'], 0)
        for item in result['toolbarIcons']:
            with self.subTest(toolbar=item['selector']):
                self.assertEqual(item['text'], '')
                self.assertTrue(item['hasIcon'])
                self.assertLessEqual(item['dx'], 0.5)
                self.assertLessEqual(item['dy'], 0.5)
                self.assertAlmostEqual(item['width'], 18, delta=0.5)
                self.assertAlmostEqual(item['height'], 18, delta=0.5)

    def test_search_result_uses_full_width_five_line_excerpt(self):
        self.page.locator("#history").click()
        self.page.locator("#full-search-toggle").click()
        self.page.locator("#full-search-input").fill("Reader")
        row = self.page.locator(".full-search-result").first
        row.wait_for()
        page_input = self.page.locator("#full-search-page")
        page_input.wait_for()
        before = page_input.bounding_box()
        self.assertEqual(page_input.evaluate("e => getComputedStyle(e).borderTopColor"), "rgba(0, 0, 0, 0)")
        page_input.click()
        self.assertEqual(page_input.evaluate("e => getComputedStyle(e).outlineStyle"), "solid")
        self.assertEqual(page_input.bounding_box()["width"], before["width"])
        page_input.press("Tab")
        self.assertEqual(page_input.evaluate("e => getComputedStyle(e).outlineStyle"), "none")
        for width in (1440, 390, 320):
            self.page.set_viewport_size({"width": width, "height": 900})
            for rank in ("1.", "123456."):
                with self.subTest(width=width, rank=rank):
                    metrics = row.evaluate("""(row, rank) => {
                      const number = row.querySelector('.full-search-rank');
                      const location = row.querySelector('.full-search-location');
                      const snippet = row.querySelector('.full-search-snippet');
                      number.textContent = rank;
                      location.textContent = 'Chapter location '.repeat(12);
                      snippet.textContent = 'Reader excerpt '.repeat(100);
                      const n = number.getBoundingClientRect(), l = location.getBoundingClientRect();
                      const s = snippet.getBoundingClientRect(), r = row.getBoundingClientRect();
                      return {gap: l.left - n.right, indent: s.left - n.left,
                        right: s.right - l.right, below: s.top >= l.bottom,
                        lines: s.height / parseFloat(getComputedStyle(snippet).lineHeight),
                        overflow: row.scrollWidth > row.clientWidth,
                        fits: r.right <= innerWidth};
                    }""", rank)
                    self.assertAlmostEqual(metrics["gap"], 4, delta=1)
                    self.assertAlmostEqual(metrics["indent"], 0, delta=1)
                    self.assertAlmostEqual(metrics["right"], 0, delta=1)
                    self.assertAlmostEqual(metrics["lines"], 5, delta=0.1)
                    self.assertTrue(metrics["below"] and metrics["fits"], metrics)
                    self.assertFalse(metrics["overflow"], metrics)

    def test_light_contrast_after_theme_transition(self):
        self.page.locator("#history").click()
        self.page.locator("#theme-toggle").click()
        self.settle()
        self.page.locator("#full-search-toggle").click()
        self.page.locator("#full-search-input").fill("Reader")
        self.page.locator(".full-search-result").first.wait_for()
        for selector in ("#full-search-input", ".full-search-status", ".full-search-location",
                         ".full-search-snippet", "#full-search-toggle", "#reader-path"):
            self.assert_contrast(selector)
        self.page.locator("#reader-path").hover()
        self.assert_contrast("#reader-path")
        # Exercise document surfaces without loading external conversion engines.
        self.page.locator("#content").evaluate("""content => content.insertAdjacentHTML('beforeend', `
            <div class="reader-error">Failed to load</div>
            <div class="epub-frame"><article class="reader-markdown">Chapter text</article></div>
            <article class="reader-markdown"><a href="#test">Document link</a></article>`)
        """)
        for selector in (".reader-error", ".epub-frame .reader-markdown", ".reader-markdown a"):
            self.assert_contrast(selector)

    def test_pdf_page_surface_follows_dark_theme_without_touching_text_layer(self):
        self.page.route("**/api/reader-content**", lambda route: route.fulfill(
            content_type="application/pdf", body=support.minimal_pdf()
        ))
        source = urllib.parse.quote(
            "https://huggingface.co/datasets/VoiceOfML/Test/resolve/main/theme.pdf", safe=""
        )
        self.page.goto(
            f"{self.origin}/search/static/reader.html?url={source}&ext=pdf&title=Theme PDF",
            wait_until="domcontentloaded",
        )
        self.page.wait_for_function("() => document.documentElement.dataset.readerPhase === 'ready'")
        canvas = self.page.locator('.reader-content[data-mode="pdf"] .reader-page canvas').first
        self.page.locator('.reader-page canvas.ready').first.wait_for()
        self.page.wait_for_function("() => document.querySelector('.reader-page')?.dataset.textReady === '1'")
        self.page.locator('.reader-page').first.evaluate("node => window.__themePage = node")
        text_layer = self.page.locator('.reader-pdf-text').first
        self.assertEqual(text_layer.evaluate("e => getComputedStyle(e).filter"), "none")
        self.assertEqual(canvas.evaluate("e => getComputedStyle(e).filter"), "none")
        self.page.locator("#history").click()
        self.page.locator("#page-invert-toggle").click()
        for theme in ('light', 'dark'):
            self.page.locator("#theme-toggle").click()
            self.settle()
            self.assertEqual(canvas.evaluate("e => getComputedStyle(e).filter"), 'invert(0.9) hue-rotate(180deg)')
        self.page.locator("#history").click()
        for width in (1100, 390):
            self.page.set_viewport_size({"width": width, "height": 844})
            self.page.locator('.reader-pdf-text-run').first.evaluate("node => {const range=document.createRange(); range.selectNodeContents(node); getSelection().removeAllRanges(); getSelection().addRange(range);}")
            selected = self.page.evaluate("getSelection().toString()")
            self.assertEqual(selected, 'Reader PDF')
            original_pixels = canvas.evaluate("c => c.toDataURL()")
            for theme in ("dark", "light", "dark"):
                self.page.evaluate("theme => {document.documentElement.dataset.theme = theme; document.documentElement.dataset.pageInverted = String(theme === 'dark');}", theme)
                self.settle()
                bounds = self.page.locator('.reader-page').first.bounding_box()
                png = Image.open(io.BytesIO(self.page.screenshot())).convert("RGB")
                pixel = png.getpixel((round(bounds['x'] + bounds['width'] * .85), round(bounds['y'] + 30)))
                self.assertTrue(max(pixel) < 50 if theme == "dark" else min(pixel) > 240, (theme, pixel))
                self.assertEqual(canvas.evaluate("c => c.toDataURL()"), original_pixels)
                self.assertTrue(self.page.evaluate("document.querySelector('.reader-page') === __themePage"))
                self.assertEqual(self.page.evaluate("getSelection().toString()"), selected)
        self.page.evaluate("getSelection().removeAllRanges()")
        self.page.locator('#history').click()
        self.page.locator('#full-search-toggle').click()
        self.page.locator('#full-search-input').fill('Reader')
        self.page.wait_for_function("() => document.querySelector('#full-search-status').textContent === '1 个结果'")
        mark = self.page.locator('.reader-page mark.full-search-highlight').first
        self.assertEqual(mark.text_content(), 'Reader')
        self.assertEqual(mark.evaluate("e => getComputedStyle(e).filter"), 'none')
        self.assertNotEqual(mark.evaluate("e => getComputedStyle(e).backgroundColor"), 'rgba(0, 0, 0, 0)')
        self.page.locator('#content').evaluate("node => node.dataset.mode = 'image-pages'")
        self.assertEqual(self.page.locator('.reader-page canvas').first.evaluate("e => getComputedStyle(e).filter"), 'none')

    def test_pdf_page_djvu_canvas_inverts_without_affecting_original_images(self):
        state = install_native_djvu(self.page, self.origin, prefix='/search')
        self.page.goto(state['url'])
        canvas = self.page.locator('.reader-page canvas.ready').first
        canvas.wait_for()
        original = canvas.evaluate('c => c.toDataURL()')
        self.assertEqual(canvas.evaluate('e => getComputedStyle(e).filter'), 'none')
        self.page.locator('#history').click()
        self.page.locator('#page-invert-toggle').click()
        self.page.locator('#history').click()
        for width in (1100, 390):
            self.page.set_viewport_size({'width': width, 'height': 844})
            for theme in ('dark', 'light', 'dark'):
                self.page.evaluate("theme => {document.documentElement.dataset.theme = theme; document.documentElement.dataset.pageInverted = String(theme === 'dark');}", theme)
                self.settle()
                bounds = canvas.bounding_box()
                png = Image.open(io.BytesIO(self.page.screenshot())).convert('RGB')
                pixel = png.getpixel((round(bounds['x'] + bounds['width'] * .8), round(bounds['y'] + 30)))
                self.assertTrue(max(pixel) < 50 if theme == 'dark' else min(pixel) > 240, (theme, pixel))
                self.assertEqual(canvas.evaluate('c => c.toDataURL()'), original)
        self.assertEqual(self.page.locator('.reader-page img').count(), 0)
        self.page.route('**/api/reader-content?**', lambda route: route.fulfill(
            content_type='image/webp', body=support.IMAGE_FIXTURES['webp'][1],
            headers={'Access-Control-Allow-Origin': '*'}))
        source = urllib.parse.quote('https://huggingface.co/datasets/VoiceOfML/Test/resolve/main/style.webp', safe='')
        self.page.goto(f'{self.origin}/search/static/reader.html?url={source}&ext=webp')
        image = self.page.locator('img.reader-image')
        image.wait_for()
        self.page.evaluate("document.documentElement.dataset.pageInverted='true'")
        self.assertEqual(image.evaluate('e => getComputedStyle(e).filter'), 'none')

    def test_page_inversion_remembers_explicit_choice_and_fits_sidebar(self):
        self.page.route('**/api/reader-content**', lambda route: route.fulfill(
            content_type='application/pdf', body=support.minimal_pdf()))
        source = urllib.parse.quote('https://huggingface.co/datasets/VoiceOfML/Test/resolve/main/inversion.pdf', safe='')
        self.page.goto(f'{self.origin}/static/reader.html?url={source}&ext=pdf')
        self.page.locator('.reader-page canvas.ready').first.wait_for()
        button = self.page.locator('#page-invert-toggle')
        self.assertEqual(button.get_attribute('aria-pressed'), 'false')
        self.assertEqual(button.text_content(), '页面反色')
        self.page.locator('#history').click()
        button.click()
        self.assertEqual(button.text_content(), '关闭页面反色')
        self.assertEqual(self.page.evaluate("localStorage.getItem('reader-page-inversion')"), 'true')
        for width in (1100, 390, 320):
            self.page.set_viewport_size(dict(width=width, height=844))
            self.page.locator('#full-search-toggle').click()
            self.settle()
            metrics = self.page.locator('#history-panel > header').evaluate('''header => {
              const buttons = [...header.querySelectorAll('button')].filter(node => !node.hidden && node.getClientRects().length > 0);
              const bounds = header.getBoundingClientRect();
              const boxes = buttons.map(node => node.getBoundingClientRect());
              return {ids: buttons.map(node => node.id), fits: boxes.every(rect => rect.left >= bounds.left && rect.right <= bounds.right),
                gaps: boxes.slice(1).map((rect, index) => rect.left - boxes[index].right), overflow: header.scrollWidth > header.clientWidth};
            }''')
            expected = (['zoom-toggle', 'full-search-toggle', 'page-invert-toggle',
                         'theme-toggle', 'history-close'] if width <= 600 else
                        ['full-search-toggle', 'page-invert-toggle', 'theme-toggle', 'history-close'])
            self.assertEqual(metrics['ids'], expected)
            self.assertTrue(metrics['fits'], metrics)
            self.assertFalse(metrics['overflow'], metrics)
            self.assertTrue(all(gap >= 0 for gap in metrics['gaps']), metrics)
        self.page.reload()
        self.page.locator('.reader-page canvas.ready').first.wait_for()
        self.assertEqual(button.get_attribute('aria-pressed'), 'true')
        self.assertEqual(button.text_content(), '关闭页面反色')
        self.page.locator('#history').click()
        self.page.locator('#theme-toggle').click()
        self.settle()
        self.assert_contrast('#page-invert-toggle')
        self.assertEqual(self.page.locator('canvas.ready').first.evaluate('e => getComputedStyle(e).filter'), 'invert(0.9) hue-rotate(180deg)')
        button.click()
        self.page.reload()
        self.page.locator('.reader-page canvas.ready').first.wait_for()
        self.assertEqual(button.get_attribute('aria-pressed'), 'false')
        self.assertEqual(self.page.locator('canvas.ready').first.evaluate('e => getComputedStyle(e).filter'), 'none')

    def test_converted_xhtml_chapter_theme_preserves_svg_and_layout(self):
        source = ("https://voiceofml-search.hf.space/api/reader-bucket-resource?path=chapters/ebook/epub/"
                  + "a" * 64 + "/1234567890abcdef/chapter-manifest.json")
        xhtml = """<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Theme</title></head>
          <body><p id="chapter-text" style="color:black; background-color:white">Chapter text</p>
          <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16">
            <rect width="16" height="16" style="color:red" fill="currentColor"/>
          </svg></body></html>"""
        manifest = {"version": 1, "kind": "epub-chapters", "chapters": [
            {"index": 1, "path": "chapters/chapter-0001.xhtml", "bytes": len(xhtml.encode("utf-8"))}
        ]}
        self.page.route("**/api/reader-bucket-resource**", lambda route: route.fulfill(json=manifest)
                        if "chapter-manifest.json" in route.request.url else route.fulfill(
                            content_type="application/xhtml+xml", body=xhtml,
                            headers={"Access-Control-Allow-Origin": "*"}))
        params = urllib.parse.urlencode(dict(url=source, ext="epub-chapters", title="Theme"))
        self.page.goto(f"{self.origin}/search/static/reader.html?{params}")
        self.page.wait_for_function("() => document.documentElement.dataset.readerPhase === 'ready'")

        chapter = self.page.locator('#content[data-mode="epub-chapters"] .reader-epub-chapter')
        text = chapter.locator("#chapter-text")
        svg = chapter.locator("svg")
        for node in (chapter, text, svg):
            node.wait_for()
        initial = [node.bounding_box() for node in (chapter, text, svg)]
        for step, theme in enumerate(("dark", "light", "dark")):
            with self.subTest(step=step, theme=theme):
                if step:
                    self.page.locator("#history").click()
                    self.page.locator("#theme-toggle").click()
                    self.page.locator("#history-close").click()
                    self.page.locator("#history-panel").wait_for(state="hidden")
                self.settle()
                self.assertEqual(self.page.locator("html").get_attribute("data-theme"), theme)
                colors = text.evaluate("e => [getComputedStyle(e).color, getComputedStyle(e).backgroundColor]")
                self.assertEqual(colors, ["rgb(236, 239, 241)", "rgba(0, 0, 0, 0)"] if theme == "dark"
                                 else ["rgb(0, 0, 0)", "rgb(255, 255, 255)"])
                self.assertEqual(svg.locator("rect").evaluate("e => getComputedStyle(e).fill"), "rgb(255, 0, 0)")
                self.assertEqual(svg.evaluate("e => getComputedStyle(e).filter"), "none")
                self.assertEqual([node.bounding_box() for node in (chapter, text, svg)], initial)

    def test_numeric_controls_keep_keyboard_focus_without_default_outline_in_both_themes(self):
        self.page.locator(".page-controls").evaluate("element => element.hidden = false")
        for theme in ("dark", "light"):
            self.page.locator("html").evaluate("(element, theme) => element.dataset.theme = theme", theme)
            self.page.keyboard.press("Tab")
            for selector in ("#page-number", "#zoom"):
                control = self.page.locator(selector)
                control.focus()
                self.assertEqual(control.evaluate("""element => [
                    element.matches(':focus-visible'), getComputedStyle(element).outlineStyle,
                    getComputedStyle(element.closest('.compact-input')).outlineStyle
                ]"""), [True, "none", "none"])

    def test_short_dialog_scrolls_to_actions_and_retains_editor_grid(self):
        self.page.set_viewport_size({"width": 390, "height": 240})
        self.page.locator("#bookmark-ribbon").click()
        dialog = self.page.locator("#bookmark-popover")
        self.page.locator("#bookmark-excerpt-input").evaluate("element => element.style.height = '500px'")
        metrics = dialog.evaluate("""element => ({
            bottom: element.getBoundingClientRect().bottom,
            overflow: getComputedStyle(element).overflowY,
            scrollable: element.scrollHeight > element.clientHeight,
            editor: getComputedStyle(element.querySelector('.bookmark-edit-fields')).display
        })""")
        self.assertLessEqual(metrics["bottom"], 230)
        self.assertEqual(metrics["overflow"], "auto")
        self.assertTrue(metrics["scrollable"])
        self.assertEqual(metrics["editor"], "grid")
        cancel = self.page.locator("#bookmark-cancel")
        cancel.scroll_into_view_if_needed()
        rect = cancel.bounding_box()
        self.assertGreaterEqual(rect["y"], 78)
        self.assertLessEqual(rect["y"] + rect["height"], 230)
        cancel.click()
        self.assertTrue(dialog.is_hidden())

    def test_video_follows_toolbar_across_breakpoint_and_resize(self):
        for width, height in ((390, 844), (390, 360), (600, 500), (601, 500), (1440, 900)):
            with self.subTest(width=width, height=height):
                self.page.set_viewport_size({"width": width, "height": height})
                for mode in ("video",):
                    metrics = self.page.locator("#content").evaluate("""(content, mode) => {
                        content.dataset.mode = mode;
                        content.innerHTML = mode === 'video' ? '<video class="reader-video"></video>' : '';
                        const toolbar = document.querySelector('.reader-toolbar').getBoundingClientRect();
                        const style = getComputedStyle(content);
                        return {toolbar: toolbar.height, height: parseFloat(style.height),
                            minHeight: parseFloat(style.minHeight), padding: style.padding,
                            video: content.firstChild?.getBoundingClientRect().height};
                    }""", mode)
                    expected_toolbar = 36 if width <= 600 else 44
                    self.assertEqual(metrics["toolbar"], expected_toolbar)
                    self.assertAlmostEqual(metrics["height"], height - expected_toolbar, delta=1)
                    self.assertEqual(metrics["padding"], "0px")
                    self.assertAlmostEqual(metrics["video"], height - expected_toolbar, delta=1)

    def test_mobile_folder_action_and_title_follow_breakpoint(self):
        self.page.emulate_media(reduced_motion='reduce')
        for width, height in ((320, 568), (390, 844), (600, 500), (601, 500)):
            with self.subTest(width=width, height=height):
                self.page.set_viewport_size({'width': width, 'height': height})
                self.assertEqual(self.page.locator('.reader-toolbar').bounding_box()['height'], 36 if width <= 600 else 44)
                self.assertTrue(self.page.locator('#reader-path').is_visible())
                self.assertTrue(self.page.locator('#title').is_visible())
                if width <= 600:
                    self.assertEqual(self.page.locator('#title').evaluate('e=>getComputedStyle(e).fontSize'), '12px')
                    self.assertEqual(self.page.locator('#reader-path').evaluate('e=>getComputedStyle(e).fontSize'), '10px')
                self.assertEqual(self.page.locator('#reader-panel-location').count(), 0)
                self.assertEqual(self.page.locator('#reader-panel-path').count(), 0)
                self.page.locator('#history').click()
                self.page.wait_for_function("()=>document.querySelector('#history').getAttribute('aria-expanded') === 'true'")
                self.assertEqual(self.page.locator('#reader-location-toggle').count(), 0)
                if width <= 600:
                    header=self.page.locator('#history-panel > header')
                    self.page.evaluate("()=>document.querySelector('#page-invert-toggle').hidden=false")
                    for search_open in (False,True):
                        if search_open: self.page.locator('#full-search-toggle').click()
                        buttons=header.locator('button:visible')
                        boxes=[buttons.nth(i).bounding_box() for i in range(buttons.count())]
                        self.assertTrue(all(boxes[i]['x']+boxes[i]['width']<=boxes[i+1]['x']+.5 for i in range(len(boxes)-1)),boxes)
                        self.assertLessEqual(boxes[-1]['x']+boxes[-1]['width'],width)
                self.page.locator('#history-close').click()
                self.page.wait_for_function("()=>document.querySelector('#history').getAttribute('aria-expanded') === 'false'")
                self.assertTrue(self.page.locator('#history-panel').is_hidden())
                self.page.evaluate("()=>document.querySelector('#page-invert-toggle').hidden=true")

    def test_mobile_title_and_controls_fit_all_formats(self):
        self.page.emulate_media(reduced_motion='reduce')
        actions = self.page.locator('.reader-actions')
        actions.locator('[data-speech-toggle]').wait_for()
        self.page.evaluate("""() => {
          document.querySelector('#title').textContent = '标题很长的书名'.repeat(15);
          const path = document.querySelector('#reader-path');
          path.textContent = 'Test/一级目录/二级目录/' + '很长的路径'.repeat(12);
          path.hidden = false;
          document.querySelector('#page-total').textContent = '/ 12345';
        }""")
        cases = [(width, pagination, zoom) for width in (320, 390, 600)
                 for pagination, zoom in ((False, False), (False, True), (True, True))]
        for width, pagination, zoom in [*cases, (280, True, True)]:
            with self.subTest(width=width, pagination=pagination, zoom=zoom):
                self.page.set_viewport_size({'width': width, 'height': 700})
                self.page.wait_for_function(
                    "() => document.querySelector('.page-controls').parentElement.classList.contains('reader-progress-row')"
                    " && !!document.querySelector('.zoom-controls').closest('#zoom-popover')"
                )
                self.page.evaluate('''([pagination, zoom]) => {
                  document.querySelector('.page-controls').hidden = !pagination;
                  document.querySelector('.zoom-controls').hidden = !zoom;
                }''', [pagination, zoom])
                layout = self.page.evaluate('''() => {
                  const rect = node => node.getBoundingClientRect().toJSON();
                  const actions = document.querySelector('.reader-actions');
                  const toolbar = actions.closest('header');
                  const title = document.querySelector('#title');
                  const path = document.querySelector('#reader-path');
                  const zoomToggle = document.querySelector('#zoom-toggle');
                  return {
                    toolbar: rect(toolbar), back: rect(document.querySelector('#back')),
                    heading: rect(title.parentElement), menu: rect(document.querySelector('#history')),
                    strip: rect(actions), stripScroll: [actions.scrollWidth, actions.clientWidth],
                    children: [...actions.querySelectorAll('button, input, a')]
                      .filter(node => node.getClientRects().length)
                      .map(node => node.id ? '#' + node.id : '[data-speech-toggle]'),
                    title: {visible: !!title.getClientRects().length, font: getComputedStyle(title).fontSize,
                      overflow: getComputedStyle(title).textOverflow, clipped: title.scrollWidth > title.clientWidth,
                      box: rect(title)},
                    path: {visible: !!path.getClientRects().length, font: getComputedStyle(path).fontSize,
                      overflow: getComputedStyle(path).textOverflow, clipped: path.scrollWidth > path.clientWidth,
                      box: rect(path)},
                    titlePath: title.parentElement === path.parentElement,
                    pageParent: document.querySelector('.page-controls').parentElement.className,
                    zoomParent: document.querySelector('.zoom-controls').closest('#zoom-popover') ? 'zoom-popover' : '',
                    zoomToggleVisible: !!zoomToggle.getClientRects().length,
                    zoomToggleText: zoomToggle.textContent.trim(),
                  };
                }''')
                toolbar, strip = layout['toolbar'], layout['strip']
                self.assertEqual(toolbar['height'], 36)
                self.assertEqual(toolbar['width'], width)
                self.assertTrue(layout['title']['visible'])
                self.assertTrue(layout['path']['visible'])
                self.assertEqual(layout['title']['font'], '12px')
                self.assertEqual(layout['path']['font'], '10px')
                self.assertEqual(layout['title']['overflow'], 'ellipsis')
                self.assertEqual(layout['path']['overflow'], 'ellipsis')
                self.assertTrue(layout['title']['clipped'])
                self.assertTrue(layout['path']['clipped'])
                self.assertTrue(layout['titlePath'])
                self.assertLessEqual(layout['title']['box']['right'], layout['heading']['right'] + 0.5)
                self.assertLessEqual(layout['path']['box']['right'], layout['heading']['right'] + 0.5)
                self.assertGreaterEqual(layout['back']['left'], toolbar['left'])
                self.assertGreaterEqual(layout['heading']['left'], layout['back']['right'] - 0.5)
                self.assertLessEqual(layout['heading']['right'], strip['left'] + 0.5)
                self.assertLessEqual(strip['right'], layout['menu']['left'] + 0.5)
                self.assertLessEqual(layout['menu']['right'], toolbar['right'])
                self.assertLessEqual(layout['stripScroll'][0], layout['stripScroll'][1] + 0.5)
                self.assertNotIn('#page-prev', layout['children'])
                self.assertNotIn('#zoom-out', layout['children'])
                self.assertIn('#download', layout['children'])
                self.assertEqual(layout['children'][-1], '#download')
                for box in (layout['back'], layout['heading'], strip, layout['menu']):
                    self.assertGreaterEqual(box['top'], toolbar['top'] - 0.5)
                    self.assertLessEqual(box['bottom'], toolbar['bottom'] + 0.5)
                self.assertIn('reader-progress-row', layout['pageParent'])
                self.assertEqual(layout['zoomParent'], 'zoom-popover')
                self.assertEqual(layout['zoomToggleText'], '缩放')

                self.page.locator('#history').evaluate("b => { if (b.getAttribute('aria-expanded') !== 'true') b.click(); }")
                self.page.wait_for_function("() => !document.querySelector('#history-panel').hidden")
                controls = self.page.evaluate('''() => {
                  const rect = node => node.getBoundingClientRect().toJSON();
                  const header = document.querySelector('#history-panel > header');
                  const row = document.querySelector('.reader-progress-row');
                  const visible = node => !!node?.getClientRects().length;
                  const inside = (box, bounds) => box.left >= bounds.left - 0.5 && box.right <= bounds.right + 0.5 &&
                    box.top >= bounds.top - 0.5 && box.bottom <= bounds.bottom + 0.5;
                  const headerBox = rect(header);
                  const rowBox = rect(row);
                  const title = document.querySelector('#reader-panel-title');
                  const zoomToggle = document.querySelector('#zoom-toggle');
                  const popover = document.querySelector('#zoom-popover');
                  const zoom = document.querySelector('.zoom-controls');
                  const range = document.querySelector('.reader-progress-range');
                  return {
                    header: headerBox, headerScroll: [header.scrollWidth, header.clientWidth],
                    title: {visible: visible(title), text: title.textContent.trim(), box: rect(title), inside: inside(rect(title), headerBox)},
                    headerFits: [...header.children].filter(node => node.id !== 'zoom-popover')
                      .every(node => !visible(node) || inside(rect(node), headerBox)),
                    zoomToggle: {visible: visible(zoomToggle), text: zoomToggle.textContent.trim(),
                      expanded: zoomToggle.getAttribute('aria-expanded'), box: rect(zoomToggle),
                      inside: !visible(zoomToggle) || inside(rect(zoomToggle), headerBox)},
                    popoverHidden: popover.hidden,
                    zoomParent: zoom.parentElement.id,
                    row: rowBox, rowDisplay: getComputedStyle(row).display,
                    rowScroll: [row.scrollWidth, row.clientWidth],
                    rowFits: [...row.querySelectorAll('.page-controls, .reader-progress-range, .reader-progress-percent, .reader-progress-undo, .reader-chapter-prev, .reader-chapter-next')]
                      .every(node => !visible(node) || inside(rect(node), rowBox)),
                    pagePrev: visible(document.querySelector('#page-prev')),
                    pageNumber: visible(document.querySelector('#page-number')),
                    pageNext: visible(document.querySelector('#page-next')),
                    pageGroup: visible(document.querySelector('.page-controls')),
                    range: visible(range),
                    rangeWidth: range.getBoundingClientRect().width,
                    rowWidth: row.getBoundingClientRect().width,
                    zoomButtons: ['#zoom-out', '#zoom', '#zoom-in'].map(id => visible(document.querySelector(id))),
                  };
                }''')
                self.assertTrue(controls['title']['visible'])
                self.assertEqual(controls['title']['text'], '阅读选项')
                self.assertTrue(controls['title']['inside'])
                self.assertLessEqual(controls['headerScroll'][0], controls['headerScroll'][1] + 1)
                self.assertTrue(controls['headerFits'])
                self.assertEqual(controls['zoomToggle']['text'], '缩放')
                self.assertEqual(controls['zoomToggle']['visible'], zoom)
                self.assertTrue(controls['zoomToggle']['inside'])
                self.assertEqual(controls['zoomToggle']['expanded'], 'false')
                self.assertTrue(controls['popoverHidden'])
                self.assertEqual(controls['zoomParent'], 'zoom-popover')
                self.assertEqual(controls['rowDisplay'], 'flex')
                self.assertLessEqual(controls['rowScroll'][0], controls['rowScroll'][1] + 1)
                self.assertTrue(controls['rowFits'])
                self.assertTrue(controls['range'])
                self.assertGreater(controls['rangeWidth'], controls['rowWidth'] * 0.35)
                self.assertEqual([controls['pagePrev'], controls['pageNumber'], controls['pageNext'], controls['pageGroup']],
                                 [False] * 4)
                self.assertEqual(controls['zoomButtons'], [False, False, False])
                if zoom:
                    self.page.locator('#zoom-toggle').click()
                    self.page.wait_for_function("() => !document.querySelector('#zoom-popover').hidden")
                    opened = self.page.evaluate('''() => {
                      const rect = node => node.getBoundingClientRect().toJSON();
                      const panel = rect(document.querySelector('#history-panel'));
                      const popover = rect(document.querySelector('#zoom-popover'));
                      const visible = node => !!node?.getClientRects().length;
                      return {
                        hidden: document.querySelector('#zoom-popover').hidden,
                        expanded: document.querySelector('#zoom-toggle').getAttribute('aria-expanded'),
                        parentId: document.querySelector('.zoom-controls').parentElement.id,
                        buttons: ['#zoom-out', '#zoom', '#zoom-in'].map(id => visible(document.querySelector(id))),
                        fits: popover.left >= panel.left - 0.5 && popover.right <= panel.right + 0.5 &&
                          popover.top >= panel.top - 0.5 && popover.bottom <= panel.bottom + 0.5,
                      };
                    }''')
                    self.assertFalse(opened['hidden'])
                    self.assertEqual(opened['expanded'], 'true')
                    self.assertEqual(opened['parentId'], 'zoom-popover')
                    self.assertEqual(opened['buttons'], [True, True, True])
                    self.assertTrue(opened['fits'])
                    self.page.locator('#zoom-out').focus()
                    self.assertEqual(self.page.evaluate('() => document.activeElement.id'), 'zoom-out')
                    self.page.keyboard.press('Escape')
                    self.page.wait_for_function("() => document.querySelector('#zoom-popover').hidden")
                    self.assertEqual(self.page.locator('#zoom-toggle').get_attribute('aria-expanded'), 'false')
                    self.assertEqual(self.page.evaluate('() => document.activeElement.id'), 'zoom-toggle')
                else:
                    self.assertFalse(self.page.locator('#zoom-popover').evaluate('node => !node.hidden'))
                    self.assertEqual(controls['zoomButtons'], [False, False, False])
                    self.page.locator('.reader-progress-range').focus()
                    self.assertTrue(self.page.evaluate(
                        "() => document.activeElement.classList.contains('reader-progress-range')"))
                self.page.locator('#history-close').click()
                self.page.wait_for_function("() => document.querySelector('#history-panel').hidden")

        self.page.set_viewport_size({'width': 700, 'height': 700})
        self.page.wait_for_function("() => document.querySelector('.page-controls').parentElement.classList.contains('reader-actions')")
        desktop = self.page.evaluate('''() => ({
          pageParent: document.querySelector('.page-controls').parentElement.className,
          zoomParent: document.querySelector('.zoom-controls').parentElement.className,
          panelTitleDisplay: getComputedStyle(document.querySelector('#reader-panel-title')).display,
          zoomToggleDisplay: getComputedStyle(document.querySelector('#zoom-toggle')).display,
          popoverDisplay: getComputedStyle(document.querySelector('#zoom-popover')).display,
          titleFont: getComputedStyle(document.querySelector('#title')).fontSize,
          pathFont: getComputedStyle(document.querySelector('#reader-path')).fontSize,
        })''')
        self.assertIn('reader-actions', desktop['pageParent'])
        self.assertIn('reader-actions', desktop['zoomParent'])
        self.assertNotEqual(desktop['panelTitleDisplay'], 'none')
        self.assertEqual(desktop['zoomToggleDisplay'], 'none')
        self.assertEqual(desktop['popoverDisplay'], 'none')
        self.assertEqual(desktop['titleFont'], '14px')
        self.assertEqual(desktop['pathFont'], '12px')

    def test_mobile_overflowing_toolbar_supports_touch_swipe(self):
        context = self.browser.new_context(viewport={'width': 280, 'height': 700}, is_mobile=True, has_touch=True)
        try:
            page = context.new_page()
            page.emulate_media(reduced_motion='reduce')
            page.route('**/api/reader-content**', lambda route: route.fulfill(content_type='text/plain', body='Readable text'))
            source = urllib.parse.quote('https://huggingface.co/datasets/VoiceOfML/Test/resolve/main/touch.txt', safe='')
            base = self.page.url.split('?', 1)[0]
            page.goto(f'{base}?url={source}&ext=txt&title=Touch&path=Test/Touch', wait_until='domcontentloaded')
            page.wait_for_function("() => document.documentElement.dataset.readerPhase === 'ready'")
            page.evaluate("""() => {
              document.querySelector('.page-controls').hidden = false;
              document.querySelector('.zoom-controls').hidden = false;
            }""")
            initial = page.evaluate("""() => {
              const actions = document.querySelector('.reader-actions'), toolbar = document.querySelector('.reader-toolbar');
              const pageControls = document.querySelector('.page-controls'), zoomControls = document.querySelector('.zoom-controls');
              const zoomToggle = document.querySelector('#zoom-toggle');
              return {
                actionsScroll: [actions.scrollWidth, actions.clientWidth],
                toolbarWidth: toolbar.getBoundingClientRect().width,
                controlsParent: [pageControls.parentElement.className, zoomControls.parentElement.id,
                  zoomToggle.textContent.trim(), !!zoomToggle.getClientRects().length],
                titleVisible: !!document.querySelector('#title').getClientRects().length,
                pathVisible: !!document.querySelector('#reader-path').getClientRects().length,
              };
            }""")
            self.assertLessEqual(initial['actionsScroll'][0], initial['actionsScroll'][1] + 0.5)
            self.assertEqual(initial['toolbarWidth'], 280)
            self.assertIn('reader-progress-row', initial['controlsParent'][0])
            self.assertEqual(initial['controlsParent'][1:], ['zoom-popover', '缩放', False])
            self.assertTrue(initial['titleVisible'])
            self.assertTrue(initial['pathVisible'])
            page.locator('#history').evaluate('b => b.click()')
            page.wait_for_function("() => !document.querySelector('#history-panel').hidden")
            panel = page.evaluate("""() => {
              const aside = document.querySelector('#history-panel'), header = aside.querySelector('header');
              const row = document.querySelector('.reader-progress-row');
              const title = document.querySelector('#reader-panel-title');
              const zoomToggle = document.querySelector('#zoom-toggle');
              const range = document.querySelector('.reader-progress-range');
              const r = node => node.getBoundingClientRect().toJSON();
              const visible = node => !!node?.getClientRects().length;
              const inside = (box, bounds) => box.left >= bounds.left - 0.5 && box.right <= bounds.right + 0.5 &&
                box.top >= bounds.top - 0.5 && box.bottom <= bounds.bottom + 0.5;
              const p = r(aside), h = r(header), rw = r(row);
              return {
                panel: p, header: h, row: rw, title: r(title),
                titleVisible: visible(title),
                zoomToggle: {text: zoomToggle.textContent.trim(), visible: visible(zoomToggle),
                  inside: !visible(zoomToggle) || inside(r(zoomToggle), h)},
                headerFits: [...header.children].filter(node => node.id !== 'zoom-popover')
                  .every(node => !visible(node) || inside(r(node), h)),
                headerScroll: [header.scrollWidth, header.clientWidth],
                rowFits: inside(rw, p), scroll: [row.scrollWidth, row.clientWidth],
                pageVisible: visible(document.querySelector('.page-controls')),
                rangeVisible: visible(range), rangeWidth: range.getBoundingClientRect().width,
                popoverHidden: document.querySelector('#zoom-popover').hidden,
              };
            }""")
            self.assertTrue(panel['titleVisible'])
            self.assertEqual(panel['zoomToggle'], {'text': '缩放', 'visible': True, 'inside': True})
            self.assertTrue(panel['headerFits'])
            self.assertLessEqual(panel['headerScroll'][0], panel['headerScroll'][1] + 0.5)
            self.assertTrue(panel['rowFits'])
            self.assertLessEqual(panel['scroll'][0], panel['scroll'][1] + 0.5)
            self.assertFalse(panel['pageVisible'])
            self.assertTrue(panel['rangeVisible'])
            self.assertGreater(panel['rangeWidth'], 70)
            self.assertTrue(panel['popoverHidden'])
            page.locator('#zoom-toggle').click()
            page.wait_for_function("() => !document.querySelector('#zoom-popover').hidden")
            opened = page.evaluate("""() => {
              const aside = document.querySelector('#history-panel'), popover = document.querySelector('#zoom-popover');
              const p = aside.getBoundingClientRect(), z = popover.getBoundingClientRect();
              const visible = node => !!node?.getClientRects().length;
              return {
                fits: z.left >= p.left - 1 && z.right <= p.right + 1 && z.top >= p.top - 1 && z.bottom <= p.bottom + 1,
                buttons: ['#zoom-out', '#zoom', '#zoom-in'].map(id => visible(document.querySelector(id))),
                expanded: document.querySelector('#zoom-toggle').getAttribute('aria-expanded'),
              };
            }""")
            self.assertTrue(opened['fits'])
            self.assertEqual(opened['buttons'], [True, True, True])
            self.assertEqual(opened['expanded'], 'true')
            page.keyboard.press('Escape')
            page.wait_for_function("() => document.querySelector('#zoom-popover').hidden")
            page.locator('#history-close').click()
            page.wait_for_function("() => document.querySelector('#history-panel').hidden")
            page.set_viewport_size({'width': 700, 'height': 700})
            page.wait_for_function("() => document.querySelector('.page-controls').parentElement.classList.contains('reader-actions')")
            desktop = page.evaluate("""() => ({
              pageClass: document.querySelector('.page-controls').parentElement.className,
              zoomClass: document.querySelector('.zoom-controls').parentElement.className,
              titleDisplay: getComputedStyle(document.querySelector('#reader-panel-title')).display,
              zoomToggleDisplay: getComputedStyle(document.querySelector('#zoom-toggle')).display,
            })""")
            self.assertIn('reader-actions', desktop['pageClass'])
            self.assertIn('reader-actions', desktop['zoomClass'])
            self.assertNotEqual(desktop['titleDisplay'], 'none')
            self.assertEqual(desktop['zoomToggleDisplay'], 'none')
            page.set_viewport_size({'width': 280, 'height': 700})
            page.wait_for_function(
                "() => document.querySelector('.page-controls').parentElement.classList.contains('reader-progress-row')"
                " && !!document.querySelector('.zoom-controls').closest('#zoom-popover')"
                " && document.querySelector('#zoom-toggle').textContent.trim() === '缩放'"
            )
        finally:
            context.close()

    def test_mobile_page_controls_merge_with_progress_with_and_without_toc(self):
        base = self.page.url.split('?', 1)[0]
        def open_case(context, ext, body, label):
            page = context.new_page()
            page.emulate_media(reduced_motion='reduce')
            page.route('**/api/reader-content**', lambda route: route.fulfill(
                content_type='text/plain' if ext == 'txt' else 'text/markdown', body=body))
            source = urllib.parse.quote(
                f'https://huggingface.co/datasets/VoiceOfML/Test/resolve/main/{label}.{ext}', safe='')
            page.goto(f'{base}?url={source}&ext={ext}&title={label}&path=Test/{label}', wait_until='domcontentloaded')
            page.wait_for_function("() => document.documentElement.dataset.readerPhase === 'ready'")
            page.evaluate("""() => {
              document.querySelector('.page-controls').hidden = false;
              document.querySelector('#page-total').textContent = '/ 120';
              const input = document.querySelector('#page-number'); input.value = '12'; input.setAttribute('max', '120');
            }""")
            page.locator('#history').evaluate('b => b.click()')
            page.wait_for_function("() => document.querySelector('#history-panel').classList.contains('is-open')")
            page.wait_for_function("() => !document.querySelector('#history-panel').getAnimations().some(a => a.playState === 'running')")
            return page

        context1 = self.browser.new_context(viewport={'width': 390, 'height': 844}, is_mobile=True, has_touch=True)
        try:
            page = open_case(context1, 'txt', '普通正文内容\n' * 20, 'plain')
            without = page.evaluate("""() => {
              const tools = document.querySelector('.reader-progress-tools');
              const row = document.querySelector('.reader-progress-row');
              const range = document.querySelector('.reader-progress-range');
              const percent = document.querySelector('.reader-progress-percent');
              return {
                tabText: document.querySelector('#toc-tab').textContent.trim(),
                tabVisible: !!document.querySelector('#toc-tab').getClientRects().length,
                titleVisible: !!document.querySelector('#reader-panel-title').getClientRects().length,
                toolsParent: tools.parentElement.id,
                noToc: tools.classList.contains('reader-no-toc'),
                summaryVisible: !!document.querySelector('.reader-progress-summary-value').getClientRects().length,
                rowDisplay: getComputedStyle(row).display,
                rowScroll: [row.scrollWidth, row.clientWidth],
                rowWidth: row.getBoundingClientRect().width,
                rangeWidth: range.getBoundingClientRect().width,
                pageInRow: document.querySelector('.page-controls').parentElement === row,
                pageVisible: !!document.querySelector('.page-controls').getClientRects().length,
                percentVisible: !!percent.getClientRects().length,
                rangeVisible: !!range.getClientRects().length,
              };
            }""")
            self.assertTrue(without['tabVisible'])
            self.assertEqual(without['tabText'], '阅读')
            self.assertTrue(without['titleVisible'])
            self.assertEqual(without['toolsParent'], 'toc-panel')
            self.assertTrue(without['noToc'])
            self.assertTrue(without['summaryVisible'])
            self.assertEqual(without['rowDisplay'], 'flex')
            self.assertLessEqual(without['rowScroll'][0], without['rowScroll'][1] + 1)
            self.assertTrue(without['pageInRow'])
            self.assertFalse(without['pageVisible'])
            self.assertTrue(without['rangeVisible'])
            self.assertGreater(without['rangeWidth'], without['rowWidth'] * 0.35)
            self.assertFalse(without['percentVisible'])
        finally:
            context1.close()

        context2 = self.browser.new_context(viewport={'width': 390, 'height': 844}, is_mobile=True, has_touch=True)
        try:
            body = '# 第一章\n\n正文\n\n' + '段落\n\n' * 30 + '## 第二节\n\n末节\n'
            page = open_case(context2, 'md', body, 'toc')
            with_toc = page.evaluate("""() => {
              const tools = document.querySelector('.reader-progress-tools');
              const row = document.querySelector('.reader-progress-row');
              const range = document.querySelector('.reader-progress-range');
              const percent = document.querySelector('.reader-progress-percent');
              const panel = document.querySelector('#history-panel').getBoundingClientRect();
              const chapterPrev = document.querySelector('.reader-chapter-prev');
              const chapterNext = document.querySelector('.reader-chapter-next');
              return {
                tocTabVisible: !!document.querySelector('#toc-tab').getClientRects().length,
                tabText: document.querySelector('#toc-tab').textContent.trim(),
                titleVisible: !!document.querySelector('#reader-panel-title').getClientRects().length,
                toolsParent: tools.parentElement.id,
                noToc: tools.classList.contains('reader-no-toc'),
                summaryVisible: !!document.querySelector('.reader-progress-summary-value').getClientRects().length,
                rowDisplay: getComputedStyle(row).display,
                rowScroll: [row.scrollWidth, row.clientWidth],
                rowWidth: row.getBoundingClientRect().width,
                rangeWidth: range.getBoundingClientRect().width,
                rowBottom: row.getBoundingClientRect().bottom,
                panelBottom: panel.bottom,
                pageInRow: document.querySelector('.page-controls').parentElement === row,
                pageVisible: !!document.querySelector('.page-controls').getClientRects().length,
                rangeVisible: !!range.getClientRects().length,
                percentVisible: !!percent.getClientRects().length,
                chaptersVisible: !!chapterPrev.getClientRects().length || !!chapterNext.getClientRects().length,
              };
            }""")
            self.assertTrue(with_toc['tocTabVisible'])
            self.assertEqual(with_toc['tabText'], '目录')
            self.assertTrue(with_toc['titleVisible'])
            self.assertEqual(with_toc['toolsParent'], 'history-panel')
            self.assertFalse(with_toc['noToc'])
            self.assertFalse(with_toc['summaryVisible'])
            self.assertEqual(with_toc['rowDisplay'], 'flex')
            self.assertLessEqual(with_toc['rowScroll'][0], with_toc['rowScroll'][1] + 1)
            self.assertLessEqual(with_toc['rowBottom'], with_toc['panelBottom'] + 0.5)
            self.assertTrue(with_toc['pageInRow'])
            self.assertFalse(with_toc['pageVisible'])
            self.assertTrue(with_toc['rangeVisible'])
            self.assertGreater(with_toc['rangeWidth'], with_toc['rowWidth'] * 0.35)
            self.assertTrue(with_toc['percentVisible'])
            self.assertTrue(with_toc['chaptersVisible'])
        finally:
            context2.close()

    def test_mobile_progress_bar_is_draggable_without_page_controls(self):
        self.page.emulate_media(reduced_motion='reduce')
        self.page.set_viewport_size({'width': 390, 'height': 844})
        self.page.wait_for_function(
            "() => document.querySelector('.page-controls').parentElement.classList.contains('reader-progress-row')"
            " && !!document.querySelector('.zoom-controls').closest('#zoom-popover')")
        self.page.evaluate("() => { document.querySelector('.page-controls').hidden = false; }")
        self.page.locator('#history').evaluate("b => { if (b.getAttribute('aria-expanded') !== 'true') b.click(); }")
        self.page.wait_for_function("() => document.querySelector('#history-panel').classList.contains('is-open')")
        range_box = self.page.locator('.reader-progress-range').bounding_box()
        self.assertIsNotNone(range_box)
        state = self.page.evaluate("""() => ({
          pageVisible: !!document.querySelector('.page-controls').getClientRects().length,
          rangeVisible: !!document.querySelector('.reader-progress-range').getClientRects().length,
          rangeWidth: document.querySelector('.reader-progress-range').getBoundingClientRect().width,
          rowWidth: document.querySelector('.reader-progress-row').getBoundingClientRect().width,
        })""")
        self.assertFalse(state['pageVisible'])
        self.assertTrue(state['rangeVisible'])
        self.assertGreater(state['rangeWidth'], state['rowWidth'] * 0.35)
        y = range_box['y'] + range_box['height'] / 2
        self.page.mouse.move(range_box['x'] + range_box['width'] * 0.1, y)
        self.page.mouse.down()
        self.page.mouse.move(range_box['x'] + range_box['width'] * 0.75, y, steps=6)
        self.page.mouse.up()
        self.page.wait_for_function("() => Number(document.querySelector('.reader-progress-range').value) > 50")
        dragged = self.page.evaluate("""() => ({
          value: Number(document.querySelector('.reader-progress-range').value),
          scrollTop: document.querySelector('#viewport').scrollTop,
          summary: document.querySelector('.reader-progress-summary-value').textContent,
          aria: document.querySelector('.reader-progress-range').getAttribute('aria-valuetext'),
        })""")
        self.assertGreater(dragged['value'], 50)
        self.assertGreater(dragged['scrollTop'], 0)
        self.assertGreater(float(dragged['summary'].rstrip('%')), 50)
        self.assertEqual(dragged['aria'], f"{dragged['value']:.1f}%")

    def test_mobile_progress_shows_page_count_instead_of_percent(self):
        self.page.route('**/static/vendor/pdf.min.*.mjs', lambda route: route.fulfill(
            content_type='text/javascript', body=support.PDF_MODULE))
        self.page.route('**/api/reader-content**', lambda route: route.fulfill(
            content_type='application/pdf', body=support.minimal_pdf()))
        self.page.set_viewport_size({'width': 390, 'height': 844})
        source = urllib.parse.quote(
            'https://huggingface.co/datasets/VoiceOfML/Test/resolve/main/pages.pdf', safe='')
        self.page.goto(f'{self.origin}/static/reader.html?url={source}&ext=pdf&title=PDF',
                       wait_until='domcontentloaded')
        self.page.wait_for_function("() => document.documentElement.dataset.readerPhase === 'ready'")
        self.page.wait_for_function("() => /^\\d+\\/30$/.test(document.querySelector('.reader-progress-percent').textContent)")
        self.page.locator('#history').evaluate("b => { if (b.getAttribute('aria-expanded') !== 'true') b.click(); }")
        self.page.wait_for_function("() => document.querySelector('#history-panel').classList.contains('is-open')")
        metric = self.page.evaluate("""() => {
          const percent = document.querySelector('.reader-progress-percent');
          const row = document.querySelector('.reader-progress-row');
          const range = document.querySelector('.reader-progress-range');
          return {
            text: percent.textContent,
            aria: range.getAttribute('aria-valuetext'),
            isPages: percent.classList.contains('is-pages'),
            fontSize: getComputedStyle(percent).fontSize,
            minWidth: getComputedStyle(percent).minWidth,
            pageVisible: !!document.querySelector('.page-controls').getClientRects().length,
            rangeWidth: range.getBoundingClientRect().width,
            rowWidth: row.getBoundingClientRect().width,
            summaryText: document.querySelector('.reader-progress-summary-value').textContent,
            summaryFont: getComputedStyle(document.querySelector('.reader-progress-summary-value')).fontSize,
          };
        }""")
        self.assertRegex(metric['text'], r'^\d+/30$')
        self.assertEqual(metric['aria'], metric['text'])
        self.assertTrue(metric['isPages'])
        self.assertEqual(metric['fontSize'], '9px')
        self.assertEqual(metric['minWidth'], '0px')
        self.assertFalse(metric['pageVisible'])
        self.assertGreater(metric['rangeWidth'], metric['rowWidth'] * 0.35)
        self.assertEqual(metric['summaryText'], metric['text'])
        self.assertEqual(metric['summaryFont'], '13px')
        previous = self.page.locator('.reader-chapter-prev')
        following = self.page.locator('.reader-chapter-next')
        self.assertTrue(previous.is_visible() and following.is_visible())
        self.assertEqual(previous.get_attribute('aria-label'), '上一页')
        self.assertEqual(following.get_attribute('aria-label'), '下一页')
        self.assertTrue(previous.is_disabled())
        self.assertFalse(following.is_disabled())
        following.click()
        self.page.wait_for_function("() => document.querySelector('#page-number').value === '2'")
        self.assertEqual(metric['text'], '1/30')
        self.assertEqual(self.page.locator('.reader-progress-percent').text_content(), '2/30')
        self.assertFalse(previous.is_disabled())
        following.click()
        self.page.wait_for_function("() => document.querySelector('#page-number').value === '3'")
        self.assertEqual(self.page.locator('.reader-progress-percent').text_content(), '3/30')
        previous.click()
        self.page.wait_for_function("() => document.querySelector('#page-number').value === '2'")
        previous.click()
        self.page.wait_for_function("() => document.querySelector('#page-number').value === '1'")
        self.page.set_viewport_size({'width': 900, 'height': 844})
        self.page.wait_for_function("() => /^\\d+\\.\\d%$/.test(document.querySelector('.reader-progress-percent').textContent) && !document.querySelector('.reader-progress-percent').classList.contains('is-pages')")
        desktop = self.page.evaluate("""() => ({
          text: document.querySelector('.reader-progress-percent').textContent,
          aria: document.querySelector('.reader-progress-range').getAttribute('aria-valuetext'),
          summary: document.querySelector('.reader-progress-summary-value').textContent,
          summaryFont: getComputedStyle(document.querySelector('.reader-progress-summary-value')).fontSize,
          summaryPages: document.querySelector('.reader-progress-summary-value').classList.contains('is-pages'),
          pageVisible: !!document.querySelector('.page-controls').getClientRects().length,
        })""")
        self.assertTrue(desktop['text'].endswith('%') and desktop['aria'] == desktop['text'], desktop)
        self.assertEqual(desktop['summary'], desktop['text'])
        self.assertEqual(desktop['summaryFont'], '20px')
        self.assertFalse(desktop['summaryPages'])
        self.assertTrue(desktop['pageVisible'])
        self.page.set_viewport_size({'width': 390, 'height': 844})
        self.page.wait_for_function("() => /^\\d+\\/30$/.test(document.querySelector('.reader-progress-percent').textContent) && document.querySelector('.reader-progress-percent').classList.contains('is-pages')")
        self.assertEqual(self.page.locator('.reader-progress-summary-value').text_content(), '1/30')
        self.page.locator('#zoom-toggle').click()
        self.page.wait_for_function("() => !document.querySelector('#zoom-popover').hidden")
        popover = self.page.locator('#zoom-popover').bounding_box()
        self.assertIsNotNone(popover)
        self.assertLessEqual(popover['width'], 82)
        self.assertLessEqual(popover['height'], 30)
        self.page.keyboard.press('Escape')
        box = self.page.locator('.reader-progress-range').bounding_box()
        self.assertIsNotNone(box)
        y = box['y'] + box['height'] / 2
        self.page.mouse.move(box['x'] + box['width'] * 0.1, y)
        self.page.mouse.down()
        self.page.mouse.move(box['x'] + box['width'] * 0.65, y, steps=5)
        self.page.mouse.up()
        self.page.wait_for_function(
            "before => document.querySelector('.reader-progress-percent').textContent !== before"
            " && /^\\d+\\/30$/.test(document.querySelector('.reader-progress-percent').textContent)",
            arg=metric['text'])
        dragged = self.page.evaluate("""() => ({
          text: document.querySelector('.reader-progress-percent').textContent,
          page: document.querySelector('#page-number').value,
          scrollTop: document.querySelector('#viewport').scrollTop,
        })""")
        self.assertRegex(dragged['text'], r'^[2-9]\d*/30$|\d{2,}/30$')
        self.assertEqual(dragged['text'], f"{dragged['page']}/30")
        self.assertGreater(dragged['scrollTop'], 0)

    def test_mobile_folder_action_has_contrast_and_stays_out_of_header(self):
        self.page.set_viewport_size({'width': 320, 'height': 568})
        self.page.emulate_media(reduced_motion='reduce')
        self.page.locator('#history').click()
        self.page.wait_for_function("()=>document.querySelector('#history').getAttribute('aria-expanded') === 'true'")
        for theme in ('dark', 'light'):
            with self.subTest(theme=theme):
                self.page.evaluate('theme=>document.documentElement.dataset.theme=theme', theme)
                self.assertEqual(self.page.locator('#reader-panel-location').count(), 0)
                self.assertEqual(self.page.locator('#reader-panel-path').count(), 0)
                header = self.page.locator('#history-panel > header').bounding_box()
                tabs = self.page.locator('.reader-panel-tabs').bounding_box()
                self.assertLessEqual(header['y'] + header['height'], tabs['y'] + 1)

    def test_mobile_file_info_works_without_a_folder_target(self):
        self.page.set_viewport_size({'width':320,'height':568})
        self.page.emulate_media(reduced_motion='reduce')
        self.page.locator('#history').click()
        self.assertEqual(self.page.get_by_role('button',name='文件信息',exact=True).count(), 0)
        self.assertTrue(self.page.locator('#title').is_visible())
        self.assertEqual(self.page.locator('#reader-panel-location').count(), 0)
        self.assertEqual(self.page.locator('#reader-panel-path').count(), 0)
        self.page.locator('#history-tab').click()
        self.assertEqual(self.page.locator('#reader-panel-location').count(), 0)
        self.assertEqual(self.page.locator('#reader-panel-path').count(), 0)
        self.page.locator('#history-close').click()
        self.page.wait_for_function("()=>document.querySelector('#history-panel').hidden")
        self.assertTrue(self.page.locator('#history-panel').is_hidden())
        self.page.locator('#history').click()
        self.page.locator('#history-panel').wait_for(state='visible')

    def test_mobile_panel_is_compact_and_folder_scrolls_with_directory(self):
        self.page.emulate_media(reduced_motion='reduce')
        self.page.evaluate('''()=>{
          document.querySelector('#toc-list').innerHTML=Array.from({length:40},(_,i)=>
            `<div class="panel-item toc-item"><div class="panel-item-main">${i===1?'长标题可以换行'.repeat(16):`目录第${i+1}项`}</div>${i===0?'<span class="toc-current-mark"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="m5 12 4 4L19 6"/></svg></span>':''}</div>`).join('');
          document.querySelector('#history-list').innerHTML='<div class="panel-item"><button class="panel-item-main">历史</button></div>';
        }''')
        for width in (320, 390, 600):
            with self.subTest(width=width):
                self.page.set_viewport_size({'width':width,'height':700})
                self.page.locator('#history').click()
                self.assertEqual(self.page.locator('#reader-panel-location').count(), 0)
                self.assertEqual(self.page.locator('#reader-panel-path').count(), 0)
                self.page.evaluate('''()=>{if(!document.querySelector('#history-list .panel-item-main'))
                  document.querySelector('#history-list').innerHTML='<div class="panel-item"><button class="panel-item-main">历史</button></div>'}''')
                metrics=self.page.evaluate('''()=>{const panel=document.querySelector('#history-panel'),
                  toc=document.querySelector('#toc-panel'),
                  a=document.querySelector('#toc-list .panel-item-main'),b=document.querySelector('#history-list .panel-item-main');
                  const row=a.parentElement.getBoundingClientRect(), text=document.createRange();
                  text.selectNodeContents(a);
                  const bounds=text.getBoundingClientRect();
                  text.selectNodeContents(a.parentElement.nextElementSibling.firstElementChild);
                  return {width:panel.getBoundingClientRect().width, tocFont:getComputedStyle(a).fontSize,
                    historyFont:getComputedStyle(b).fontSize,
                    locations:document.querySelectorAll('#reader-panel-location,#reader-panel-path').length,
                    rowHeight:row.height, topGap:bounds.top-row.top,
                    bottomGap:row.bottom-bounds.bottom, longLines:text.getClientRects().length};}''')
                self.assertAlmostEqual(metrics['width'],width*.85,delta=1)
                self.assertEqual(metrics['tocFont'],metrics['historyFont'])
                self.assertEqual(metrics['tocFont'],'13px')
                self.assertEqual(metrics['locations'],0)
                self.assertLessEqual(metrics['rowHeight'],33,metrics)
                self.assertAlmostEqual(metrics['topGap'],metrics['bottomGap'],delta=3)
                self.assertGreater(metrics['longLines'],1,metrics)
                for tab in ('bookmarks-tab','history-tab'):
                    self.page.locator('#'+tab).click()
                    self.assertEqual(self.page.locator('#'+tab).get_attribute('aria-selected'),'true')
                self.page.locator('#history-close').click()
                self.page.wait_for_function("()=>document.querySelector('#history-panel').hidden")
                self.assertTrue(self.page.locator('#history-panel').is_hidden())

    def test_theme_transition_preserves_drawer_and_filter_motion(self):
        self.page.locator("#history").click()
        self.page.locator("#bookmarks-tab").click()
        self.page.locator("#bookmarks-panel .panel-search-toggle").click()
        self.settle()
        transitions = self.page.evaluate("""() => {
            document.documentElement.classList.add('theme-transition');
            document.documentElement.dataset.theme = 'light';
            return ['#history-panel', '#bookmarks-panel .panel-search'].map(selector => {
                const style = getComputedStyle(document.querySelector(selector));
                return style.transitionProperty.split(',').map(value => value.trim());
            });
        }""")
        for properties in transitions:
            self.assertIn("transform", properties)
            self.assertIn("opacity", properties)
            self.assertIn("background-color", properties)
        self.assertIn("visibility", transitions[0])
        self.assertIn("max-height", transitions[1])
        delay = self.page.locator("#history-panel").evaluate("""element => {
            element.classList.remove('is-open');
            const style = getComputedStyle(element);
            return style.transitionDelay.split(',')[style.transitionProperty.split(',')
                .findIndex(value => value.trim() === 'visibility')].trim();
        }""")
        self.assertEqual(delay, "0.52s")
        self.page.emulate_media(reduced_motion="reduce")
        for selector in ("#history-panel", "#bookmarks-panel .panel-search"):
            values = self.page.locator(selector).evaluate("""element => {
                const style = getComputedStyle(element);
                return [style.transitionDuration, style.transitionDelay];
            }""")
            self.assertTrue(all(float(value.strip().removesuffix('s')) == 0
                                for group in values for value in group.split(',')), values)

    def test_reader_panel_uses_ccrd_sidebar_motion(self):
        self.page.emulate_media(reduced_motion="no-preference")
        panel = self.page.locator("#history-panel")
        closed = panel.evaluate("""node => {
            const hidden = node.hidden, inert = node.inert;
            node.hidden = false;
            node.inert = false;
            const style = getComputedStyle(node);
            const result = {
                duration: style.transitionDuration,
                timing: style.transitionTimingFunction,
                origin: style.transformOrigin,
                width: parseFloat(style.width),
                transform: style.transform,
            };
            node.hidden = hidden;
            node.inert = inert;
            return result;
        }""")
        self.assertIn("0.52s", closed["duration"], closed)
        self.assertIn("cubic-bezier(0.05, 0.7, 0.1, 1)", closed["timing"], closed)
        origin_x = float(closed["origin"].split()[0].removesuffix("px"))
        self.assertAlmostEqual(origin_x, closed["width"], delta=1, msg=closed)
        closed_matrix = [float(value) for value in closed["transform"][len("matrix("):-1].split(",")]
        self.assertAlmostEqual(closed_matrix[0], 0.92, places=3)
        self.page.locator("#history").click()
        self.page.wait_for_function("""() => {
            const panel = document.querySelector('#history-panel');
            return panel.classList.contains('is-open')
              && !panel.getAnimations().some(animation => animation.playState === 'running');
        }""")
        opened = panel.evaluate("node => getComputedStyle(node).transform")
        opened_matrix = [float(value) for value in opened[len("matrix("):-1].split(",")]
        self.assertAlmostEqual(opened_matrix[0], 1.0, places=3)
        self.assertAlmostEqual(opened_matrix[4], 0.0, delta=1)

    def test_high_contrast_overrides_light_borders(self):
        self.page.emulate_media(contrast="more")
        for theme in ("dark", "light"):
            self.page.locator("html").evaluate("(element, theme) => element.dataset.theme = theme", theme)
            for selector, border in ((".reader-toolbar", "borderBottomColor"),
                                     (".reader-panel", "borderLeftColor"),
                                     (".reader-panel-tabs", "borderBottomColor"),
                                     (".reader-panel > header", "borderBottomColor"),
                                     (".reader-progress-tools", "borderTopColor")):
                colors = self.page.locator(selector).evaluate("""(element, border) => {
                    const style = getComputedStyle(element);
                    return [style[border], style.color];
                }""", border)
                self.assertEqual(colors[0], colors[1], (selector, theme, colors))
