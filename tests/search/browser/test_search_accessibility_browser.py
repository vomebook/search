"""Concrete search-UI keyboard/DOM accessibility regressions, not AT speech certification."""
import base64
import unittest
from unittest import mock
from tests.search.browser import test_paging_recovery as support


def assert_status_controls_do_not_overlap(test, boxes):
    for left, right in zip(boxes, boxes[1:]):
        test.assertLessEqual(left['x'] + left['width'], right['x'] + 0.5, boxes)


class SearchAccessibilityTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        support.PagingRecoveryTests.setUpClass()

    @classmethod
    def tearDownClass(cls):
        support.PagingRecoveryTests.tearDownClass()

    def setUp(self):
        self.fixture = support.PagingRecoveryTests()
        self.fixture.setUp()
        self.page = self.fixture.page
        self.page.emulate_media(reduced_motion='reduce')

    def tearDown(self):
        self.assertEqual(self.fixture.errors, [])
        self.fixture.tearDown()

    def test_scrolling_never_rewrites_an_exposed_text_editor_or_live_status(self):
        self.page.evaluate('''()=>{
          window.positionWrites=[];window.liveChanges=0;
          const input=DOM.currentResultPosition;
          const descriptor=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value');
          Object.defineProperty(input,'value',{get(){return descriptor.get.call(this)},set(value){
            positionWrites.push({hidden:this.hidden,value});descriptor.set.call(this,value);
          }});
          new MutationObserver(rows=>liveChanges+=rows.length).observe(document.querySelector('#search-announcement'),{childList:true});
        }''')
        self.page.wait_for_timeout(300)
        self.page.evaluate('liveChanges=0')
        for index in (10, 30, 5, 40):
            self.page.evaluate('i=>setResultScrollTop(getVirtualOffset(i))', index)
        self.assertTrue(self.page.locator('#current-result-position').is_hidden())
        self.assertEqual(self.page.get_by_role('textbox', name='跳转条目号').count(), 0)
        self.assertEqual(self.page.get_by_role('button', name='跳转到指定结果', exact=True).count(), 1)
        self.assertTrue(self.page.evaluate('positionWrites.length>0&&positionWrites.every(row=>row.hidden)'))
        self.page.wait_for_timeout(300)
        self.assertEqual(self.page.evaluate('liveChanges'), 0)
        self.page.get_by_role('button', name='跳转到指定结果', exact=True).press('Enter')
        field = self.page.get_by_role('textbox', name='跳转条目号')
        self.assertTrue(field.evaluate('node=>node===document.activeElement'))
        field.fill('3')
        field.press('Escape')
        self.assertTrue(self.page.locator('#current-result-position').is_hidden())
        self.assertEqual(self.page.evaluate('document.activeElement.id'), 'edit-result-position')

    def test_right_sidebar_sections_stay_visible_with_merged_file_filter_tree(self):
        self.page.locator('#settings-btn').click()
        self.assertEqual(self.page.locator('#right-sidebar details').count(), 0)
        sections = self.page.locator('#right-sidebar .filter-section')
        self.assertGreaterEqual(sections.count(), 7)
        for index in range(sections.count()):
            self.assertTrue(sections.nth(index).is_visible())
        self.assertEqual(self.page.locator('#filter-folder-section').count(), 1)
        self.assertEqual(self.page.locator('#filter-folder-section .filter-title-leading > span').inner_text(), '路径过滤')
        self.assertEqual(self.page.locator('#filter-repo-section').count(), 0)
        self.assertTrue(self.page.locator('#filter-folder-tree').is_visible())
        self.page.locator('#filter-ext-list').wait_for(state='visible', timeout=10000)
        self.assertTrue(self.page.locator('#filter-ext-list').is_visible())

    def test_repository_display_and_accessible_names_keep_original_english_ids(self):
        expected = ['A-Historical-Learning-Data', 'GPCREducation', 'Japanese-Materials',
            'MLMRL-Hub', 'MLMRL-Library', 'Omnibus', 'SovMaterials', 'Teachers', 'VOMEBOOK']
        observed = self.page.evaluate('''names=>{
          routeRenderId++;
          STATE.leftSidebarOpen=true;updateSidebarVisibility();
          renderRepoListItems(names.map(name=>({name:'VoiceOfML/'+name,count:1})));
          return Array.from(DOM.sidebarContent.querySelectorAll('.repo-list-item'),node=>
            ({id:node.dataset.repo,text:node.querySelector('.repo-name').textContent,label:node.getAttribute('aria-label')}));
        }''', expected)
        self.assertEqual(observed, [dict(id=key,text=key,label='打开文件夹：'+key) for key in expected])
        self.assertFalse(self.page.evaluate("'repositoryLabel' in VoiceOfMLReader"))
        self.page.evaluate("()=>{STATE.mode='global';const host=document.createElement('div');document.body.append(host);host.append(createResultRow({Repo:'VoiceOfML/Teachers',File:'book',Extension:'txt',Folder:[],Size:1},101))}")
        row = self.page.locator('.result-item[data-index="101"]')
        self.assertEqual(row.locator('.result-repo-tag').inner_text(), 'Teachers')
        self.assertEqual(row.locator('.result-repo-tag').get_attribute('aria-label'), '筛选仓库：Teachers')
        self.assertEqual(row.locator('.result-repo-tag').get_attribute('data-repo'), 'Teachers')
        self.assertIn('Teachers', row.locator('.result-path').inner_text())

    def test_toolbar_actions_have_chinese_function_names_and_no_svg_noise(self):
        self.assertIn(self.page.locator('#hamburger-btn').get_attribute('aria-label'), ['打开仓库导航','关闭仓库导航'])
        self.assertEqual(self.page.locator('#settings-btn').get_attribute('aria-label'), '打开搜索过滤')
        self.assertEqual(self.page.locator('#theme-btn').get_attribute('aria-label'), '切换到浅色主题')
        self.assertEqual(self.page.locator('#mobile-toggle-btn').get_attribute('aria-label'), '切换到手机版')
        self.assertEqual(self.page.locator('#header svg:not([aria-hidden="true"])').count(), 0)

    def test_status_and_sidebar_top_bars_share_row_alignment(self):
        page = self.page
        page.locator('#settings-btn').click()
        if page.locator('#left-sidebar').evaluate("el => el.classList.contains('collapsed')"):
            page.locator('#hamburger-btn').click()
        page.wait_for_function("""() => !document.querySelector('#left-sidebar').classList.contains('collapsed')
          && !document.querySelector('#right-sidebar').classList.contains('collapsed')""")

        def measure():
            return page.evaluate("""() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
              const box = selector => {
                const rect = document.querySelector(selector).getBoundingClientRect();
                return {top: rect.top, bottom: rect.bottom, height: rect.height};
              };
              const center = selector => {
                const rect = document.querySelector(selector).getBoundingClientRect();
                return rect.width > 0 && rect.height > 0 ? (rect.top + rect.bottom) / 2 : null;
              };
              resolve({
                leftHeader: box('#left-sidebar .sidebar-header'),
                rightHeader: box('#right-sidebar .sidebar-header'),
                status: box('#status-bar'),
                multi: box('#multi-action-bar'),
                leftRow: box('#left-sidebar .sidebar-breadcrumb'),
                rightRow: box('#right-sidebar .filter-section'),
                firstCenters: ['#sidebar-title', '#result-count', '#filters-title',
                  '#sidebar-expand-btn', '#multi-toggle-label', '.sort-group', '#close-filters-btn']
                  .map(center).filter(value => value !== null),
              });
            })))""")

        def assert_same_row(boxes):
            for box in boxes[1:]:
                self.assertAlmostEqual(box['top'], boxes[0]['top'], places=2)
                self.assertAlmostEqual(box['bottom'], boxes[0]['bottom'], places=2)
                self.assertAlmostEqual(box['height'], boxes[0]['height'], places=2)

        def assert_center_aligned(centers):
            self.assertGreaterEqual(len(centers), 2)
            for center in centers[1:]:
                self.assertAlmostEqual(center, centers[0], delta=0.5)

        desktop = measure()
        self.assertTrue(page.locator('#multi-action-bar').is_hidden())
        assert_same_row([desktop['leftHeader'], desktop['status'], desktop['rightHeader']])
        assert_same_row([desktop['leftRow'], desktop['rightRow']])
        self.assertAlmostEqual(desktop['leftRow']['top'], desktop['status']['bottom'], places=2)
        assert_center_aligned(desktop['firstCenters'])

        page.locator('#multi-select-toggle').check()
        selected = measure()
        self.assertTrue(page.locator('#multi-action-bar').is_visible())
        assert_same_row([selected['leftHeader'], selected['status'], selected['rightHeader']])
        assert_same_row([selected['leftRow'], selected['multi'], selected['rightRow']])
        self.assertAlmostEqual(selected['multi']['top'], selected['status']['bottom'], places=2)
        self.assertAlmostEqual(page.locator('#results-container').bounding_box()['y'], selected['multi']['bottom'], delta=0.5)

        page.set_viewport_size({'width': 375, 'height': 667})
        page.evaluate('STATE.isMobile=true;applyMobileMode()')
        mobile = measure()
        assert_same_row([mobile['leftHeader'], mobile['status'], mobile['rightHeader']])
        assert_same_row([mobile['leftRow'], mobile['multi'], mobile['rightRow']])
        assert_center_aligned(mobile['firstCenters'])

    def instrument_clear(self, page):
        page.evaluate('''() => {
          saveHistory(['remembered']);
          window.clearInputs = []; window.clearSubmissions = []; window.clearPointers = [];
          DOM.searchInput.addEventListener('input', event => clearInputs.push({value:event.target.value, bubbles:event.bubbles}));
          document.querySelector('#search-clear').addEventListener('pointerdown', event =>
            clearPointers.push({type:event.pointerType, trusted:event.isTrusted}));
          const original = submitSearchQuery;
          submitSearchQuery = (...args) => { clearSubmissions.push(args[0]); return original(...args); };
        }''')

    def assert_clear_settled(self, page):
        page.wait_for_function("STATE.query === '' && searchTimer === null", timeout=10000)
        page.wait_for_timeout(300)  # Catch a duplicate debounce or a delayed history reopening.
        self.assertEqual(page.evaluate('clearSubmissions'), [''])
        self.assertEqual(page.evaluate('clearInputs'), [dict(value='', bubbles=True)])
        self.assertEqual(page.evaluate('''() => {
          const url = new URL(location.href);
          return new URLSearchParams(url.hash.includes('?') ? url.hash.split('?')[1] : url.search).get('q');
        }'''), None)
        self.assertTrue(page.locator('#search-clear').is_hidden())
        self.assertEqual(page.get_by_role('button', name='清除搜索', exact=True).count(), 0)

    def new_touch_fixture(self):
        fixture = support.PagingRecoveryTests()
        new_context = fixture.browser.new_context
        options = {'has_touch': True}
        # Firefox supports touch emulation but not Playwright's is_mobile option.
        if fixture.browser.browser_type.name != 'firefox':
            options['is_mobile'] = True
        with mock.patch.object(fixture.browser, 'new_context', side_effect=lambda *args, **kwargs:
                               new_context(*args, **{**kwargs, **options})):
            fixture.setUp()
        return fixture

    def assert_clear_icon_appearance(self, page, widths):
        button = page.get_by_role('button', name='清除搜索', exact=True)
        field = page.locator('#search-input')
        search_box = page.locator('.search-box')
        icon = button.locator('svg')
        path = icon.locator('path')
        self.assertEqual(button.get_attribute('type'), 'button')
        self.assertEqual(button.get_attribute('aria-controls'), 'search-input')
        self.assertTrue(button.evaluate('n=>n.previousElementSibling.id === "search-input"'))
        self.assertEqual(icon.get_attribute('viewBox'), '0 0 14 14')
        self.assertEqual(icon.get_attribute('aria-hidden'), 'true')
        self.assertEqual(icon.get_attribute('focusable'), 'false')
        self.assertEqual(path.count(), 1)
        self.assertEqual(path.get_attribute('d'),
                         'M3.625 3.625L10.375 10.375M10.375 3.625L3.625 10.375')
        self.assertEqual(icon.locator('circle').count(), 0)
        self.assertEqual(icon.locator('stop').evaluate_all(
            'nodes=>nodes.map(n=>getComputedStyle(n).stopColor)'), ['rgb(53, 100, 157)', 'rgb(41, 75, 128)'])

        def wait_color_transitions():
            page.wait_for_function("""() => {
              const nodes = ['.search-box', '#search-clear', '#search-clear svg', '#search-clear path']
                .map(selector => document.querySelector(selector)).filter(Boolean);
              for (const node of nodes) { void getComputedStyle(node).stroke; void getComputedStyle(node).color; }
              return nodes.every(node => node.getAnimations().every(animation =>
                !['color', 'stroke', 'stroke-opacity', 'all'].includes(animation.transitionProperty) ||
                !['running', 'pending'].includes(animation.playState)));
            }""")

        def minimum_contrast():
            # Compare the composited stroke endpoints with the actual search field background.
            return icon.evaluate("""n=>{
              const rgb = color => color.match(/[\\d.]+/g).slice(0, 3).map(Number);
              const luminance = color => color.map(v=>v/255).map(v=>v<=0.04045?v/12.92:((v+0.055)/1.055)**2.4)
                .reduce((sum,v,i)=>sum+v*[0.2126,0.7152,0.0722][i],0);
              const style = getComputedStyle(n), alpha = Number(style.strokeOpacity);
              const bg = rgb(getComputedStyle(n.closest('.search-box')).backgroundColor);
              const colors = style.stroke.startsWith('url(')
                ? Array.from(n.querySelectorAll('stop'), stop=>getComputedStyle(stop).stopColor) : [style.stroke];
              return Math.min(...colors.map(color=>{
                const fg = rgb(color).map((v,i)=>v*alpha+bg[i]*(1-alpha));
                const a = luminance(fg), b = luminance(bg);
                return (Math.max(a,b)+0.05)/(Math.min(a,b)+0.05);
              }));
            }""")

        for width in widths:
            page.set_viewport_size(dict(width=width, height=800))
            for theme in ('dark', 'light'):
                with self.subTest(width=width, theme=theme, touch=page.context != self.page.context):
                    page.mouse.move(0, 0)
                    page.evaluate("dark=>{STATE.isDark=dark;applyTheme()}", theme == 'dark')
                    wait_color_transitions()
                    box, graphic, input_box, outer = (node.bounding_box() for node in (button, icon, field, search_box))
                    self.assertEqual((box['width'], box['height']), (34, 34))
                    self.assertEqual((graphic['width'], graphic['height']), (14, 14))
                    self.assertAlmostEqual(box['x'], input_box['x'] + input_box['width'], delta=0.01)
                    self.assertGreaterEqual(box['x'], outer['x'])
                    self.assertLessEqual(box['x'] + box['width'], outer['x'] + outer['width'])
                    self.assertAlmostEqual(graphic['x'] + 7, box['x'] + 18, delta=0.01)
                    self.assertAlmostEqual(graphic['y'] + 7, box['y'] + 17, delta=0.01)
                    self.assertEqual(button.evaluate('n=>getComputedStyle(n).backgroundColor'), 'rgba(0, 0, 0, 0)')
                    self.assertEqual(icon.evaluate('n=>getComputedStyle(n).strokeWidth'), '1.5px')
                    self.assertEqual(icon.evaluate('n=>getComputedStyle(n).opacity'), '1')
                    self.assertEqual(icon.evaluate('n=>getComputedStyle(n).strokeOpacity'), '0.72')
                    self.assertEqual(path.evaluate('n=>getComputedStyle(n).strokeOpacity'), '0.72')
                    stroke = icon.evaluate('n=>getComputedStyle(n).stroke')
                    supports_fallback = page.evaluate("CSS.supports('stroke', 'url(#search-clear-light-gradient) #294b80')")
                    expected_stroke = ('rgb(196, 198, 207)' if theme == 'dark' else
                                       'url("#search-clear-light-gradient") rgb(41, 75, 128)' if supports_fallback else
                                       'rgb(41, 75, 128)')
                    self.assertEqual(stroke, expected_stroke)
                    contrast = minimum_contrast()
                    self.assertGreaterEqual(contrast, 3)
                    button.hover()
                    hover_opacity = '0.72'
                    page.wait_for_function("""opacity => ['#search-clear svg', '#search-clear path']
                      .every(s => getComputedStyle(document.querySelector(s)).strokeOpacity === opacity)""", arg=hover_opacity)
                    self.assertEqual(icon.evaluate('n=>getComputedStyle(n).stroke'), stroke)
                    self.assertEqual(icon.evaluate('n=>getComputedStyle(n).strokeOpacity'), hover_opacity)
                    self.assertEqual(path.evaluate('n=>getComputedStyle(n).strokeOpacity'), hover_opacity)
                    self.assertEqual(button.evaluate('n=>getComputedStyle(n).backgroundColor'), 'rgba(0, 0, 0, 0)')
                    for before, node in zip((box, graphic, input_box, outer), (button, icon, field, search_box)):
                        after = node.bounding_box()
                        for key in ('x', 'y', 'width', 'height'):
                            self.assertAlmostEqual(after[key], before[key], delta=0.01)
                    hover_contrast = minimum_contrast()
                    self.assertGreaterEqual(hover_contrast, 3)
                    self.assertAlmostEqual(hover_contrast, contrast)
                    page.emulate_media(forced_colors='active')
                    try:
                        page.wait_for_function("matchMedia('(forced-colors: active)').matches")
                        wait_color_transitions()
                        canvas_text, canvas = page.evaluate("""()=>['CanvasText', 'Canvas'].map(color=>{
                          const n=document.createElement('span');n.style.color=color;document.body.append(n);
                          const value=getComputedStyle(n).color;n.remove();return value;
                        })""")
                        self.assertTrue(button.evaluate("n=>getComputedStyle(n).backgroundColor.endsWith(', 0)')"))
                        self.assertEqual(search_box.evaluate('n=>getComputedStyle(n).backgroundColor'), canvas)
                        for node in (icon, path):
                            self.assertEqual(node.evaluate('n=>getComputedStyle(n).stroke'), canvas_text)
                            self.assertEqual(node.evaluate('n=>getComputedStyle(n).strokeOpacity'), '1')
                        page.mouse.move(0, 0)
                        self.assertEqual(icon.evaluate('n=>getComputedStyle(n).strokeOpacity'), '1')
                        field.focus()
                        page.keyboard.press('Tab')
                        self.assertTrue(button.evaluate('n=>n===document.activeElement'))
                        self.assertNotEqual(button.evaluate('n=>getComputedStyle(n).outlineStyle'), 'none')
                    finally:
                        page.emulate_media(forced_colors='none')
                        page.wait_for_function("matchMedia('(forced-colors: none)').matches")
                        wait_color_transitions()

    def test_clear_icon_appearance_and_hitbox_in_themes_and_forced_colors(self):
        self.assert_clear_icon_appearance(self.page, (1280, 390))
        fixture = self.new_touch_fixture()
        try:
            fixture.page.emulate_media(reduced_motion='reduce')
            self.assert_clear_icon_appearance(fixture.page, (390,))
            self.assertEqual(fixture.errors, [])
        finally:
            fixture.tearDown()

    def test_clear_light_gradient_and_fallback_render_pixels(self):
        page = self.page
        page.mouse.move(0, 0)
        page.evaluate('()=>{STATE.isDark=false;applyTheme()}')
        button = page.get_by_role('button', name='清除搜索', exact=True)
        icon = button.locator('svg')
        gradient = icon.locator('linearGradient')
        supports = page.evaluate("CSS.supports('stroke', 'url(#search-clear-light-gradient) #294b80')")

        def pixels():
            image = base64.b64encode(button.screenshot()).decode('ascii')
            return page.evaluate("""image=>new Promise((resolve,reject)=>{
              const img=new Image();img.onload=()=>{
                const canvas=document.createElement('canvas');canvas.width=img.width;canvas.height=img.height;
                const ctx=canvas.getContext('2d');ctx.drawImage(img,0,0);
                resolve(Array.from(ctx.getImageData(0,0,img.width,img.height).data));
              };img.onerror=reject;img.src='data:image/png;base64,'+image;
            })""", image)

        def difference(a, b):
            return sum(abs(a[i+j]-b[i+j]) for i in range(0, len(a), 4) for j in range(3))

        normal = pixels()
        gradient.evaluate("n=>n.id='missing-search-clear-gradient'")
        missing = pixels()
        icon.evaluate("n=>n.style.stroke='#294b80'")
        solid = pixels()
        icon.evaluate("n=>n.style.visibility='hidden'")
        blank = pixels()
        self.assertGreater(difference(missing, blank), 500)
        self.assertLessEqual(difference(missing, solid), 3)
        if supports:
            self.assertGreater(difference(normal, solid), 30)
        icon.evaluate("n=>{n.style.visibility='';n.style.stroke='none'}")
        self.assertLessEqual(difference(pixels(), blank), 3)  # Negative control.

        # Remove only the unsupported URL/fallback declaration before parsing.
        css = page.evaluate("""async()=>{
          const link=document.querySelector('link[rel=stylesheet][href*=\"style.css\"]');
          return await (await fetch(link.href)).text();
        }""")
        declaration = '  stroke: url(#search-clear-light-gradient) #294b80;\n'
        self.assertEqual(css.count(declaration), 1)
        icon.evaluate("n=>n.style.stroke=''")
        gradient.evaluate("n=>n.id='search-clear-light-gradient'")
        page.evaluate("""css=>{
          const link=document.querySelector('link[rel=stylesheet][href*=\"style.css\"]');
          const style=document.createElement('style');style.textContent=css;link.replaceWith(style);
        }""", css.replace(declaration, '', 1))
        self.assertEqual(icon.evaluate('n=>getComputedStyle(n).stroke'), 'rgb(41, 75, 128)')
        self.assertLessEqual(difference(pixels(), solid), 3)

    def test_clear_mouse_and_touch_preserve_existing_focus_at_desktop_and_mobile_widths(self):
        fixture = self.new_touch_fixture()
        try:
            for page, kind in ((self.page, 'mouse'), (fixture.page, 'touch')):
                self.instrument_clear(page)
                for width in (1280, 390):
                    page.set_viewport_size(dict(width=width, height=800))
                    for focused in (False, True):
                        with self.subTest(kind=kind, width=width, focused=focused):
                            field = page.get_by_role('searchbox', name='搜索文件', exact=True)
                            query = f'paging-clear-{kind}-{width}-{focused}'
                            field.fill(query)
                            page.wait_for_function('q => STATE.query === q && !STATE.isLoading', arg=query)
                            field.focus()
                            self.assertTrue(page.locator('#search-history-dropdown').is_visible())
                            if not focused:
                                page.locator('#theme-btn').focus()
                                page.wait_for_timeout(180)
                                self.assertTrue(page.locator('#search-history-dropdown').is_hidden())
                            page.evaluate('clearInputs.length=0; clearSubmissions.length=0; clearPointers.length=0')
                            button = page.get_by_role('button', name='清除搜索', exact=True)
                            box = button.bounding_box()
                            self.assertIsNotNone(box)
                            self.assertGreaterEqual(box['x'], 0)
                            self.assertLessEqual(box['x'] + box['width'], width)
                            if kind == 'touch':
                                button.tap()
                            else:
                                button.click()
                            self.assertEqual(field.input_value(), '')
                            self.assertEqual(page.evaluate('document.activeElement.id'),
                                             'search-input' if focused else 'theme-btn')
                            self.assertEqual(page.evaluate('clearPointers'), [dict(type=kind, trusted=True)])
                            self.assert_clear_settled(page)
                            self.assertEqual(page.locator('#search-history-dropdown').is_visible(), focused)
            self.assertEqual(fixture.errors, [])
        finally:
            fixture.tearDown()

    def test_clear_keyboard_accessible_name_focus_and_assistive_activation(self):
        page = self.page
        self.instrument_clear(page)
        field = page.get_by_role('searchbox', name='搜索文件', exact=True)
        for width in (1280, 390):
            page.set_viewport_size(dict(width=width, height=800))
            for key in ('Enter', 'Space'):
                with self.subTest(width=width, key=key):
                    query = f'paging-key-{width}-{key}'
                    field.fill(query)
                    page.wait_for_function('q => STATE.query === q && !STATE.isLoading', arg=query)
                    field.focus()
                    page.keyboard.press('Tab')
                    button = page.get_by_role('button', name='清除搜索', exact=True)
                    self.assertTrue(button.evaluate('node => node === document.activeElement'))
                    self.assertNotEqual(button.evaluate('node => getComputedStyle(node).outlineStyle'), 'none')
                    page.evaluate('clearInputs.length=0; clearSubmissions.length=0')
                    page.keyboard.press(key)
                    self.assertEqual(page.evaluate('document.activeElement.id'), 'search-input')
                    self.assert_clear_settled(page)
                    self.assertTrue(page.locator('#search-history-dropdown').is_visible())
            # Whitespace is still editable content and must be clearable.
            field.fill('   ')
            self.assertTrue(page.get_by_role('button', name='清除搜索', exact=True).is_visible())
            page.locator('#theme-btn').focus()
            page.wait_for_timeout(180)
            page.evaluate('clearInputs.length=0; clearSubmissions.length=0')
            # A detail=0 DOM activation models the accessibility click path, not AT speech.
            page.get_by_role('button', name='清除搜索', exact=True).evaluate('node => node.click()')
            self.assertEqual(page.evaluate('document.activeElement.id'), 'theme-btn')
            self.assert_clear_settled(page)
            self.assertTrue(page.locator('#search-history-dropdown').is_hidden())

    def test_shift_tab_from_clear_is_a_normal_history_focus(self):
        page = self.page
        self.instrument_clear(page)
        field = page.locator('#search-input')
        field.blur()
        field.focus()
        self.assertTrue(page.locator('#search-history-dropdown').is_visible())
        page.keyboard.press('Escape')
        self.assertTrue(page.locator('#search-history-dropdown').is_hidden())
        page.keyboard.press('Tab')
        self.assertEqual(page.evaluate('document.activeElement.id'), 'search-clear')
        page.keyboard.press('Shift+Tab')
        self.assertEqual(page.evaluate('document.activeElement.id'), 'search-input')
        self.assertTrue(page.locator('#search-history-dropdown').is_visible())

    def test_clear_does_not_destroy_focused_history_footer(self):
        page = self.page
        self.instrument_clear(page)
        page.locator('#search-input').focus()
        footer = page.get_by_role('button', name='清空历史', exact=True)
        footer.focus()
        page.evaluate('clearInputs.length=0; clearSubmissions.length=0')
        page.get_by_role('button', name='清除搜索', exact=True).click()
        self.assertTrue(footer.evaluate('node => node === document.activeElement'))
        self.assert_clear_settled(page)
        self.assertTrue(footer.evaluate('node => node === document.activeElement'))
        self.assertEqual(page.evaluate('searchHistoryStore.get()'), ['remembered'])

    def test_programmatic_clear_moves_focus_from_disappearing_button(self):
        page = self.page
        self.instrument_clear(page)
        field = page.locator('#search-input')
        for mode in ('escape', 'route'):
            with self.subTest(mode=mode):
                query = 'paging-programmatic-' + mode
                field.fill(query)
                page.wait_for_function('q => STATE.query === q && !STATE.isLoading', arg=query)
                field.focus()
                page.keyboard.press('Escape')  # Dismiss history without changing the query.
                page.keyboard.press('Tab')
                self.assertEqual(page.evaluate('document.activeElement.id'), 'search-clear')
                if mode == 'escape':
                    page.evaluate('STATE.leftSidebarOpen=false; STATE.rightSidebarOpen=false; updateSidebarVisibility()')
                    page.keyboard.press('Escape')
                else:
                    page.evaluate("""() => {
                      const url = new URL(location.href);
                      if (url.hash.includes('?')) {
                        const [path, query] = url.hash.split('?');
                        const params = new URLSearchParams(query); params.delete('q');
                        url.hash = path + (params.toString() ? '?' + params : '');
                      } else url.searchParams.delete('q');
                      history.replaceState(null, '', url); ROUTER.apply();
                    }""")
                page.wait_for_function("DOM.searchInput.value === '' && STATE.query === ''", timeout=5000)
                self.assertEqual(page.evaluate('document.activeElement.id'), 'search-input')
                self.assertTrue(page.locator('#search-clear').is_hidden())

    def test_clear_keyboard_does_not_restore_a_focused_history_row(self):
        page = self.page
        self.instrument_clear(page)
        field = page.locator('#search-input')
        field.blur()
        field.focus()
        page.keyboard.press('ArrowDown')
        self.assertTrue(page.get_by_role('button', name='搜索：remembered', exact=True).evaluate(
            'node => node === document.activeElement'))
        # Make the visible history stale to expose an unwanted focus restoration.
        page.evaluate("saveHistory(['updated'])")
        page.keyboard.press('Shift+Tab')
        self.assertEqual(page.evaluate('document.activeElement.id'), 'search-clear')
        page.evaluate('clearInputs.length=0; clearSubmissions.length=0')
        page.keyboard.press('Enter')
        self.assertEqual(page.evaluate('document.activeElement.id'), 'search-input')
        self.assert_clear_settled(page)
        self.assertEqual(page.get_by_role('button', name='搜索：updated', exact=True).count(), 1)
        self.assertTrue(page.locator('#search-history-dropdown').is_visible())

    def test_clear_replaces_pending_debounce_without_submitting_the_stale_query(self):
        page = self.page
        self.instrument_clear(page)
        # Fill and native button activation occur within one task, before the 100ms debounce.
        page.evaluate('''() => {
          const field = DOM.searchInput;
          field.value = 'uncommitted draft';
          field.dispatchEvent(new Event('input', {bubbles:true}));
          document.querySelector('#search-clear').click();
        }''')
        page.wait_for_function("STATE.query === '' && searchTimer === null", timeout=10000)
        page.wait_for_timeout(300)
        self.assertEqual(page.evaluate('clearSubmissions'), [''])
        self.assertEqual(page.evaluate('clearInputs'), [dict(value='uncommitted draft', bubbles=True),
                                                        dict(value='', bubbles=True)])
        self.assertTrue(page.locator('#search-clear').is_hidden())

    def test_clear_respects_dismissed_history_for_mouse_and_keyboard(self):
        page = self.page
        self.instrument_clear(page)
        field = page.get_by_role('searchbox', name='搜索文件', exact=True)
        for method in ('mouse', 'keyboard'):
            with self.subTest(method=method):
                query = 'paging-dismiss-' + method
                field.fill(query)
                page.wait_for_function('q => STATE.query === q && !STATE.isLoading', arg=query)
                field.blur()
                field.focus()
                self.assertTrue(page.locator('#search-history-dropdown').is_visible())
                page.keyboard.press('Escape')
                self.assertEqual(page.evaluate('document.activeElement.id'), 'search-input')
                self.assertTrue(page.locator('#search-history-dropdown').is_hidden())
                if method == 'keyboard':
                    page.keyboard.press('Tab')
                    self.assertEqual(page.evaluate('document.activeElement.id'), 'search-clear')
                page.evaluate('clearInputs.length=0; clearSubmissions.length=0')
                if method == 'keyboard':
                    page.keyboard.press('Enter')
                else:
                    page.get_by_role('button', name='清除搜索', exact=True).click()
                self.assertEqual(page.evaluate('document.activeElement.id'), 'search-input')
                self.assertTrue(page.locator('#search-history-dropdown').is_hidden())
                self.assert_clear_settled(page)
                self.assertTrue(page.locator('#search-history-dropdown').is_hidden())

    def test_clear_during_composition_cancels_ime_and_submits_once(self):
        page = self.page
        self.instrument_clear(page)
        field = page.get_by_role('searchbox', name='搜索文件', exact=True)
        field.focus()
        field.dispatch_event('compositionstart')
        field.evaluate("""node => {
          node.value = '正在输入';
          node.dispatchEvent(new InputEvent('input', {bubbles:true, isComposing:true,
            inputType:'insertCompositionText', data:'正在输入'}));
        }""")
        self.assertTrue(page.evaluate('searchComposing'))
        page.evaluate('clearInputs.length=0; clearSubmissions.length=0')
        page.get_by_role('button', name='清除搜索', exact=True).click()
        self.assertEqual(page.evaluate('document.activeElement.id'), 'search-input')
        self.assertFalse(page.evaluate('searchComposing'))
        # A late browser composition tail must not submit a second query.
        field.dispatch_event('compositionend')
        field.evaluate("node => node.dispatchEvent(new InputEvent('input', {bubbles:true, inputType:'insertFromComposition'}))")
        page.wait_for_function("STATE.query === '' && searchTimer === null", timeout=10000)
        page.wait_for_timeout(300)
        self.assertEqual(page.evaluate('clearSubmissions'), [''])
        self.assertEqual(page.evaluate('clearInputs'), [dict(value='', bubbles=True), dict(value='', bubbles=True)])
        self.assertEqual(field.input_value(), '')
        self.assertTrue(page.locator('#search-clear').is_hidden())
        self.assertIsNone(page.evaluate('''() => {
          const url = new URL(location.href);
          return new URLSearchParams(url.hash.includes('?') ? url.hash.split('?')[1] : url.search).get('q');
        }'''))

    def test_clear_during_chromium_native_ime_does_not_leave_composition_stuck(self):
        if self.fixture.browser.browser_type.name != 'chromium':
            self.skipTest('CDP native IME requires Chromium')
        page = self.page
        self.instrument_clear(page)
        field = page.locator('#search-input')
        field.focus()
        session = page.context.new_cdp_session(page)
        try:
            session.send('Input.imeSetComposition', {'text': '中文', 'selectionStart': 2, 'selectionEnd': 2})
            self.assertTrue(page.evaluate('searchComposing'))
            self.assertTrue(field.input_value().endswith('中文'))
            page.evaluate('clearInputs.length=0; clearSubmissions.length=0')
            page.get_by_role('button', name='清除搜索', exact=True).click()
            self.assertEqual(page.evaluate('document.activeElement.id'), 'search-input')
            self.assertFalse(page.evaluate('searchComposing'))
            self.assert_clear_settled(page)
            self.assertEqual(field.input_value(), '')
            # A new deliberate edit remains usable after canceling the native IME.
            field.fill('paging-after-ime')
            page.wait_for_function("STATE.query === 'paging-after-ime' && !STATE.isLoading")
            self.assertEqual(page.evaluate('clearSubmissions'), ['', 'paging-after-ime'])
        finally:
            session.detach()

    def test_clear_before_controller_mount_preserves_startup_draft(self):
        page = self.fixture.context.new_page()
        errors, held = [], []
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.add_init_script('''window.earlyInputEvents = [];
        document.addEventListener('input', event => {
          if (event.target.id === 'search-input') earlyInputEvents.push(event.target.value);
        }, true);
        document.addEventListener('DOMContentLoaded', () => {
          window.earlySubmissions = [];
          const original = submitSearchQuery;
          submitSearchQuery = (...args) => { earlySubmissions.push(args[0]); return original(...args); };
        });''')
        page.route('**/static/reader-resources.js', lambda route: held.append(route))
        try:
            page.goto(self.page.url, wait_until='commit')
            page.locator('#search-input').wait_for(state='visible')
            page.wait_for_function("document.querySelector('#search-input')._earlySearchInput !== undefined")
            field = page.locator('#search-input')
            field.focus()
            field.dispatch_event('compositionstart')
            field.evaluate("""node => {
              node.value = 'startup draft';
              node.dispatchEvent(new InputEvent('input', {bubbles:true, isComposing:true,
                inputType:'insertCompositionText', data:'startup draft'}));
            }""")
            self.assertTrue(page.evaluate("document.querySelector('#search-input')._earlySearchInput.composing"))
            page.get_by_role('button', name='清除搜索', exact=True).click()
            self.assertEqual(page.evaluate('document.activeElement.id'), 'search-input')
            self.assertFalse(page.evaluate("document.querySelector('#search-input')._earlySearchInput.composing"))
            self.assertEqual(page.evaluate('earlyInputEvents'), ['startup draft', ''])
            self.assertEqual(field.input_value(), '')
            self.assertTrue(page.evaluate("document.querySelector('#search-input')._earlySearchInput.dirty"))
            self.assertTrue(held, 'parser-blocking resource was not intercepted')
            held.pop().continue_()
            page.wait_for_function("typeof routeInitialized !== 'undefined' && routeInitialized && STATE.query === '' && searchTimer === null", timeout=10000)
            page.wait_for_timeout(300)
            self.assertEqual(page.evaluate('earlySubmissions'), [''])
            self.assertEqual(field.input_value(), '')
            self.assertTrue(page.locator('#search-clear').is_hidden())
            self.assertIsNone(page.evaluate('''() => {
              const url = new URL(location.href);
              return new URLSearchParams(url.hash.includes('?') ? url.hash.split('?')[1] : url.search).get('q');
            }'''))
            self.assertEqual(errors, [])
        finally:
            for route in held:
                route.continue_()
            page.close()

    def test_landmarks_names_and_skip_preserve_result_position(self):
        for role, name in [('searchbox', '搜索文件'), ('combobox', '排序:')]:
            self.assertEqual(self.page.get_by_role(role, name=name, exact=True).count(), 1)
        self.page.locator('#settings-btn').press('Enter')
        self.page.evaluate("document.querySelector('#filter-size-section').open = true")
        for role, name in [('spinbutton', '最小文件大小'), ('spinbutton', '最大文件大小'),
                           ('combobox', '最小文件大小单位'), ('combobox', '最大文件大小单位')]:
            self.assertEqual(self.page.get_by_role(role, name=name, exact=True).count(), 1)
        self.page.locator('#close-filters-btn').press('Enter')
        before = self.page.evaluate('getResultScrollTop()')
        url = self.page.url
        self.page.get_by_role('link', name='跳转到搜索结果').press('Enter')
        self.assertEqual(self.page.evaluate('document.activeElement.id'), 'results-container')
        self.assertEqual(self.page.evaluate('getResultScrollTop()'), before)
        self.assertEqual(self.page.url, url)

    def test_mobile_status_controls_fit_and_sort_remains_accessible(self):
        self.page.evaluate('''()=>{
          STATE.isMobile=true;applyMobileMode();STATE.total=120375;
          STATE.filterExtensions=['txt'];updateStatusBar();
        }''')
        selectors = ['#result-count', '#multi-toggle-label', '#clear-filters-btn', '.sort-label', '#sort-select']
        for width in (360, 375, 390):
            with self.subTest(width=width):
                self.page.set_viewport_size({'width': width, 'height': 844})
                self.page.wait_for_function("STATE.isMobile && document.body.classList.contains('mobile') && !document.body.classList.contains('force-desktop')")
                self.page.evaluate('''()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))''')
                self.assertEqual(self.page.locator('#result-count').inner_text(), '共 120,375 条结果')
                self.assertEqual(self.page.locator('.sort-label').inner_text(), '排序:')
                # One layout snapshot: separate protocol calls can straddle a
                # resize/mode change and falsely report an overlap across frames.
                boxes = self.page.evaluate('''selectors=>selectors.map(selector=>{
                  const node=document.querySelector(selector);
                  if (!node || !node.getClientRects().length) return null;
                  const box=node.getBoundingClientRect();
                  return {x:box.x,y:box.y,width:box.width,height:box.height};
                })''', selectors)
                self.assertTrue(all(boxes), boxes)
                centers = [box['y'] + box['height'] / 2 for box in boxes]
                self.assertLess(max(centers) - min(centers), 2, boxes)
                assert_status_controls_do_not_overlap(self, boxes)
                self.assertGreaterEqual(boxes[0]['x'], 0)
                self.assertLessEqual(boxes[-1]['x'] + boxes[-1]['width'], width)
        # An overlap must still fail even when multiple controls share a line.
        overlap = self.page.evaluate('''()=>{
          const label=document.querySelector('#multi-toggle-label');
          label.style.transition='none';label.style.transform='translateX(-20px)';
          const a=document.querySelector('#result-count').getBoundingClientRect();
          const b=document.querySelector('#multi-toggle-label').getBoundingClientRect();
          return [{x:a.x,width:a.width},{x:b.x,width:b.width}];
        }''')
        with self.assertRaises(AssertionError):
            assert_status_controls_do_not_overlap(self, overlap)
        self.page.evaluate("document.querySelector('#multi-toggle-label').style.removeProperty('transform');document.querySelector('#multi-toggle-label').style.removeProperty('transition')")
        # Very narrow screens may wrap naturally, but must not clip controls.
        self.page.set_viewport_size({'width': 320, 'height': 844})
        self.page.evaluate('''()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))''')
        for selector in selectors:
            box = self.page.locator(selector).bounding_box()
            self.assertIsNotNone(box, selector)
            self.assertGreaterEqual(box['x'], 0, selector)
            self.assertLessEqual(box['x'] + box['width'], 320, selector)
        self.page.get_by_role('combobox', name='排序:', exact=True).select_option('name')
        self.assertEqual(self.page.evaluate('STATE.sort'), 'name')

    def test_mobile_multiselect_zero_results_resets_and_future_search_is_normal(self):
        self.page.set_viewport_size({'width': 375, 'height': 667})
        self.page.evaluate('STATE.isMobile=true;applyMobileMode()')
        self.page.locator('#multi-select-toggle').check()
        self.page.locator('.result-checkbox').first.check()
        self.assertEqual(self.page.evaluate('Object.keys(selectedIndices).length'), 1)

        # A temporary zero total during loading must not end multi-select.
        self.page.evaluate('STATE.isLoading=true;STATE.total=0;updateStatusBar()')
        self.assertTrue(self.page.locator('#multi-select-toggle').is_checked())
        self.page.evaluate('''()=>{
          STATE.isLoading=false;STATE.total=301;updateStatusBar();
          window.pagingTotal=0;STATE.query='paging-empty';doSearch(false, true);
        }''')
        self.page.wait_for_function('!STATE.isLoading && STATE.total===0 && STATE._loadedPage===1')
        self.assertTrue(self.page.locator('#multi-toggle-label').is_hidden())
        self.assertFalse(self.page.locator('#multi-select-toggle').is_checked())
        self.assertTrue(self.page.locator('#multi-action-bar').is_hidden())
        self.assertEqual(self.page.locator('#multi-selected-count').inner_text(), '')
        self.assertFalse(self.page.evaluate('document.body.classList.contains("multiselect")'))
        self.assertEqual(self.page.evaluate('Object.keys(selectedIndices).length'), 0)

        self.page.evaluate("window.pagingTotal=301;STATE.query='paging-again';doSearch(false, true)")
        self.page.wait_for_function('!STATE.isLoading && STATE.total===301 && STATE._loadedPage===1')
        self.assertTrue(self.page.locator('#multi-toggle-label').is_visible())
        self.assertFalse(self.page.locator('#multi-select-toggle').is_checked())
        self.assertTrue(self.page.locator('#multi-action-bar').is_hidden())
        self.assertTrue(self.page.locator('.result-checkbox').first.is_hidden())

    def test_mobile_select_all_labels_and_selects_only_loaded_results(self):
        self.page.set_viewport_size({'width': 320, 'height': 700})
        self.page.evaluate('STATE.isMobile=true;applyMobileMode()')
        self.page.locator('#multi-select-toggle').check()
        button = self.page.locator('#multi-select-all')
        self.assertEqual(button.inner_text(), '全选当前 100 项')
        self.assertEqual(button.get_attribute('aria-label'), '全选或取消全选当前 100 项')
        bar = self.page.locator('#multi-action-bar')
        buttons = bar.locator('button').all()
        boxes = [item.bounding_box() for item in buttons]
        self.assertTrue(all(boxes), boxes)
        for left, right in zip(boxes, boxes[1:]):
            same_row = right['x'] >= left['x'] + left['width'] - 0.5
            next_row = right['y'] >= left['y'] + left['height'] - 0.5
            self.assertTrue(same_row or next_row, boxes)
        for box in boxes:
            self.assertGreaterEqual(box['x'], 0, boxes)
            self.assertLessEqual(box['x'] + box['width'], 320, boxes)
        self.assertEqual(bar.evaluate('node=>node.scrollWidth'), bar.evaluate('node=>node.clientWidth'))
        button.click()
        self.assertEqual(self.page.evaluate('[STATE.total, STATE.results.filter(Boolean).length, Object.keys(selectedIndices).length]'), [301, 100, 100])
        self.assertEqual(self.page.locator('#multi-selected-count').inner_text(), '已选100')
        self.assertTrue(self.page.locator('#multi-selected-count').is_visible())
        self.page.evaluate("window.pagingMode='normal';maybeLoadNextPage(false, true);releaseStalePage()")
        self.page.wait_for_function('STATE._loadedPage===2 && !STATE.isLoading')
        self.assertEqual(self.page.evaluate('[STATE.results.filter(Boolean).length, Object.keys(selectedIndices).length]'), [200, 100])
        self.assertEqual(button.inner_text(), '全选当前 200 项')
        button.click()
        self.assertEqual(self.page.evaluate('Object.keys(selectedIndices).length'), 200)
        self.assertEqual(self.page.locator('#multi-selected-count').inner_text(), '已选200')
        button.click()
        self.assertEqual(self.page.evaluate('Object.keys(selectedIndices).length'), 0)

    def test_switches_have_real_keyboard_and_visible_focus_in_both_themes(self):
        self.page.locator('#settings-btn').press('Enter')
        self.page.evaluate("document.querySelectorAll('#right-sidebar details').forEach(node => node.open = true)")
        # The exact-search switch is visible and focusable in both backends. If
        # the section is ever collapsed it must also be inert and untabbable.
        section = self.page.locator('#exact-search-section')
        self.assertFalse(section.evaluate('node=>node.inert'))
        self.assertNotEqual(self.page.locator('#exact-search-toggle').evaluate('node=>node.tabIndex'), -1)
        self.page.evaluate('setExactSearchSectionVisible(false, false)')
        self.assertTrue(section.evaluate('node=>node.inert'))
        self.assertEqual(section.get_attribute('aria-hidden'), 'true')
        self.assertEqual(self.page.locator('#exact-search-toggle').evaluate('node=>node.tabIndex'), -1)
        self.page.locator('#exact-search-toggle').evaluate('node=>node.focus()')
        self.assertNotEqual(self.page.evaluate('document.activeElement.id'), 'exact-search-toggle')
        self.page.evaluate('setExactSearchSectionVisible(true, false)')
        self.assertFalse(section.evaluate('node=>node.inert'))
        for theme in ('dark', 'light'):
            self.page.evaluate("dark=>{STATE.isDark=dark;applyTheme()}", theme == 'dark')
            for selector in ('#history-toggle', '#search-folders-toggle', '#exact-search-toggle'):
                control = self.page.locator(selector)
                before = control.is_checked()
                control.focus()
                self.assertTrue(control.evaluate('node=>document.activeElement===node'), selector)
                self.assertNotEqual(control.evaluate('node=>getComputedStyle(node.nextElementSibling).outlineStyle'), 'none')
                control.press('Space')
                self.assertEqual(control.is_checked(), not before)
                control.press('Space')
        self.page.emulate_media(forced_colors='active')
        control = self.page.locator('#history-toggle')
        self.page.wait_for_function('()=>document.querySelector("#history-toggle").getBoundingClientRect().width>10')
        self.assertGreater(control.bounding_box()['width'], 10)
        self.assertNotEqual(control.evaluate('node=>getComputedStyle(node).opacity'), '0')
        self.assertEqual(self.page.locator('#history-toggle + .toggle-switch').evaluate('node=>getComputedStyle(node).display'), 'none')

    def test_sidebar_keyboard_entry_closed_inert_and_escape_from_editor(self):
        self.page.locator('#settings-btn').press('Enter')
        self.page.evaluate("document.querySelectorAll('#right-sidebar details').forEach(node => node.open = true)")
        self.assertTrue(self.page.locator('#right-sidebar').evaluate('node=>node.contains(document.activeElement)'))
        self.assertEqual(self.page.locator('#settings-btn').get_attribute('aria-expanded'), 'true')
        self.page.locator('#filter-min-size').focus()
        query = self.page.locator('#search-input').input_value()
        self.page.keyboard.press('Escape')
        self.assertEqual(self.page.evaluate('document.activeElement.id'), 'settings-btn')
        self.assertTrue(self.page.locator('#right-sidebar').evaluate('node=>node.inert'))
        self.assertEqual(self.page.locator('#search-input').input_value(), query)
        self.page.locator('#filter-min-size').evaluate('node=>node.focus()')
        self.assertEqual(self.page.evaluate('document.activeElement.id'), 'settings-btn')
        self.page.set_viewport_size({'width': 390, 'height': 844})
        self.page.evaluate('STATE.isMobile=true;applyMobileMode()')
        self.assertTrue(self.page.locator('#left-sidebar').evaluate('node=>node.inert'))
        self.page.locator('#hamburger-btn').press('Enter')
        self.assertEqual(self.page.locator('#hamburger-btn').get_attribute('aria-expanded'), 'true')
        self.assertTrue(self.page.locator('#main-content').evaluate('node=>node.inert'))
        self.page.keyboard.press('Escape')
        self.assertEqual(self.page.evaluate('document.activeElement.id'), 'hamburger-btn')
        self.assertFalse(self.page.locator('#main-content').evaluate('node=>node.inert'))
        self.page.locator('#settings-btn').press('Enter')
        self.page.get_by_role('link', name='跳转到搜索结果').press('Enter')
        self.assertEqual(self.page.evaluate('document.activeElement.id'), 'results-container')
        self.assertFalse(self.page.locator('#main-content').evaluate('node=>node.inert'))

    def test_history_invalid_storage_does_not_block_real_search_submission(self):
        cases = [({}, []), (True, []), ('old query', []),
                 ([None, '  Keep  spacing  ', 7, False, {'q': 'bad'},
                   '中文 "quoted"', ['nested'], '  Keep  spacing  '],
                  ['  Keep  spacing  ', '中文 "quoted"', '  Keep  spacing  '])]
        field = self.page.locator('#search-input')
        for index, (stored, retained) in enumerate(cases):
            with self.subTest(stored=stored):
                field.blur()
                self.page.evaluate('''({stored,total})=>{
                  sessionStorage.setItem('voml_search_history', JSON.stringify(stored));
                  window.pagingTotal=total;
                }''', dict(stored=stored, total=7 + index))
                field.focus()
                query = 'paging-history-' + str(index) + '  中文 "quoted"'
                field.fill(query)
                # Let typing submit and record history through the real debounce;
                # Enter cancels that timer and does not record history on HF.
                self.page.wait_for_function('''({query,total})=>!STATE.isLoading
                  && STATE.query===query && STATE.total===total && STATE._loadedPage===1''',
                    arg=dict(query=query, total=7 + index))
                self.assertEqual(self.page.evaluate('''()=>{
                  const url=new URL(location.href);
                  return new URLSearchParams(url.hash.includes('?')
                    ? url.hash.split('?')[1] : url.search).get('q');
                }'''), query)
                self.assertEqual(self.page.evaluate('STATE.results.filter(Boolean).map(row=>row.File)'),
                                 ['paging-' + str(i) for i in range(7 + index)])
                self.assertTrue(self.page.locator('.result-item[data-index="0"]').is_visible())
                self.assertEqual(self.page.evaluate(
                    "JSON.parse(sessionStorage.getItem('voml_search_history'))"), [query] + retained)
                self.assertEqual(self.fixture.errors, [])

    def test_history_read_preserves_strings_bounds_entries_and_handles_storage_errors(self):
        valid = ['', '  ', '  Keep  spacing  ', '中文 "quoted"', 'duplicate', 'duplicate']
        maximum = 20  # Public history retention contract; the store owns its private limit.
        valid += ['older-' + str(i) for i in range(maximum)]
        stored = [None, 42, True, {}, ['nested']] + valid
        self.page.evaluate("value=>sessionStorage.setItem('voml_search_history', JSON.stringify(value))", stored)
        self.assertEqual(self.page.evaluate('searchHistoryStore.get()'), valid[:maximum])
        self.assertEqual(self.page.evaluate("JSON.parse(sessionStorage.getItem('voml_search_history'))"), stored)
        for raw in ('{broken', 'null', '42'):
            with self.subTest(raw=raw):
                self.page.evaluate("raw=>sessionStorage.setItem('voml_search_history', raw)", raw)
                self.assertEqual(self.page.evaluate('searchHistoryStore.get()'), [])
        self.page.evaluate("sessionStorage.removeItem('voml_search_history')")
        self.assertEqual(self.page.evaluate('searchHistoryStore.get()'), [])
        self.assertEqual(self.page.evaluate('''()=>{
          const original=Storage.prototype.getItem;
          try {
            Storage.prototype.getItem=function(key){
              if(key==='voml_search_history') throw new DOMException('Blocked', 'SecurityError');
              return original.call(this,key);
            };
            return searchHistoryStore.get();
          } finally { Storage.prototype.getItem=original; }
        }'''), [])

    def test_history_native_buttons_keep_focus_delete_clear_and_escape(self):
        self.page.evaluate("saveHistory(['first query','second query'])")
        field = self.page.locator('#search-input')
        field.focus()
        self.assertEqual(self.page.get_by_role('button', name='搜索：first query', exact=True).count(), 1)
        field.press('ArrowDown')
        self.assertTrue(self.page.get_by_role('button', name='搜索：first query', exact=True).evaluate('node=>node===document.activeElement'))
        self.page.keyboard.press('Tab')
        self.assertTrue(self.page.get_by_role('button', name='删除搜索历史：first query', exact=True).evaluate('node=>node===document.activeElement'))
        self.page.wait_for_timeout(180)
        self.assertTrue(self.page.locator('#search-history-dropdown').is_visible())
        self.page.keyboard.press('Enter')
        self.assertEqual(self.page.evaluate('searchHistoryStore.get()'), ['second query'])
        self.assertTrue(self.page.get_by_role('button', name='搜索：second query', exact=True).evaluate('node=>node===document.activeElement'))
        self.page.keyboard.press('Escape')
        self.assertEqual(self.page.evaluate('document.activeElement.id'), 'search-input')
        self.assertEqual(field.input_value(), 'paging')
        field.blur()
        field.focus()
        self.page.get_by_role('button', name='清空历史', exact=True).press('Enter')
        self.assertEqual(self.page.evaluate('searchHistoryStore.get()'), [])
        self.assertEqual(self.page.evaluate('document.activeElement.id'), 'search-input')
        self.assertTrue(self.page.locator('#search-history-dropdown').is_hidden())

    def test_history_keyboard_submission_uses_existing_restore_contract_once(self):
        self.page.evaluate("()=>{saveHistory(['paging remembered']);window.submissions=[];submitSearchQuery=(...args)=>submissions.push(args)}")
        self.page.locator('#search-input').focus()
        self.page.get_by_role('button', name='搜索：paging remembered', exact=True).press('Enter')
        self.assertEqual(self.page.evaluate('submissions'), [['paging remembered', dict(restore=True, blur=True)]])

    def test_global_repository_sidebar_orders_by_count_descending(self):
        observed = self.page.evaluate("""()=>{
          routeRenderId++;
          STATE.leftSidebarOpen=true;updateSidebarVisibility();
          renderRepoListItems([
            {name:'VoiceOfML/Large',count:30},
            {name:'VoiceOfML/Small',count:2},
            {name:'VoiceOfML/Medium',count:10},
          ]);
          return Array.from(DOM.sidebarContent.querySelectorAll('.repo-list-item'),node=>node.dataset.repo);
        }""")
        self.assertEqual(observed, ['Large', 'Medium', 'Small'])

    def test_single_repository_browser_order_is_not_count_sorted(self):
        observed = self.page.evaluate("""()=>{
          const list=document.createElement('div');
          getSidebarDirectoryView().items(list,{folders:[
            {name:'large',path:'large',count:30},
            {name:'small',path:'small',count:2},
            {name:'medium',path:'medium',count:10},
          ],files:[]},'Test','');
          return Array.from(list.querySelectorAll('.browser-item .browser-name'),node=>node.textContent);
        }""")
        self.assertEqual(observed, ['large', 'small', 'medium'])

    def test_sidebar_scroll_position_restores_after_rerender(self):
        result = self.page.evaluate("""async()=>{
          getSidebarScroll().positions.clear();
          activeSidebarScrollKey='';
          // The fixture may start on a narrow viewport where the sidebar is closed;
          // a hidden element ignores scrollTop, which made this test flaky.
          STATE.leftSidebarOpen=true;
          updateSidebarVisibility();
          const repos=Array.from({length:240},(_,index)=>({
            name:`VoiceOfML/Repo-${String(index).padStart(3,'0')}`,count:index
          }));
          // Isolate before rendering or awaiting a frame: an already pending
          // startup response can otherwise replace the 240 rows in between.
          routeRenderId++;
          const renderItems=renderRepoListItems;
          renderRepoListItems=()=>{};
          renderItems(repos);
          await new Promise(resolve=>{
            const wait=()=>getSidebarScroll().restoring?requestAnimationFrame(wait):resolve();
            requestAnimationFrame(wait);
          });
          // Layout can still be pending in CI: wait (bounded) for a real scroll
          // range and rows before assigning scrollTop, or it clamps to 0.
          await new Promise((resolve,reject)=>{
            let frames=0;
            const wait=()=>{
              const range=DOM.sidebarContent.scrollHeight - DOM.sidebarContent.clientHeight;
              if (range > 0 && DOM.sidebarContent.querySelectorAll('.repo-list-item').length === repos.length)
                resolve();
              else if (++frames > 60) reject(new Error('sidebar fixture did not become scrollable'));
              else requestAnimationFrame(wait);
            };
            requestAnimationFrame(wait);
          });
          const target=Math.min(480, DOM.sidebarContent.scrollHeight - DOM.sidebarContent.clientHeight);
          DOM.sidebarContent.scrollTop=target;
          DOM.sidebarContent.dispatchEvent(new Event('scroll'));
          await new Promise((resolve,reject)=>{
            let frames=0;
            const wait=()=>{
              if (getSidebarScroll().positions.get('global') === target) resolve();
              else if (++frames > 60) reject(new Error('sidebar scroll position was not recorded'));
              else requestAnimationFrame(wait);
            };
            requestAnimationFrame(wait);
          });
          const saved=getSidebarScroll().positions.get('global');
          renderItems(repos);
          renderRepoListItems=renderItems;
          return {saved, target, restored:DOM.sidebarContent.scrollTop,
            height:DOM.sidebarContent.scrollHeight, client:DOM.sidebarContent.clientHeight};
        }""")
        self.assertGreater(result["height"], result["client"])
        self.assertGreater(result["saved"], 0)
        self.assertEqual(result["saved"], result["target"])
        self.assertAlmostEqual(result["restored"], result["saved"], delta=2)

    def test_sidebar_scroll_position_is_kept_per_repository_path(self):
        result = self.page.evaluate("""async()=>{
          getSidebarScroll().positions.clear();
          activeSidebarScrollKey='';
          const fill=(key,top)=>{
            getSidebarScroll().activate(key);
            DOM.sidebarContent.innerHTML='<div style="height:4000px"></div>';
            DOM.sidebarContent.scrollTop=top;
            DOM.sidebarContent.dispatchEvent(new Event('scroll'));
          };
          const keyA=getSidebarScroll().keyFor('VoiceOfML/A','docs');
          const keyB=getSidebarScroll().keyFor('VoiceOfML/B','');
          fill(keyA,500);
          await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
          fill(keyB,900);
          await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
          getSidebarScroll().activate(keyA);
          DOM.sidebarContent.innerHTML='<div style="height:4000px"></div>';
          getSidebarScroll().restore();
          return {savedA:getSidebarScroll().positions.get(keyA), savedB:getSidebarScroll().positions.get(keyB),
            restoredA:DOM.sidebarContent.scrollTop};
        }""")
        self.assertEqual(result["savedA"], 500)
        self.assertEqual(result["savedB"], 900)
        self.assertEqual(result["restoredA"], 500)

    def test_global_repository_filter_orders_by_count_descending(self):
        observed = self.page.evaluate("""async()=>{
          repoList=[{name:'VoiceOfML/Large',count:30},{name:'VoiceOfML/Small',count:2},{name:'VoiceOfML/Medium',count:10}];
          STATE.filterRepos=[];routeRenderId++;
          await renderRepoFilter(routeRenderId);
          await new Promise(resolve => {
            const check = () => document.querySelectorAll('#filter-folder-tree > .filter-folder-item').length === 3
              ? resolve() : setTimeout(check, 0);
            check();
          });
          return {
            state: STATE.folderTree.map(node => node.repoFull),
            dom: Array.from(document.querySelectorAll('#filter-folder-tree > .filter-folder-item')).map(node => node.dataset.repo)
          };
        }""")
        self.assertEqual(observed, {
            'state': ['VoiceOfML/Large', 'VoiceOfML/Medium', 'VoiceOfML/Small'],
            'dom': ['Large', 'Medium', 'Small'],
        })

    def test_sidebar_native_repository_directory_file_and_breadcrumb_actions(self):
        self.page.wait_for_load_state('networkidle')
        self.page.evaluate('''()=>{
          browserRenderId++;
          STATE.leftSidebarOpen=true;updateSidebarVisibility();
          renderRepoListItems([{name:'VoiceOfML/Test',count:1}]);
          window.navigations=[];ROUTER.navigate=(...args)=>navigations.push(args);
        }''')
        self.page.locator('#sidebar-content').get_by_role('button', name='打开文件夹：Test', exact=True).press('Enter')
        self.assertEqual(self.page.evaluate('navigations'), [['repo', 'Test']])
        self.page.evaluate('''()=>{
          STATE.browserRepo='Test';STATE.browserRepoFull='VoiceOfML/Test';const list=document.createElement('div');list.className='browser-list';
          const view=getSidebarDirectoryView();
          DOM.sidebarContent.replaceChildren(view.breadcrumb('Test','docs/sub'),list);
          view.items(list,{folders:[{name:'inner',path:'docs/sub/inner',count:1}],
            files:[{name:'book',ext:'txt',size:1}]},'Test','docs/sub');
          window.downloads=[];list.addEventListener('click',event=>{
            if(event.target.closest('.browser-action')){downloads.push(event.target.textContent);event.stopImmediatePropagation();}
          },true);
          navigateToReader=()=>true;
        }''')
        icon = self.page.evaluate('''()=>{
          const node=document.querySelector('#sidebar-content .browser-item[data-type="file"] .browser-file-icon');
          const style=getComputedStyle(node);
          return {width:node.getBoundingClientRect().width,height:node.getBoundingClientRect().height,
            mask:style.maskImage!=='none'||style.webkitMaskImage!=='none'};
        }''')
        self.assertEqual(icon, {"width": 18, "height": 18, "mask": True})
        self.page.get_by_role('button', name='打开文件夹：inner', exact=True).press('Enter')
        self.page.locator('.crumb-item').first.press('Enter')
        self.assertEqual(self.page.evaluate('navigations.slice(1)'), [['repo', 'Test', 'docs/sub/inner'], ['global']])
        self.page.get_by_role('button', name='下载：book.txt', exact=True).press('Enter')
        self.assertEqual(len(self.page.evaluate('downloads')), 1)
        self.assertEqual(self.page.locator('.crumb-item.current').get_attribute('aria-current'), 'location')

    def test_nested_sidebar_breadcrumb_preserves_paths_and_parses_markup_once(self):
        self.page.wait_for_load_state('networkidle')
        sidebar = self.page.evaluate('''()=>{
          const write=Object.getOwnPropertyDescriptor(Element.prototype,'innerHTML');
          let writes=0;
          Object.defineProperty(Element.prototype,'innerHTML',{...write,set(value){
            if(this.className==='sidebar-breadcrumb') writes++;
            write.set.call(this,value);
          }});
          try {
            STATE.leftSidebarOpen=true;updateSidebarVisibility();
            STATE.browserRepo='Test';STATE.browserRepoFull='VoiceOfML/Test';window.__nestedCrumbRoutes=[];
            ROUTER.navigate=(...args)=>__nestedCrumbRoutes.push(args);
            const crumb=getSidebarDirectoryView().breadcrumb('Test','甲 & "乙"//<丙>/末');
            DOM.sidebarContent.replaceChildren(crumb);
            return {writes,buttons:[...crumb.querySelectorAll('button')].map(b=>[b.textContent,b.dataset.path,b.getAttribute('aria-current')]),
              separators:[...crumb.querySelectorAll('.crumb-sep')].map(n=>n.getAttribute('aria-hidden'))};
          } finally {Object.defineProperty(Element.prototype,'innerHTML',write);}
        }''')
        self.assertEqual(sidebar, {'writes': 1, 'separators': ['true'] * 5, 'buttons': [
            ['根目录', '', None], ['Test', '', None], ['甲 & "乙"', '甲 & "乙"', None], ['', '甲 & "乙"/', None],
            ['<丙>', '甲 & "乙"//<丙>', None], ['末', '甲 & "乙"//<丙>/末', 'location'],
        ]})
        crumb = self.page.locator('.sidebar-breadcrumb')
        crumb.get_by_role('button', name='<丙>', exact=True).press('Enter')
        crumb.get_by_role('button', name='末', exact=True).press('Enter')
        self.assertEqual(self.page.evaluate('__nestedCrumbRoutes'), [['repo', 'Test', '甲 & "乙"//<丙>']])

    def test_initial_root_sidebar_keeps_one_listing_and_restores_scroll(self):
        result = self.page.evaluate('''async()=>{
          const layout=DOM.sidebarContent, directory=getSidebarDirectoryView(),
            scroll=getSidebarScroll(), initial=loadSidebarInitial, root=STATE.repoFull;
          const items=directory.items, originalScroll=scroll.restore;
          const local=STATE.useLocalMode, activeRepo=STATE.browserRepo, activeRepoFull=STATE.browserRepoFull, activeMode=STATE.mode;
          const draws=[], restored=[];
          const files=Array.from({length:120},(_,i)=>({name:`book-${i}`,ext:'txt',size:1}));
          const data={folders:[{name:'nested',path:'nested',count:1}],files};
          try {
            browserRenderId++;
            STATE.mode='global';STATE.browserRepo='Test';STATE.browserRepoFull='VoiceOfML/Test';STATE.useLocalMode=false;
            STATE.leftSidebarOpen=true;updateSidebarVisibility();
            const key=scroll.keyFor(STATE.browserRepoFull,'');scroll.positions.set(key,120);
            loadSidebarInitial=async repo=>repo==='Test'?data:null;
            directory.items=(...args)=>{items(...args);draws.push(args[0].firstElementChild);};
            scroll.restore=()=>{originalScroll();restored.push(layout.scrollTop);};
            await renderBrowser('',browserRenderId);
            const folder=layout.querySelector('.browser-item[data-type="folder"]');
            return {count:layout.querySelectorAll('.browser-item').length,
              draws:draws.length,restored,first:draws[0]===folder,label:folder?.getAttribute('aria-label'),
              current:layout.querySelector('.crumb-item.current')?.getAttribute('aria-current')};
          } finally {
            directory.items=items;scroll.restore=originalScroll;loadSidebarInitial=initial;
            STATE.useLocalMode=local;STATE.browserRepo=activeRepo;STATE.browserRepoFull=activeRepoFull;STATE.mode=activeMode;
          }
        }''')
        self.assertEqual(result, {'count': 121, 'draws': 1, 'restored': [120], 'first': True,
                                  'label': '打开文件夹：nested', 'current': 'location'})

    def test_sidebar_delegated_folder_and_reader_actions(self):
        self.page.wait_for_load_state('networkidle')
        self.page.evaluate('''()=>{
          browserRenderId++;
          STATE.mode='global';STATE.browserRepo='Test';STATE.browserRepoFull='VoiceOfML/Test';
          const list=document.createElement('div');list.className='browser-list';
          const view=getSidebarDirectoryView();
          DOM.sidebarContent.replaceChildren(view.breadcrumb('Test','docs'),list);
          view.items(list,{folders:[{name:'inner',path:'docs/inner',count:1}],
            files:[{name:'book',ext:'txt',size:1}]},'VoiceOfML/Test','docs');
          window.navigations=[];window.readerLinks=[];
          ROUTER.navigate=(...args)=>navigations.push(args);
          navigateToReader=(url)=>{readerLinks.push(url);return true};
        }''')
        self.page.get_by_role('button', name='打开文件夹：inner', exact=True).press('Enter')
        self.page.get_by_role('button', name='打开阅读器：book.txt', exact=True).press('Enter')
        observed = self.page.evaluate('({navigations,readerLinks})')
        self.assertEqual(observed['navigations'], [['repo', 'Test', 'docs/inner']])
        self.assertEqual(len(observed['readerLinks']), 1)
        self.assertIn('/static/reader.html', observed['readerLinks'][0])

    def test_virtual_results_are_list_items_with_exact_positions_and_keyboard_focus(self):
        self.assertEqual(self.page.get_by_role('list', name='搜索结果', exact=True).count(), 1)
        row = self.page.locator('.result-item[data-index="0"]')
        self.assertEqual(row.get_attribute('role'), 'listitem')
        self.assertEqual(row.get_attribute('aria-posinset'), '1')
        self.assertEqual(row.get_attribute('aria-setsize'), '301')
        for label in ('选择文件：paging-0.txt', '下载：paging-0.txt', '在线阅读：paging-0.txt'):
            self.assertEqual(self.page.get_by_label(label, exact=True).count(), 1)
        self.page.get_by_role('link', name='跳转到搜索结果').press('Enter')
        self.page.keyboard.press('ArrowDown')
        self.assertTrue(row.evaluate('node=>node===document.activeElement'))
        self.page.keyboard.press('ArrowDown')
        self.assertEqual(self.page.evaluate('document.activeElement.dataset.index'), '1')
        self.page.evaluate('setResultScrollTop(getVirtualOffset(85));VSCROLL.renderStart=-1;renderVisible()')
        self.assertEqual(self.page.evaluate('document.activeElement.id'), 'results-container')
        self.assertLess(self.page.locator('.result-item').count(), 100)
        self.assertEqual(self.page.evaluate('[STATE.results.length,STATE.total]'), [100, 301])

    def test_complete_result_status_and_toast_use_stable_polite_announcements(self):
        status = self.page.locator('#search-announcement')
        self.assertEqual(status.get_attribute('role'), 'status')
        self.assertEqual(status.get_attribute('aria-atomic'), 'true')
        self.page.evaluate('updateStatusBar()')
        self.page.wait_for_function('()=>document.querySelector("#search-announcement").textContent.includes("301")')
        self.page.evaluate('''()=>{
          window.statusMutations=0;
          new MutationObserver(rows=>statusMutations+=rows.length).observe(document.querySelector('#search-announcement'),{childList:true});
          for(let i=0;i<20;i++)updateStatusBar();
        }''')
        self.page.wait_for_timeout(350)
        self.assertEqual(self.page.evaluate('statusMutations'), 0)
        self.page.evaluate("showToast('复制失败，请重试')")
        self.page.wait_for_function('()=>document.querySelector("#search-announcement").textContent.includes("复制失败")')
        self.assertEqual(self.page.evaluate('document.querySelector("#results-container").getAttribute("aria-busy")'), 'false')

    def test_theme_and_history_motion_animations(self):
        self.page.emulate_media(reduced_motion='no-preference')
        self.page.evaluate("saveHistory(['旧查询'])")
        self.page.locator('#search-input').focus()
        self.page.wait_for_timeout(60)
        result = self.page.evaluate("""() => {
            const dropdown = document.querySelector('#search-history-dropdown');
            const dropdownStyle = getComputedStyle(dropdown);
            const dropdownAnimations = dropdown.getAnimations().map(animation => ({
                name: animation.animationName || '',
                duration: animation.effect ? animation.effect.getTiming().duration : null,
            }));
            toggleTheme();
            const themeAnimations = [...document.querySelectorAll('#theme-btn svg')]
                .flatMap(icon => icon.getAnimations())
                .map(animation => ({
                    duration: animation.effect ? animation.effect.getTiming().duration : null,
                    firstTransform: animation.effect ? animation.effect.getKeyframes()[0]?.transform || '' : '',
                }));
            return {
                visible: dropdownStyle.display !== 'none',
                animationName: dropdownStyle.animationName,
                animationDuration: dropdownStyle.animationDuration,
                dropdownAnimations,
                themeAnimations,
                isDark: STATE.isDark,
            };
        }""")
        self.assertTrue(result["visible"])
        self.assertEqual(result["animationName"], "menu-enter")
        self.assertEqual(result["animationDuration"], "0.42s")
        self.assertTrue(any(animation["name"] == "menu-enter" and animation["duration"] == 420 for animation in result["dropdownAnimations"]), result)
        self.assertFalse(result["isDark"])
        self.assertTrue(any(animation["duration"] == 520 and "rotate(-160deg)" in animation["firstTransform"] for animation in result["themeAnimations"]), result)

    def test_mobile_sidebars_open_with_ccrd_motion(self):
        self.page.emulate_media(reduced_motion='no-preference')
        self.page.set_viewport_size({'width': 390, 'height': 844})
        self.page.evaluate('STATE.isMobile=true;applyMobileMode();closeLeftSidebar();closeRightSidebar()')
        self.assertTrue(self.page.locator('body').evaluate('node=>node.classList.contains("mobile")'))

        def settle():
            self.page.wait_for_function("""() => [...document.querySelectorAll('#left-sidebar, #right-sidebar')]
              .every(node => !node.getAnimations().some(animation => animation.playState === 'running'))""")

        def motion(selector):
            return self.page.locator(selector).evaluate("""node => {
              const style = getComputedStyle(node);
              return {duration: style.transitionDuration, timing: style.transitionTimingFunction,
                origin: style.transformOrigin, width: parseFloat(style.width),
                transform: style.transform, open: node.classList.contains('open')};
            }""")

        def matrix(style):
            values = [float(value) for value in style['transform'][len('matrix('):-1].split(',')]
            return values[0], values[4]

        settle()
        for selector, closed_x, trigger in (
            ('#left-sidebar', '-', '#hamburger-btn'),
            ('#right-sidebar', '+', '#settings-btn'),
        ):
            with self.subTest(selector=selector):
                closed = motion(selector)
                self.assertFalse(closed['open'], closed)
                self.assertIn('0.52s', closed['duration'], closed)
                self.assertIn('cubic-bezier(0.05, 0.7, 0.1, 1)', closed['timing'], closed)
                origin_x = float(closed['origin'].split()[0].removesuffix('px'))
                self.assertAlmostEqual(origin_x, 0.0 if selector == '#left-sidebar' else closed['width'], delta=1, msg=closed)
                scale, translate = matrix(closed)
                self.assertAlmostEqual(scale, 0.92, places=3)
                self.assertTrue(translate < 0 if closed_x == '-' else translate > 0, closed)
                self.page.locator(trigger).click()
                self.page.wait_for_function("selector => document.querySelector(selector).classList.contains('open')", arg=selector)
                settle()
                opened = motion(selector)
                self.assertTrue(opened['open'], opened)
                scale, translate = matrix(opened)
                self.assertAlmostEqual(scale, 1.0, places=3)
                self.assertAlmostEqual(translate, 0.0, delta=1)
                self.page.locator(trigger).click()
                self.page.wait_for_function("selector => !document.querySelector(selector).classList.contains('open')", arg=selector)
                settle()
        self.page.emulate_media(reduced_motion='reduce')
        for selector in ('#left-sidebar', '#right-sidebar'):
            values = self.page.locator(selector).evaluate("""node => {
              const style = getComputedStyle(node);
              return [style.transitionDuration, style.transitionDelay];
            }""")
            self.assertTrue(all(float(value.strip().removesuffix('s')) <= 0.0001
                                for group in values for value in group.split(',')), values)
