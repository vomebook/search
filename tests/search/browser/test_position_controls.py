"""Browser contracts for explicit recovery and editable result positions."""
import unittest
import os
from tests.search.browser import test_paging_recovery as paging


class PositionControlTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        paging.PagingRecoveryTests.setUpClass()
        browser = os.environ.get('SEARCH_POSITION_BROWSER', 'chromium')
        if browser == 'firefox':
            paging.PagingRecoveryTests.browser.close()
            paging.PagingRecoveryTests.browser = paging.PagingRecoveryTests.playwright.firefox.launch(headless=True)
        elif browser != 'chromium':
            raise ValueError('SEARCH_POSITION_BROWSER must be chromium or firefox')

    @classmethod
    def tearDownClass(cls):
        paging.PagingRecoveryTests.tearDownClass()

    def setUp(self):
        self.fixture = paging.PagingRecoveryTests()
        self.fixture.setUp()
        self.page = self.fixture.page
        self.page.set_default_timeout(6000)
        self.page.evaluate('''()=>{
          pagingMode='normal';pagingTotal=100000;STATE.query='paging-ui';doSearch();
        }''')
        self.page.wait_for_function('!STATE.isLoading && STATE.total===100000')
        self.page.evaluate('''()=>{
          window.positionCalls=[];window.blockPosition=false;window.failPosition=false;
          const original=fetchPositionPage;
          fetchPositionPage=async(...args)=>{
            positionCalls.push(args[1]);
            if(blockPosition) await new Promise(resolve=>window.releasePosition=resolve);
            if(failPosition) throw new Error('offline');
            return original(...args);
          };
        }''')

    def tearDown(self):
        errors = self.fixture.errors[:]
        self.fixture.tearDown()
        self.assertEqual(errors, [])

    def input_position(self, value, key='Enter'):
        self.page.locator('#edit-result-position').click()
        self.page.locator('#current-result-position').fill(str(value))
        self.page.locator('#current-result-position').press(key)

    def wait_position(self, index):
        self.page.wait_for_function('''index=>!positionRestoration.current && !STATE.isLoading &&
          findVirtualIndex(getResultScrollTop())===index && !!STATE.results[index]''', arg=index)

    def store_position(self, clear_viewport=False):
        self.page.evaluate('''async clearViewport=>{
          searchPositionControls.setReturnPositionTarget(null);saveSearchPosition();
          const tx=positionStorage.database.transaction(['positions','viewports'],'readwrite');
          if(clearViewport) tx.objectStore('viewports').clear();
          await new Promise(resolve=>tx.oncomplete=resolve);
        }''', clear_viewport)

    def test_footer_multi_digit_display_and_editor_do_not_overlap_total(self):
        self.input_position(95001)
        self.wait_position(95000)
        for width in (1280, 390, 320):
            with self.subTest(width=width):
                self.page.set_viewport_size({'width': width, 'height': 844})
                self.page.evaluate('STATE.isMobile=innerWidth<600;applyMobileMode();updateLoadInfo()')
                geometry = self.page.locator('.result-position-count').evaluate('''count=>{
                  const button=count.querySelector('#edit-result-position'),input=count.querySelector('input');
                  const digits=count.querySelector('#result-position-display'),total=count.querySelector('#total-count');
                  const text=node=>{const range=document.createRange();range.selectNodeContents(node);return range.getBoundingClientRect()};
                  const value=text(digits),limit=text(total),box=button.getBoundingClientRect();
                  const longest=String(STATE.total),original=digits.textContent;
                  digits.textContent=longest;const longestRect=text(digits);digits.textContent=original;
                  return {value:digits.textContent,total:total.textContent,buttonWidth:box.width,
                    longestInside:longestRect.left>=box.left-.5&&longestRect.right<=box.right+.5,
                    textWidth:value.width,inside:value.left>=box.left-.5&&value.right<=box.right+.5,
                    separated:limit.left>value.right+2,hidden:input.hidden};
                }''')
                self.assertEqual(geometry['value'], '95001')
                self.assertEqual(geometry['total'], '100,000')
                self.assertTrue(geometry['inside'], geometry)
                self.assertTrue(geometry['longestInside'], geometry)
                self.assertTrue(geometry['separated'], geometry)
                self.assertTrue(geometry['hidden'])
                self.page.locator('#edit-result-position').press('Enter')
                editor = self.page.locator('#current-result-position')
                self.assertTrue(editor.evaluate('node=>node===document.activeElement'))
                self.assertTrue(editor.evaluate('node=>node.scrollWidth<=node.clientWidth'))
                self.assertTrue(editor.evaluate('node=>node.getBoundingClientRect().right<document.querySelector("#total-count").getBoundingClientRect().left'))
                editor.press('Escape')
                self.assertTrue(editor.is_hidden())
                self.assertEqual(self.page.evaluate('document.activeElement.id'), 'edit-result-position')

    def test_unloaded_index_requests_only_neighborhood_and_submits_once(self):
        # Isolate restore-critical requests from post-restore viewport lookahead.
        self.page.evaluate("ensureResultWindowPages = () => {}; prefetchNextPage = () => {}")
        self.input_position(95001)
        self.wait_position(95000)
        calls = self.page.evaluate('positionCalls')
        self.assertEqual(calls[:4], [1, 950, 951, 952])
        self.assertEqual(calls.count(1), 1)
        self.assertEqual(calls[:4], [1, 950, 951, 952])
        self.assertTrue(all(page in [1, 950, 951, 952, 953] for page in calls))
        self.assertEqual(self.page.evaluate('STATE.results[95000].File'), 'paging-95000')
        self.assertEqual(self.page.locator('#current-result-position').input_value(), '95001')

    def test_escape_and_unchanged_blur_do_not_jump(self):
        self.input_position(95001, 'Escape')
        self.assertEqual(self.page.evaluate('positionCalls'), [])
        self.assertEqual(self.page.locator('#current-result-position').input_value(), '1')
        self.page.locator('#edit-result-position').click()
        self.page.locator('#current-result-position').blur()
        self.assertEqual(self.page.evaluate('positionCalls'), [])
        self.input_position('not-a-number')
        self.assertEqual(self.page.locator('#current-result-position').input_value(), '1')

    def test_fractional_row_boundary_does_not_jump_to_previous_record(self):
        result = self.page.evaluate('''()=>{
          VSCROLL.heights[0]+=0.25;VSCROLL.heightsDirty=true;
          const target=getVirtualOffset(50);
          setResultScrollTop(target);
          return {index:findVirtualIndex(getResultScrollTop()),error:getResultScrollTop()-target};
        }''')
        self.assertEqual(result['index'], 50)
        self.assertGreaterEqual(result['error'], 0)
        self.assertLess(result['error'], 1)

    def test_failed_jump_keeps_rows_and_toolbar_retry_reuses_target(self):
        self.page.set_viewport_size({'width': 390, 'height': 844})
        self.page.evaluate('STATE.isMobile=true;applyMobileMode();failPosition=true')
        self.input_position(95001)
        self.page.wait_for_function('positionRestoration.current?.failed')
        self.assertTrue(self.page.locator('#load-info .result-position-actions #retry-position-btn').is_visible())
        self.assertTrue(self.page.locator('#cancel-position-btn').is_hidden())
        self.assertTrue(self.page.locator('#restart-position-btn').is_hidden())
        self.assertEqual(self.page.locator('#results-container').evaluate('(e)=>getComputedStyle(e).visibility'), 'visible')
        self.assertGreater(self.page.locator('.result-item').count(), 0)
        self.assertTrue(self.page.locator('#retry-position-btn').evaluate('''el=>{
          const box=el.getBoundingClientRect(),bar=document.getElementById('load-info').getBoundingClientRect();
          return box.left>=bar.left && box.right<=bar.right && box.bottom<=bar.bottom;
        }'''))
        self.page.evaluate('failPosition=false')
        self.page.locator('#retry-position-btn').click()
        self.wait_position(95000)
        self.assertTrue(self.page.locator('#search-position-status').is_hidden())

    def test_new_search_cancels_stalled_jump_and_keeps_top_after_late_response(self):
        self.page.evaluate('blockPosition=true')
        self.input_position(95001)
        self.page.wait_for_function('!!window.releasePosition')
        self.assertTrue(self.page.locator('#cancel-position-btn').is_hidden())
        self.page.locator('#search-input').press('Enter')
        self.page.wait_for_function('!STATE.isLoading && !positionRestoration.current')
        self.page.evaluate('blockPosition=false;releasePosition()')
        self.page.wait_for_timeout(100)
        self.assertEqual(self.page.evaluate('findVirtualIndex(getResultScrollTop())'), 0)
        self.assertTrue(self.page.locator('#return-to-position-btn').is_hidden())

    def test_position_response_before_query_debounce_keeps_new_draft(self):
        self.page.evaluate('blockPosition=true')
        self.input_position(95001)
        self.page.wait_for_function('!!window.releasePosition')
        self.page.clock.install()
        self.page.clock.pause_at(self.page.evaluate('Date.now() + 100'))
        search_input = self.page.locator('#search-input')
        search_input.fill('paging-latest')
        # The completion should keep only the query debounce, not a pending size edit.
        self.page.evaluate('''()=>{
          DOM.filterMinSize.value='7';
          DOM.filterMinSize.dispatchEvent(new Event('input',{bubbles:true}));
        }''')
        self.assertEqual(self.page.evaluate('[STATE.query, searchTimer !== null, sizeFilterTimer !== null]'),
                         ['paging-ui', True, True])
        self.page.clock.run_for(50)
        self.page.evaluate('blockPosition=false;releasePosition()')
        self.wait_position(95000)
        self.assertEqual(self.page.evaluate('[DOM.searchInput.value, STATE.query, searchTimer !== null, sizeFilterTimer]'),
                         ['paging-latest', 'paging-ui', True, None])

        self.page.clock.run_for(49)
        self.assertEqual(self.page.evaluate('STATE.query'), 'paging-ui')
        self.page.clock.run_for(1)
        self.assertEqual(self.page.evaluate('STATE.query'), 'paging-latest')
        self.page.clock.resume()
        self.page.wait_for_function('resultSnapshots.displayed?.key === getSearchViewKey()')
        self.wait_position(0)
        self.assertIsNone(self.page.evaluate('STATE.filterMinSize'))
        self.assertTrue(self.page.locator('#return-to-position-btn').is_hidden())

    def test_returning_to_position_reuses_retained_snapshot_without_window_requests(self):
        self.input_position(95001)
        self.wait_position(95000)
        before = self.page.evaluate('''() => ({
          heights: VSCROLL.heights.length, results: STATE.results.length,
          loaded: Object.keys(STATE.results).length,
          scroll: getResultScrollTop()
        })''')
        self.page.evaluate('positionCalls.length=0')
        self.page.locator('#restart-position-btn').click()
        self.wait_position(0)
        retained = self.page.evaluate('''() => {
          const snapshot = resultSnapshots.snapshots.get(getSearchViewKey());
          return {
            results: snapshot.results.length,
            loaded: Object.keys(snapshot.results).filter(index => snapshot.results[index]).length,
            scroll: snapshot.scroll
          };
        }''')
        self.page.evaluate('''() => {
          prefetchNextPage = () => {};
          scheduleBottomLoad = () => {};
          positionCalls.length = 0;
        }''')
        self.page.locator('#return-to-position-btn').click()
        self.wait_position(95000)
        after = self.page.evaluate('''() => ({
          heights: VSCROLL.heights.length, results: STATE.results.length,
          loaded: Object.keys(STATE.results).length, scroll: getResultScrollTop(),
          calls: [...positionCalls], placeholders: DOM.resultsList.querySelectorAll('.result-window-placeholder').length,
          skeletons: DOM.resultsList.querySelectorAll('.result-skeleton-item').length,
          restoring: !!positionRestoration.current, win: !!resultWindows.current
        })''')
        self.assertNotIn(1, after['calls'], 'return must not run a server position lookup')
        self.assertGreaterEqual(after['loaded'], retained['loaded'])
        self.assertLessEqual(after['results'], retained['results'] + 100)
        self.assertEqual(after['placeholders'], 0)
        self.assertEqual(after['skeletons'], 0)
        self.assertFalse(after['restoring'])
        self.assertTrue(after['win'])
        self.assertAlmostEqual(after['scroll'], before['scroll'], delta=2)

    def test_returning_to_scrolled_position_keeps_loaded_prefix_without_full_height(self):
        self.page.evaluate('setResultScrollTop(getVirtualOffset(90)+3);renderVisible()')
        self.page.wait_for_function('STATE.results.length>100 && !STATE.isLoading')
        self.page.evaluate('saveSearchPosition();saveSearchViewSnapshot()')
        before = self.page.evaluate('''() => {
          const snapshot = resultSnapshots.snapshots.get(getSearchViewKey());
          return {results: snapshot.results.length, heights: VSCROLL.heights.length,
            scroll: getResultScrollTop(), window: snapshot.window};
        }''')
        self.assertIsNone(before['window'])
        self.page.evaluate('positionCalls.length=0')
        self.page.locator('#restart-position-btn').click()
        self.wait_position(0)
        self.page.evaluate('''() => {
          prefetchNextPage = () => {};
          scheduleBottomLoad = () => {};
          positionCalls.length = 0;
        }''')
        self.page.locator('#return-to-position-btn').click()
        self.page.wait_for_function('''() => !positionRestoration.current &&
          findVirtualIndex(getResultScrollTop())===90 && !!STATE.results[90]''')
        after = self.page.evaluate('''() => ({
          heights: VSCROLL.heights.length, results: STATE.results.length,
          loaded: Object.keys(STATE.results).filter(index => STATE.results[index]).length,
          scroll: getResultScrollTop(), calls: [...positionCalls], win: !!resultWindows.current,
          placeholders: DOM.resultsList.querySelectorAll('.result-window-placeholder').length,
          skeletons: DOM.resultsList.querySelectorAll('.result-skeleton-item').length
        })''')
        self.assertEqual(after['calls'], [])
        self.assertFalse(after['win'])
        self.assertLess(after['heights'], self.page.evaluate('STATE.total'))
        self.assertLessEqual(after['heights'], before['results'] + 100)
        self.assertEqual(after['heights'], after['results'])
        self.assertEqual(after['loaded'], after['results'])
        self.assertEqual(after['placeholders'], 0)
        self.assertEqual(after['skeletons'], 0)
        self.assertAlmostEqual(after['scroll'], before['scroll'], delta=2)

    def test_normal_search_offers_fixed_position_and_scroll_dismisses_it(self):
        self.input_position(95001)
        self.wait_position(95000)
        self.store_position()
        self.page.evaluate('doSearch()')
        self.page.wait_for_function('!STATE.isLoading && !positionRestoration.current')
        self.assertEqual(self.page.evaluate('getResultScrollTop()'), 0)
        self.assertTrue(self.page.locator('#load-info #return-to-position-btn').is_visible())
        self.page.evaluate('saveSearchPosition()')
        self.assertEqual(self.page.evaluate('positionPersistence.positions.get(getSearchViewKey()).index'), 95000)
        self.page.locator('#return-to-position-btn').click()
        self.wait_position(95000)
        self.page.evaluate('doSearch()')
        self.page.wait_for_function('!STATE.isLoading && !positionRestoration.current')
        self.page.evaluate('setResultScrollTop(300)')
        self.page.wait_for_timeout(100)
        self.assertTrue(self.page.locator('#return-to-position-btn').is_visible())
        self.page.locator('#results-container').hover()
        self.page.mouse.wheel(0, 400)
        self.page.wait_for_timeout(150)
        self.assertTrue(self.page.locator('#return-to-position-btn').is_visible())
        self.page.mouse.wheel(0, 1600)
        self.page.wait_for_function('searchPositionControls.target===null')
        self.page.evaluate('setResultScrollTop(0)')
        self.assertTrue(self.page.locator('#return-to-position-btn').is_hidden())

    def test_query_switch_and_history_restore_do_not_leave_stale_intent(self):
        self.input_position(95001)
        self.wait_position(95000)
        self.store_position()
        self.page.evaluate("doSearch();addHistoryItem('paging-ui')")
        self.page.wait_for_function('!STATE.isLoading')
        self.page.evaluate("STATE.query='paging-other';doSearch()")
        self.page.wait_for_function('!STATE.isLoading')
        self.assertTrue(self.page.locator('#return-to-position-btn').is_hidden())
        self.page.evaluate('DOM.searchInput.focus();getSearchHistoryController().renderDropdown()')
        self.page.locator('.history-item[data-query="paging-ui"]').click()
        self.wait_position(95000)
        self.page.locator('#search-input').press('Enter')
        self.page.wait_for_function('!STATE.isLoading && !positionRestoration.current')
        self.assertEqual(self.page.evaluate('getResultScrollTop()'), 0)

    def test_pending_size_filter_cannot_interrupt_return(self):
        self.input_position(95001)
        self.wait_position(95000)
        self.page.locator('#restart-position-btn').click()
        self.wait_position(0)
        self.page.evaluate('''()=>{
          readSearchViewport=async()=>null;
          resultSnapshots.snapshots.clear();
          blockPosition=true;positionCalls=[];
          DOM.filterMinSize.value='7';
          DOM.filterMinSize.dispatchEvent(new Event('input',{bubbles:true}));
          DOM.returnToPositionBtn.click();
          window.explicitReturn=positionRestoration.current;
        }''')
        self.page.wait_for_function('!!window.releasePosition')
        self.assertIsNone(self.page.evaluate('sizeFilterTimer'))
        self.assertEqual(self.page.locator('#filter-min-size').input_value(), '')
        self.page.wait_for_timeout(550)
        self.assertTrue(self.page.evaluate('positionRestoration.current === explicitReturn'))
        self.assertEqual(self.page.evaluate('positionCalls'), [1])
        self.page.evaluate('blockPosition=false;releasePosition()')
        self.wait_position(95000)
        self.page.wait_for_timeout(600)
        self.wait_position(95000)
        self.assertIsNone(self.page.evaluate('STATE.filterMinSize'))
        self.assertIsNone(self.page.evaluate('sizeFilterTimer'))

    def test_reload_without_viewport_starts_at_top_with_return_button(self):
        self.input_position(95001)
        self.wait_position(95000)
        self.store_position(clear_viewport=True)
        # Suppress pagehide saving so it cannot recreate the deliberately absent viewport.
        self.page.evaluate('resultSnapshots.clearDisplayed()')
        self.page.add_init_script("pagingTotal=100000;pagingMode='normal'")
        self.page.reload(wait_until='domcontentloaded')
        self.page.wait_for_function('!STATE.isLoading && STATE.results.length>0')
        self.assertEqual(self.page.evaluate('getResultScrollTop()'), 0)
        self.assertFalse(self.page.evaluate('!!positionRestoration.current'))
        self.assertTrue(self.page.locator('#return-to-position-btn').is_visible())

    def test_sort_round_trip_restores_each_position_then_enter_starts_at_top(self):
        self.input_position(95001)
        self.wait_position(95000)
        self.page.locator('#sort-select').select_option('name')
        self.wait_position(0)
        self.input_position(5001)
        self.wait_position(5000)
        self.page.locator('#sort-select').select_option('relevance')
        self.wait_position(95000)
        self.page.locator('#sort-select').select_option('name')
        self.wait_position(5000)
        self.page.locator('#search-input').fill('paging-ui')
        self.page.locator('#search-input').press('Enter')
        self.wait_position(0)
        self.page.wait_for_timeout(150)
        self.assertEqual(self.page.evaluate('getResultScrollTop()'), 0)

    def test_filter_round_trip_restores_saved_position_after_snapshot_eviction(self):
        self.input_position(95001)
        self.wait_position(95000)
        self.page.evaluate('''()=>{
          DOM.searchFoldersToggle.checked=false;
          DOM.searchFoldersToggle.dispatchEvent(new Event('change',{bubbles:true}));
        }''')
        self.wait_position(0)
        self.page.evaluate('resultSnapshots.snapshots.clear();positionCalls=[]')
        self.page.evaluate('''()=>{
          DOM.searchFoldersToggle.checked=true;
          DOM.searchFoldersToggle.dispatchEvent(new Event('change',{bubbles:true}));
        }''')
        self.wait_position(95000)
        self.assertEqual(self.page.evaluate('positionCalls.slice(0,4)'), [1,950,951,952])

    def test_typing_existing_query_starts_at_top_after_filter_restore(self):
        self.input_position(95001)
        self.wait_position(95000)
        self.page.locator('#search-input').fill('paging-other')
        self.page.wait_for_function('STATE.query==="paging-other" && !STATE.isLoading')
        self.wait_position(0)
        self.page.locator('#search-input').fill('paging-ui')
        self.page.wait_for_function('STATE.query==="paging-ui" && !STATE.isLoading')
        self.wait_position(0)
        self.assertTrue(self.page.locator('#return-to-position-btn').is_visible())

    def test_typing_cancels_pending_filter_restore_and_ignores_late_response(self):
        self.input_position(95001)
        self.wait_position(95000)
        self.page.locator('#sort-select').select_option('name')
        self.wait_position(0)
        self.page.evaluate('resultSnapshots.snapshots.clear();blockPosition=true')
        self.page.locator('#sort-select').select_option('relevance')
        self.page.wait_for_function('!!window.releasePosition')
        self.page.locator('#search-input').fill('paging-latest')
        self.page.wait_for_function('STATE.query==="paging-latest" && !STATE.isLoading && !positionRestoration.current')
        self.page.evaluate('blockPosition=false;releasePosition()')
        self.page.wait_for_timeout(100)
        self.wait_position(0)
        self.assertEqual(self.page.evaluate('resultSnapshots.displayed.key'), self.page.evaluate('getSearchViewKey()'))

    def test_pending_filter_timer_does_not_restart_explicit_position_restore(self):
        self.input_position(95001)
        self.wait_position(95000)
        self.page.locator('#sort-select').select_option('name')
        self.wait_position(0)
        self.page.evaluate('''()=>{
          resultSnapshots.snapshots.clear();positionCalls=[];blockPosition=true;
          readSearchViewport=async()=>null;
          scheduleFilterSearch();
        }''')
        self.page.locator('#sort-select').select_option('relevance')
        self.page.wait_for_function('!!window.releasePosition')
        self.page.wait_for_timeout(250)
        self.assertEqual(self.page.evaluate('positionCalls'), [1])
        self.page.evaluate('blockPosition=false;releasePosition()')
        self.wait_position(95000)

    def test_debounced_extension_filter_and_clear_all_restore_positions(self):
        self.input_position(95001)
        self.wait_position(95000)
        self.page.evaluate('''()=>{
          STATE.filterExtensions=['txt'];scheduleFilterSearch();
        }''')
        self.page.wait_for_function('!filterSearchTimer && !STATE.isLoading')
        self.wait_position(0)
        self.input_position(5001)
        self.wait_position(5000)
        self.page.locator('#clear-filters-btn').click()
        self.wait_position(95000)
        self.page.evaluate('''()=>{
          STATE.filterExtensions=['txt'];scheduleFilterSearch();
        }''')
        self.page.wait_for_function('!filterSearchTimer && !STATE.isLoading')
        self.wait_position(5000)

    def test_reload_cached_viewport_is_visible_before_blocked_validation(self):
        self.input_position(95001)
        self.wait_position(95000)
        self.store_position()
        self.page.add_init_script('''document.addEventListener('DOMContentLoaded',()=>{
          const original=fetchPositionPage;
          fetchPositionPage=async(...args)=>{
            if(args[1]===1)await new Promise(resolve=>window.releaseValidation=resolve);
            return original(...args);
          };
        })''')
        self.page.reload(wait_until='domcontentloaded')
        self.page.wait_for_function('positionRestoration.current?.preview && !!window.releaseValidation')
        self.assertEqual(self.page.evaluate('findVirtualIndex(getResultScrollTop())'), 95000)
        self.assertEqual(self.page.locator('#results-container').evaluate('(e)=>getComputedStyle(e).visibility'), 'visible')
        self.assertEqual(self.page.evaluate('STATE.results[95000].File'), 'paging-95000')
        self.assertTrue(self.page.locator('#load-info #restart-position-btn').is_visible())

    def test_footer_controls_keep_layout_and_latest_return_target(self):
        for width in [1280, 390, 320]:
            with self.subTest(width=width):
                self.page.set_viewport_size({'width': width, 'height': 844})
                self.page.evaluate('STATE.isMobile=innerWidth<600;applyMobileMode();setResultScrollTop(0);updateLoadInfo()')
                self.assertTrue(self.page.locator('#restart-position-btn').is_hidden())
                before = self.page.locator('#load-info').bounding_box()
                self.input_position(51)
                self.wait_position(50)
                self.assertTrue(self.page.locator('#load-info #restart-position-btn').is_visible())
                self.page.locator('#restart-position-btn').click()
                self.wait_position(0)
                self.assertTrue(self.page.locator('#restart-position-btn').is_hidden())
                self.assertTrue(self.page.locator('#load-info #return-to-position-btn').is_visible())
                after = self.page.locator('#load-info').bounding_box()
                self.assertEqual(before['height'], after['height'])
                self.assert_footer_alignment()
                self.assertTrue(self.page.locator('.result-position-actions').evaluate('''e=>{
                  const a=e.getBoundingClientRect(), b=document.querySelector('.result-position-count').getBoundingClientRect();
                  return a.right<=innerWidth && a.left>=0 && (a.left>=b.right || a.top>=b.bottom);
                }'''))
                self.page.locator('#return-to-position-btn').click()
                self.wait_position(50)
                self.page.evaluate('setResultScrollTop(getVirtualOffset(60));renderVisible()')
                self.page.locator('#restart-position-btn').click()
                self.wait_position(0)
                self.assertEqual(self.page.evaluate('searchPositionControls.target.index'), 60)
                self.page.locator('#return-to-position-btn').click()
                self.wait_position(60)

    def assert_footer_alignment(self):
        result = self.page.locator('#load-info').evaluate('''bar=>{
          const box=bar.getBoundingClientRect(), count=bar.querySelector('.result-position-count').getBoundingClientRect();
          const buttons=[...bar.querySelectorAll('.result-position-actions button')];
          const visible=buttons.filter(b=>!b.hidden).map(b=>b.getBoundingClientRect());
          return {center:Math.abs(count.left+count.width/2-box.left-box.width/2),
            hiddenWidths:buttons.filter(b=>b.hidden).map(b=>b.getBoundingClientRect().width),
            right:Math.max(...visible.map(b=>b.right)),edge:box.right-8,
            overlap:visible.some(b=>b.left<count.right && b.right>count.left && b.top<count.bottom && b.bottom>count.top)};
        }''')
        self.assertLessEqual(result['center'], 1)
        self.assertFalse(result['overlap'])
        self.assertTrue(all(width == 0 for width in result['hiddenWidths']))
        self.assertAlmostEqual(result['right'], result['edge'], delta=1)

    def test_both_footer_buttons_use_left_and_right_on_narrow_screens(self):
        for width in [1280, 390, 320]:
            self.page.set_viewport_size({'width': width, 'height': 844})
            self.page.evaluate('STATE.isMobile=innerWidth<600;applyMobileMode()')
            self.input_position(51)
            self.wait_position(50)
            self.page.locator('#restart-position-btn').click()
            self.wait_position(0)
            self.page.evaluate('setResultScrollTop(40);renderVisible();updateLoadInfo()')
            self.assertTrue(self.page.locator('#restart-position-btn').is_visible())
            self.assertTrue(self.page.locator('#return-to-position-btn').is_visible())
            self.assert_footer_alignment()
            if width < 460:
                self.assertTrue(self.page.locator('#restart-position-btn').evaluate('e=>e.getBoundingClientRect().right<=document.querySelector(".result-position-count").getBoundingClientRect().left'))

    def test_back_to_top_does_not_flash_beside_return_button(self):
        self.input_position(51)
        self.wait_position(50)
        self.page.evaluate('''()=>{
          window.positionButtonStates=[];
          const capture=()=>positionButtonStates.push({
            top:DOM.backToTopBtn.hidden,
            returnButton:DOM.returnToPositionBtn.hidden,
          });
          window.positionButtonObserver=new MutationObserver(capture);
          for(const button of [DOM.backToTopBtn,DOM.returnToPositionBtn])
            positionButtonObserver.observe(button,{attributes:true,attributeFilter:['hidden']});
          capture();
        }''')
        self.page.locator('#restart-position-btn').click()
        self.wait_position(0)
        self.page.wait_for_timeout(50)
        states = self.page.evaluate('''()=>{
          positionButtonObserver.disconnect();
          return positionButtonStates;
        }''')
        self.assertFalse(any(not state['top'] and not state['returnButton'] for state in states))

    def test_top_controls_update_without_waiting_for_animation_frame(self):
        self.input_position(51)
        self.wait_position(50)
        self.assertTrue(self.page.evaluate('''()=>{
          document.dispatchEvent(new Event('visibilitychange'));
          setResultScrollTop(0);
          return DOM.backToTopBtn.hidden;
        }'''))
        self.assertTrue(self.page.evaluate('''()=>{
          setResultScrollTop(getVirtualOffset(50));renderVisible();
          scrollTicking=true;
          DOM.resultsContainer.scrollTop=0;
          DOM.resultsContainer.dispatchEvent(new Event('scroll'));
          return DOM.backToTopBtn.hidden;
        }'''))

    def test_top_control_stays_after_long_scroll_and_hides_only_at_top(self):
        self.input_position(95001)
        self.wait_position(95000)
        button = self.page.locator('#restart-position-btn')
        self.assertTrue(button.is_visible())
        self.page.evaluate('recoverScrollState(); renderVisible(); updateLoadInfo()')
        self.page.wait_for_timeout(350)
        self.assertTrue(button.is_visible())
        self.page.locator('#results-container').hover()
        self.page.mouse.wheel(0, 2000)
        self.page.wait_for_timeout(200)
        self.assertTrue(button.is_visible())
        self.page.evaluate('setResultScrollTop(0)')
        self.page.wait_for_function('document.getElementById("restart-position-btn").hidden')
        self.assertTrue(button.is_hidden())
