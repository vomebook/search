"""Explicit offline browser acceptance for PDF demand recovery and disk text reuse."""
import contextlib
import functools
import http.server
import json
import os
import re
from pathlib import Path
import threading
import unittest
from urllib.parse import urlencode

from playwright.sync_api import sync_playwright

ROOT = Path(os.environ.get("READER_PDF_FOLLOWUP_ROOT", Path(__file__).resolve().parents[3]))
PREFIX = "/search" if '/search/static/' in (ROOT / 'static/reader.html').read_text() else ""
ENGINE = '''export const GlobalWorkerOptions={};export class PDFWorker{promise=Promise.resolve();destroy(){}}
export function getDocument(options){return {promise:(async()=>{
  const response=await fetch(options.url);const version=await response.text();window.__textCalls={};
  return {numPages:12,getOutline:async()=>null,getPage:async number=>{
    if(number===2&&window.__holdSecond&&!window.__releasedSecond){
      window.__blockedSecond=true;await new Promise(resolve=>{window.__releaseSecond=()=>{window.__releasedSecond=true;resolve();};});}
    return {getViewport:({scale})=>({width:600*scale,height:800*scale}),
      getTextContent:async()=>{__textCalls[number]=(__textCalls[number]||0)+1;
        return {items:[{str:'needle'+version+' page '+number+' 手机 手。机',transform:[12,0,0,12,20,40]}],styles:{}};},
      render:({canvasContext:ctx})=>{ctx.fillStyle='white';ctx.fillRect(0,0,ctx.canvas.width,ctx.canvas.height);
        ctx.fillStyle='black';ctx.fillText('PDF '+number,20,40);return {promise:Promise.resolve(),cancel(){}};}};}};
})(),destroy(){}};}'''


class PdfFollowupTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        stack = contextlib.ExitStack()
        cls.addClassCleanup(stack.close)
        class Handler(http.server.SimpleHTTPRequestHandler):
            def do_GET(self):
                if self.path.startswith('/search/'):
                    self.path = self.path[len('/search'):]
                super().do_GET()
            def guess_type(self, path):
                return 'text/javascript' if path.endswith(('.mjs','.js')) else super().guess_type(path)
            def log_message(self, *_args):
                pass
        server = http.server.ThreadingHTTPServer(('127.0.0.1',0),functools.partial(Handler,directory=str(ROOT)))
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True)
        thread.start()
        cls.addClassCleanup(lambda:(server.shutdown(),server.server_close(),thread.join(3)))
        cls.origin = f'http://127.0.0.1:{server.server_port}'
        playwright = stack.enter_context(sync_playwright())
        cls.browser = playwright.chromium.launch(headless=True,args=['--no-sandbox'])
        cls.addClassCleanup(cls.browser.close)

    def setUp(self):
        self.context = self.browser.new_context(viewport=dict(width=390,height=844),service_workers='block')
        self.addCleanup(self.context.close)
        self.context.route('**/*',lambda route:route.continue_() if route.request.url.startswith(self.origin+'/') else route.abort())
        self.page = self.context.new_page()
        self.page.set_default_timeout(8000)
        self.errors = []
        self.page.on('pageerror',lambda error:self.errors.append(str(error)))
        self.addCleanup(lambda:self.assertEqual(self.errors,[]))
        self.version = 'A'
        self.weak_validator = False
        self.page.route('**/static/vendor/pdf.min.*.mjs',lambda route:route.fulfill(content_type='text/javascript',body=ENGINE))
        self.page.route('**/api/reader-content**',lambda route:route.fulfill(content_type='application/pdf',body=self.version,
            headers={'ETag':('W/' if self.weak_validator else '')+'"book-'+self.version+'"','Content-Length':'1','Access-Control-Allow-Origin':'*',
                     'Access-Control-Expose-Headers':'ETag,Content-Length'}))

    def open(self):
        self.page.goto(self.origin+PREFIX+'/static/reader.html?'+urlencode(dict(
            url='https://huggingface.co/datasets/VoiceOfML/Test/resolve/main/persistent.pdf',ext='pdf')))
        self.page.wait_for_function("()=>document.documentElement.dataset.readerPhase==='ready'")

    def test_pdf_canvas_matches_physical_width_across_mobile_and_desktop(self):
        # Same simulated 1440 physical pixels, different CSS viewport and DPR.
        cdp = self.context.new_cdp_session(self.page)
        for width, ratio, mobile in [(360, 4, True), (980, 1440 / 980, False)]:
            with self.subTest(width=width, mobile=mobile):
                cdp.send('Emulation.setDeviceMetricsOverride', dict(
                    width=width, height=900, deviceScaleFactor=ratio, mobile=mobile))
                self.page.add_init_script("Object.defineProperty(navigator, 'deviceMemory', {value: 2})")
                self.open()
                canvas = self.page.locator('.reader-page[data-page="1"] canvas.ready').first
                pixels, css_width, dpr = canvas.evaluate('node => [node.width, node.getBoundingClientRect().width, devicePixelRatio]')
                self.assertAlmostEqual(dpr, ratio, places=4)
                self.assertLessEqual(abs(pixels - css_width * dpr), 2)
                self.assertGreater(pixels, 1300)

    def search(self, query, total):
        self.page.locator('#history').click()
        self.page.locator('#full-search-toggle').click()
        self.page.locator('#full-search-input').fill(query)
        self.page.wait_for_function("total=>document.querySelector('#full-search-status').textContent===total+' 个结果'",arg=total)

    def test_pdf_outline_lookups_do_not_block_page_rendering_or_reorder_the_toc(self):
        engine = ENGINE.replace('getOutline:async()=>null', '''getOutline:async()=>[
          {title:'Slow first',dest:'slow',items:[{title:'Nested',dest:'nested'}]},
          {title:'Third',dest:[{num:2}]}, {title:'Broken',dest:'broken'},
          {title:'Last',dest:[3]},
        ],getDestination:async name=>{
          if(name==='slow') await new Promise(resolve=>{window.__releaseOutline=resolve;});
          if(name==='broken') throw new Error('Missing PDF destination');
          return [name==='nested'?1:0];
        },getPageIndex:async ref=>{window.__outlineRefRead=true;return ref.num;}''')
        self.page.unroute('**/static/vendor/pdf.min.*.mjs')
        self.page.route('**/static/vendor/pdf.min.*.mjs', lambda route: route.fulfill(
            content_type='text/javascript', body=engine))
        def expose(route):
            response = route.fetch()
            route.fulfill(response=response, body=response.text() + '\nwindow.__tocEntries=()=>navigationState.tocEntries;')
        self.page.route('**/static/reader.js*', expose)
        self.open()
        self.page.wait_for_function('()=>window.__releaseOutline && window.__outlineRefRead')
        self.page.locator('.reader-page[data-page="1"] canvas.ready').first.wait_for(state='visible')
        self.assertEqual(self.page.evaluate('__tocEntries().length'), 0)
        self.page.evaluate('__releaseOutline()')
        self.page.wait_for_function('()=>__tocEntries().length===5')
        entries = self.page.evaluate('__tocEntries().map(e=>[e.label,e.depth,e.page])')
        self.assertEqual(entries, [['Slow first · 第 1 页', 0, 1], ['Nested · 第 2 页', 1, 2],
                                   ['Third · 第 3 页', 0, 3], ['Broken', 0, None], ['Last · 第 4 页', 0, 4]])
        self.page.locator('#toc-list [data-toc-index="2"] [role="link"]').dispatch_event('click')
        self.page.wait_for_function('()=>Number(document.querySelector("#page-number").value)===3')
        self.assertFalse(self.page.evaluate('()=>__tocEntries()[3].activate()'))

    def test_pdf_progress_restore_button_returns_to_previous_view(self):
        self.open()
        self.page.evaluate('''()=>{
          const shell=document.querySelector('.reader-page[data-page="3"]'),viewport=document.querySelector('#viewport');
          viewport.scrollTop+=shell.getBoundingClientRect().top-viewport.getBoundingClientRect().top+10;
          viewport.dispatchEvent(new Event('scroll'));
        }''')
        before=self.page.locator('#viewport').evaluate('node=>node.scrollTop')
        self.assertGreater(before, 100)
        if self.page.locator('#history').get_attribute('aria-expanded') != 'true':
            self.page.locator('#history').click()
        slider=self.page.get_by_role('slider',name='阅读进度')
        slider.press('End')
        self.page.wait_for_function('before=>document.querySelector("#viewport").scrollTop>before+100',arg=before)
        button=self.page.get_by_role('button',name='撤销进度调整',exact=True)
        button.click()
        self.page.wait_for_function('before=>Math.abs(document.querySelector("#viewport").scrollTop-before)<2',arg=before)
        self.assertTrue(button.is_hidden())

    def test_no_text_search_is_hidden_only_after_every_native_page_is_checked(self):
        engine=ENGINE.replace('numPages:12','numPages:3').replace(
            "return {items:[{str:'needle'+version+' page '+number+' 手机 手。机',transform:[12,0,0,12,20,40]}],styles:{}};",
            "if(number===3) await new Promise(resolve=>window.__releaseLast=resolve); return {items:[],styles:{}};")
        self.page.unroute('**/static/vendor/pdf.min.*.mjs')
        self.page.route('**/static/vendor/pdf.min.*.mjs',lambda route:route.fulfill(content_type='text/javascript',body=engine))
        self.open()
        self.page.wait_for_function('()=>!!window.__releaseLast')
        self.assertFalse(self.page.locator('#full-search-toggle').evaluate('n=>n.hidden'))
        self.page.evaluate('__releaseLast()')
        self.page.wait_for_function("()=>document.querySelector('#full-search-toggle').hidden")

    def test_text_on_later_native_page_keeps_full_search_available(self):
        engine=ENGINE.replace('numPages:12','numPages:3').replace(
            "return {items:[{str:'needle'+version+' page '+number+' 手机 手。机',transform:[12,0,0,12,20,40]}],styles:{}};",
            "return {items:number===3?[{str:'later searchable text',transform:[12,0,0,12,20,40]}]:[],styles:{}};")
        self.page.unroute('**/static/vendor/pdf.min.*.mjs')
        self.page.route('**/static/vendor/pdf.min.*.mjs',lambda route:route.fulfill(content_type='text/javascript',body=engine))
        self.open()
        self.page.wait_for_function('()=>Object.keys(window.__textCalls||{}).length===3')
        self.assertFalse(self.page.locator('#full-search-toggle').evaluate('n=>n.hidden'))
        self.search('later',1)

    def test_dense_pdf_matches_are_visible_before_later_page_finishes(self):
        engine = ENGINE.replace(
            "return {items:[{str:'needle'+version+' page '+number+' 手机 手。机',transform:[12,0,0,12,20,40]}],styles:{}};",
            """if(number===3&&!window.__denseReleased)
              await new Promise(resolve=>{window.__releaseDensePage=()=>{window.__denseReleased=true;resolve();};});
            const text=number===2?'needle '.repeat(50)+'needle final-hit':'unmatched page '+number;
            return {items:[{str:text,transform:[12,0,0,12,20,40]}],styles:{}};""")
        self.assertNotEqual(engine, ENGINE)
        self.page.unroute('**/static/vendor/pdf.min.*.mjs')
        self.page.route('**/static/vendor/pdf.min.*.mjs', lambda route: route.fulfill(
            content_type='text/javascript', body=engine))
        self.open()
        self.page.locator('#history').click()
        self.page.locator('#full-search-toggle').click()
        self.page.locator('#full-search-input').fill('needle')
        self.page.wait_for_function('()=>!!window.__releaseDensePage')
        results = self.page.locator('.full-search-result')
        results.first.wait_for(state='visible')
        self.assertEqual(results.count(), 50)
        self.assertFalse(self.page.evaluate('Boolean(window.__denseReleased)'))
        self.assertIn('第 2 页', results.first.inner_text())
        self.assertIn('2 / 12 页', self.page.locator('#full-search-status').inner_text())
        self.page.evaluate('__releaseDensePage()')
        self.page.wait_for_function("()=>document.querySelector('#full-search-status').textContent==='51 个结果'")
        self.page.locator('#full-search-page-next').click()
        result = results.get_by_text('final-hit', exact=False)
        result.wait_for(state='visible')
        self.assertEqual(results.count(), 1)
        result.click()
        self.page.wait_for_function('()=>Number(document.querySelector("#page-number").value)===2')

    def test_retired_ocr_url_does_not_disable_native_pdf_text(self):
        self.page.goto(self.origin+PREFIX+'/static/reader.html?'+urlencode(dict(
            url='https://huggingface.co/datasets/VoiceOfML/Test/resolve/main/persistent.pdf',
            ext='pdf', ocr='https://voiceofml-search.hf.space/txt/old.txt')))
        self.page.wait_for_function("()=>document.documentElement.dataset.readerPhase==='ready'")
        self.assertEqual(self.page.locator('#ocr').count(), 0)
        self.search('needleA',12)

    def test_failed_text_extraction_does_not_hide_full_search(self):
        engine=ENGINE.replace('numPages:12','numPages:3').replace(
            "return {items:[{str:'needle'+version+' page '+number+' 手机 手。机',transform:[12,0,0,12,20,40]}],styles:{}};",
            "if(number===3) throw new Error('temporary text failure');return {items:[],styles:{}};")
        self.page.unroute('**/static/vendor/pdf.min.*.mjs')
        self.page.route('**/static/vendor/pdf.min.*.mjs',lambda route:route.fulfill(content_type='text/javascript',body=engine))
        self.open()
        self.page.wait_for_function('()=>!!window.__textCalls?.[3]')
        self.assertFalse(self.page.locator('#full-search-toggle').evaluate('n=>n.hidden'))

    def test_all_empty_while_search_is_open_shows_reason_then_hides_button(self):
        engine=ENGINE.replace('numPages:12','numPages:3').replace(
            "return {items:[{str:'needle'+version+' page '+number+' 手机 手。机',transform:[12,0,0,12,20,40]}],styles:{}};",
            "if(number===3) await new Promise(resolve=>window.__releaseLast=resolve); return {items:[],styles:{}};")
        self.page.unroute('**/static/vendor/pdf.min.*.mjs')
        self.page.route('**/static/vendor/pdf.min.*.mjs',lambda route:route.fulfill(content_type='text/javascript',body=engine))
        self.open()
        self.page.wait_for_function('()=>!!window.__releaseLast')
        self.page.locator('#history').click()
        self.page.locator('#full-search-toggle').click()
        self.assertTrue(self.page.locator('#full-search-view').is_visible())
        self.page.evaluate('__releaseLast()')
        self.assertTrue(self.page.locator('#full-search-view').is_visible())
        self.page.locator('#full-search-input').fill('anything')
        self.page.wait_for_function("()=>document.querySelector('#full-search-status').textContent==='此文件没有可搜索文字'")
        self.assertTrue(self.page.locator('#full-search-retry').is_hidden())
        self.page.locator('#full-search-toggle').click()
        self.assertTrue(self.page.locator('#full-search-view').is_hidden())
        self.assertTrue(self.page.locator('#full-search-toggle').evaluate('n=>n.hidden'))
        self.assertEqual(self.page.locator('#history').get_attribute('aria-expanded'),'true')
        self.assertNotEqual(self.page.evaluate('document.activeElement.id'),'full-search-toggle')

    def test_confirmed_empty_search_hides_when_switching_to_bookmarks(self):
        engine=ENGINE.replace('numPages:12','numPages:3').replace(
            "return {items:[{str:'needle'+version+' page '+number+' 手机 手。机',transform:[12,0,0,12,20,40]}],styles:{}};",
            "if(number===3) await new Promise(resolve=>window.__releaseLast=resolve); return {items:[],styles:{}};")
        self.page.unroute('**/static/vendor/pdf.min.*.mjs')
        self.page.route('**/static/vendor/pdf.min.*.mjs',lambda route:route.fulfill(content_type='text/javascript',body=engine))
        self.open()
        self.page.wait_for_function('()=>!!window.__releaseLast')
        self.page.locator('#history').click()
        self.page.locator('#full-search-toggle').click()
        self.page.evaluate('__releaseLast()')
        self.page.locator('#full-search-input').fill('anything')
        self.page.wait_for_function("()=>document.querySelector('#full-search-status').textContent==='此文件没有可搜索文字'")
        self.page.locator('#bookmarks-tab').click()
        self.assertTrue(self.page.locator('#full-search-view').is_hidden())
        self.assertTrue(self.page.locator('#full-search-toggle').evaluate('n=>n.hidden'))
        self.assertEqual(self.page.locator('#bookmarks-tab').get_attribute('aria-selected'),'true')
        self.assertEqual(self.page.locator('#history').get_attribute('aria-expanded'),'true')

    def test_confirmed_empty_search_restores_keyboard_focus_when_closed(self):
        engine=ENGINE.replace('numPages:12','numPages:3').replace(
            "return {items:[{str:'needle'+version+' page '+number+' 手机 手。机',transform:[12,0,0,12,20,40]}],styles:{}};",
            "if(number===3) await new Promise(resolve=>window.__releaseLast=resolve); return {items:[],styles:{}};")
        self.page.unroute('**/static/vendor/pdf.min.*.mjs')
        self.page.route('**/static/vendor/pdf.min.*.mjs',lambda route:route.fulfill(content_type='text/javascript',body=engine))
        self.open()
        self.page.wait_for_function('()=>!!window.__releaseLast')
        self.page.locator('#history').press('Enter')
        self.page.locator('#full-search-toggle').press('Enter')
        self.page.evaluate('__releaseLast()')
        self.page.locator('#full-search-input').fill('anything')
        self.page.wait_for_function("()=>document.querySelector('#full-search-status').textContent==='此文件没有可搜索文字'")
        self.page.locator('#full-search-toggle').focus()
        self.page.locator('#full-search-toggle').press('Enter')
        self.assertTrue(self.page.locator('#full-search-toggle').evaluate('n=>n.hidden'))
        self.assertEqual(self.page.evaluate('document.activeElement.id'),'history')

    def test_real_pdf_with_only_last_page_text_keeps_full_search(self):
        from tests.reader.browser.test_reader_speech import sparse_pdf
        self.page.unroute('**/static/vendor/pdf.min.*.mjs')
        self.page.unroute('**/api/reader-content**')
        self.page.route('**/api/reader-content**',lambda route:route.fulfill(
            content_type='application/pdf',body=sparse_pdf(8),headers={'Access-Control-Allow-Origin':'*'}))
        self.open()
        self.assertFalse(self.page.locator('#full-search-toggle').evaluate('n=>n.hidden'))
        self.search('Information Page Text',1)
        self.assertFalse(self.page.locator('#full-search-toggle').evaluate('n=>n.hidden'))

    def test_potential_external_text_keeps_search_even_if_native_pages_are_empty(self):
        engine=ENGINE.replace('numPages:12','numPages:1').replace(
            "return {items:[{str:'needle'+version+' page '+number+' 手机 手。机',transform:[12,0,0,12,20,40]}],styles:{}};",
            "return {items:[],styles:{}};")
        self.page.unroute('**/static/vendor/pdf.min.*.mjs')
        self.page.route('**/static/vendor/pdf.min.*.mjs',lambda route:route.fulfill(content_type='text/javascript',body=engine))
        source='https://huggingface.co/datasets/VoiceOfML/Test/resolve/main/persistent.pdf'
        self.page.goto(self.origin+PREFIX+'/static/reader.html?'+urlencode(dict(
            url=source,ext='pdf',ocr_manifest='https://voiceofml-search.hf.space/api/reader-bucket-resource?path=missing/ocr-manifest.json')))
        self.page.wait_for_function("()=>document.documentElement.dataset.readerPhase==='ready'")
        self.page.wait_for_function('()=>!!window.__textCalls?.[1]')
        self.assertFalse(self.page.locator('#full-search-toggle').evaluate('n=>n.hidden'))

    def test_prepared_pdf_text_evidence_does_not_scan_ahead_of_rendering(self):
        from tests.reader.browser.test_reader_speech import sparse_pdf, record_pdf_pages
        self.page.unroute('**/static/vendor/pdf.min.*.mjs')
        record_pdf_pages(self.page)
        self.page.unroute('**/api/reader-content**')
        self.page.route('**/api/reader-content**',lambda route:route.fulfill(
            content_type='application/pdf',body=sparse_pdf(40),headers={'Access-Control-Allow-Origin':'*'}))
        self.open()
        self.page.wait_for_function('()=>window.__pdfRecord?.text.length>0')
        self.page.wait_for_timeout(800)
        record=self.page.evaluate('window.__pdfRecord')
        self.assertFalse(set(record['text'])-set(record['drawn']),record)
        self.assertNotIn(40,record['text'])
        self.assertFalse(self.page.locator('#full-search-toggle').evaluate('n=>n.hidden'))

    def test_later_valid_text_restores_search_after_an_empty_observation(self):
        def instrument(route):
            response=route.fetch()
            route.fulfill(response=response,body=response.text()+'''
              window.__replaceExtractedText=async()=>{pdfTextContentCache.clear();pdfTextContentCacheBytes=0;
                return loadPdfTextContent(1,{getTextContent:async()=>({items:[{str:'recovered text'}],styles:{}})});};
            ''')
        self.page.route('**/static/reader.js*',instrument)
        engine=ENGINE.replace('numPages:12','numPages:1').replace(
            "return {items:[{str:'needle'+version+' page '+number+' 手机 手。机',transform:[12,0,0,12,20,40]}],styles:{}};",
            "return {items:[],styles:{}};")
        self.page.unroute('**/static/vendor/pdf.min.*.mjs')
        self.page.route('**/static/vendor/pdf.min.*.mjs',lambda route:route.fulfill(content_type='text/javascript',body=engine))
        self.open()
        self.page.wait_for_function("()=>document.querySelector('#full-search-toggle').hidden")
        self.page.evaluate('()=>window.__replaceExtractedText()')
        self.page.wait_for_function("()=>!document.querySelector('#full-search-toggle').hidden")

    def test_explicit_search_confirms_a_fully_empty_native_pdf(self):
        from tests.reader.browser.test_reader_speech import sparse_pdf
        self.page.unroute('**/static/vendor/pdf.min.*.mjs')
        self.page.unroute('**/api/reader-content**')
        empty=sparse_pdf(30)
        empty=empty.replace(b'Information Page Text.',b'                      ')
        def serve(route):
            route.fulfill(content_type='application/pdf',body=empty,headers={
                'ETag':'"all-empty-pdf"','Accept-Ranges':'bytes','Access-Control-Allow-Origin':'*',
                'Access-Control-Expose-Headers':'ETag,Accept-Ranges,Content-Length'})
        self.page.route('**/api/reader-content**',serve)
        self.open()
        self.page.locator('#history').click()
        self.page.locator('#full-search-toggle').click()
        self.page.locator('#full-search-input').fill('notfound')
        self.page.wait_for_function("()=>document.querySelector('#full-search-status').textContent==='此文件没有可搜索文字'",timeout=20000)
        self.page.locator('#full-search-toggle').click()
        self.assertTrue(self.page.locator('#full-search-toggle').evaluate('n=>n.hidden'))

    def test_empty_search_reuses_persistent_cache_on_reopen(self):
        from tests.reader.browser.test_reader_speech import sparse_pdf, record_pdf_pages
        self.page.unroute('**/static/vendor/pdf.min.*.mjs')
        record_pdf_pages(self.page)
        self.page.unroute('**/api/reader-content**')
        empty=sparse_pdf(30).replace(b'Information Page Text.',b'                      ')
        self.page.route('**/api/reader-content**',lambda route:route.fulfill(
            content_type='application/pdf',body=empty,headers={'ETag':'"all-empty-v1"',
              'Access-Control-Allow-Origin':'*','Access-Control-Expose-Headers':'ETag,Content-Length'}))
        self.open()
        self.page.locator('#history').click()
        self.page.locator('#full-search-toggle').click()
        self.page.locator('#full-search-input').fill('notfound')
        self.page.wait_for_function("()=>document.querySelector('#full-search-status').textContent==='此文件没有可搜索文字'",timeout=20000)
        self.page.wait_for_function("()=>VoiceOfMLReaderPdfDiagnostics.snapshot().cache?.writes>0",timeout=10000)
        self.page.wait_for_timeout(1000)
        self.page.reload(wait_until='domcontentloaded')
        self.page.wait_for_function("()=>document.documentElement.dataset.readerPhase==='ready'")
        self.page.locator('#history').click()
        self.page.locator('#full-search-toggle').click()
        self.page.locator('#full-search-input').fill('notfound')
        self.page.wait_for_function("()=>document.querySelector('#full-search-status').textContent==='此文件没有可搜索文字'",timeout=20000)
        self.assertGreater(self.page.evaluate('VoiceOfMLReaderPdfDiagnostics.snapshot().cache.hits'),0)
        self.page.locator('#bookmarks-tab').click()
        self.assertTrue(self.page.locator('#full-search-toggle').evaluate('n=>n.hidden'))

    def test_empty_evidence_from_cancelled_old_pdf_cannot_hide_new_document_search(self):
        def instrument(route):
            response=route.fetch()
            route.fulfill(response=response,body=response.text()+'''
              window.__replacePdfDuringTextProbe=async()=>{let release;
                const old=pdfDocument;const pending=loadPdfTextContent(99,{getTextContent:()=>new Promise(r=>release=r)});
                await new Promise(r=>setTimeout(r,0));pdfDocument={numPages:1};release({items:[],styles:{}});
                await pending;return {oldHidden:!!old.readerNoSearchableText,newHidden:!!pdfDocument.readerNoSearchableText};};
            ''')
        self.page.route('**/static/reader.js*',instrument)
        self.open()
        result=self.page.evaluate('()=>window.__replacePdfDuringTextProbe()')
        self.assertEqual(result,{'oldHidden':False,'newHidden':False})
        self.assertFalse(self.page.locator('#full-search-toggle').evaluate('n=>n.hidden'))

    def test_scroll_demand_preempts_a_stalled_offscreen_page(self):
        self.page.add_init_script('window.__holdSecond=true;')
        self.open()
        self.page.wait_for_function('()=>!!window.__blockedSecond')
        self.page.evaluate('''()=>{const s=document.querySelector('.reader-page[data-page="6"]'),v=document.querySelector('#viewport');
          v.scrollTop+=s.getBoundingClientRect().top-v.getBoundingClientRect().top;}''')
        self.page.locator('.reader-page[data-page="6"] canvas.ready').wait_for(state='attached',timeout=1500)
        self.assertFalse(self.page.evaluate('!!window.__releasedSecond'))
        self.page.evaluate('window.__releaseSecond()')
        self.page.wait_for_timeout(100)
        self.assertEqual(self.page.locator('.reader-page[data-page="2"] canvas.ready').count(),0)
        stages=self.page.evaluate('VoiceOfMLReaderPdfDiagnostics.snapshot().pages.map(r=>r.stage)')
        self.assertIn('queue',stages)
        self.assertIn('draw',stages)

    def test_first_page_loading_replaces_document_indicator_without_moving_paper(self):
        held=ENGINE.replace("return {promise:Promise.resolve(),cancel(){}};",
            "return {promise:new Promise(resolve=>{if(number===1)window.__releaseFirst=resolve;}),cancel(){}};")
        self.page.route('**/static/vendor/pdf.min.*.mjs',lambda route:route.fulfill(content_type='text/javascript',body=held))
        self.page.goto(self.origin+PREFIX+'/static/reader.html?'+urlencode(dict(
            url='https://huggingface.co/datasets/VoiceOfML/Test/resolve/main/persistent.pdf',ext='pdf')),wait_until='domcontentloaded')
        self.page.wait_for_function('()=>!!window.__releaseFirst')
        self.assertEqual(self.page.locator('.reader-loading-indicator').count(),0)
        shell=self.page.locator('.reader-page[data-page="1"]')
        self.assertTrue(shell.locator('.reader-page-state').is_visible())
        before=shell.bounding_box()
        self.page.evaluate('window.__releaseFirst()')
        shell.locator('canvas.ready').wait_for(state='attached')
        self.assertAlmostEqual(before['y'],shell.bounding_box()['y'],delta=1)

    def test_range_headers_and_first_chunk_are_available_before_end_of_body(self):
        self.page.goto(self.origin+PREFIX+'/static/reader.html?ext=txt')
        result=self.page.evaluate('''async()=>{
          const {createPdfFetchPolicy}=await import('./reader/pdf/reader-pdf-network.mjs'),native=fetch;
          let source;globalThis.fetch=async()=>new Response(new ReadableStream({start(c){source=c;c.enqueue(new Uint8Array([1,2]));}}),
            {status:206,headers:{'Content-Range':'bytes 0-3/4',ETag:'"A"'}});
          const policy=createPdfFetchPolicy({idleMs:1000});policy.add(['/stream.pdf']);
          try{
            const response=await Promise.race([fetch('/stream.pdf',{headers:{Range:'bytes=0-3'}}),
              new Promise((_,reject)=>setTimeout(()=>reject(Error('headers withheld until body completes')),150))]);
            const reader=response.body.getReader();const first=await reader.read();
            source.enqueue(new Uint8Array([3,4]));source.close();const second=await reader.read(),end=await reader.read();
            return {first:[...first.value],second:[...second.value],end:end.done};
          }finally{policy.dispose();globalThis.fetch=native;}
        }''')
        self.assertEqual(result,dict(first=[1,2],second=[3,4],end=True))

    def test_initial_and_conditional_fetches_keep_their_existing_header_deadline(self):
        self.page.goto(self.origin+PREFIX+'/static/reader.html?ext=txt')
        result=self.page.evaluate('''async()=>{
          const {createPdfFetchPolicy}=await import('./reader/pdf/reader-pdf-network.mjs'),native=fetch;
          let calls=0;globalThis.fetch=async(_url,init)=>{
            calls++;await new Promise(resolve=>setTimeout(resolve,70));init.signal.throwIfAborted();return new Response('complete');};
          const policy=createPdfFetchPolicy({idleMs:15,attemptMs:30});policy.add(['/slow.pdf']);
          try{return {bodies:await Promise.all([fetch('/slow.pdf'),fetch('/slow.pdf',{headers:{Range:'bytes=0-3','If-Range':'"A"'}})])
              .then(rs=>Promise.all(rs.map(r=>r.text()))),calls};}
          finally{policy.dispose();globalThis.fetch=native;}
        }''')
        self.assertEqual(result,dict(bodies=['complete','complete'],calls=2))

    def test_real_pdf_engine_accepts_partial_range_recovery_without_reopening_document(self):
        from tests.performance.test_reader_performance import minimal_pdf
        small=minimal_pdf();xref=small.index(b'xref\n');attachment=b'x'*(4*1024*1024)
        extra=b'6 0 obj\n<< /Length '+str(len(attachment)).encode()+b' >>\nstream\n'+attachment+b'\nendstream\nendobj\n'
        suffix=small[xref:].replace(b'0 6\n',b'0 7\n').replace(b'trailer\n',f'{xref:010d} 00000 n \ntrailer\n'.encode()).replace(b'/Size 6',b'/Size 7')
        suffix=re.sub(rb'startxref\n\d+',b'startxref\n'+str(xref+len(extra)).encode(),suffix)
        packed=small[:xref]+extra+suffix
        self.page.unroute('**/static/vendor/pdf.min.*.mjs')
        network=(ROOT/'static/reader/pdf/reader-pdf-network.mjs').read_text()
        needle='idleMs = 15000'
        self.assertEqual(network.count(needle),1,'range recovery timeout hook must exist exactly once')
        accelerated=network.replace(needle,'idleMs = 80')
        self.assertNotEqual(accelerated,network)
        routed=[]
        def accelerate_network(route):
            routed.append(route.request.url)
            route.fulfill(content_type='text/javascript',body=accelerated)
        self.page.route('**/reader/pdf/reader-pdf-network.mjs',accelerate_network)
        prefix=small[:xref]+extra[:extra.index(b'stream\n')+7]
        tail=b'\nendstream\nendobj\n'+suffix
        setup=f'const source=new Uint8Array({len(packed)});source.set({json.dumps(list(prefix))});source.set({json.dumps(list(tail))},{len(packed)-len(tail)});'
        self.page.add_init_script('(()=>{'+setup+'''
          const native=fetch;window.__pdfRequests=[];let held=false;
          window.fetch=async(input,init)=>{
            const url=String(input);if(!url.includes('/api/reader-content?'))return native(input,init);
            const range=new Headers(init?.headers).get('Range');__pdfRequests.push(range);
            const match=/bytes=(\\d+)-(\\d+)/.exec(range||'');
            const start=match?Number(match[1]):0,end=match?Math.min(Number(match[2]),source.length-1):source.length-1;
            const headers={'Content-Type':'application/pdf','Content-Length':String(end-start+1),'Accept-Ranges':'bytes',ETag:'"fixture"'};
            if(match)headers['Content-Range']='bytes '+start+'-'+end+'/'+source.length;
            let body=source.slice(start,end+1);
            if(match&&end===source.length-1&&!held){held=true;
              body=new ReadableStream({start(c){c.enqueue(source.slice(start,start+17));},cancel(){window.__partialCancelled=true;}});}
            const response=new Response(body,{status:match?206:200,headers});
            Object.defineProperty(response,'url',{value:new URL(url,location.href).href});return response;
          };
        })();''')
        self.open()
        self.page.locator('.reader-page canvas.ready').wait_for(state='attached')
        self.assertEqual(len(routed),1,'accelerated recovery module must be served')
        self.assertTrue(self.page.evaluate('!!window.__partialCancelled'))
        self.assertEqual(self.page.evaluate('__pdfRequests.filter(r=>r===null).length'),0)
        self.assertEqual(self.page.evaluate('__pdfRequests.filter(r=>r==="bytes=0-262143").length'),1)
        self.assertFalse(self.page.locator('.reader-loading-indicator').count())

    def test_real_pdf_late_range_failure_can_reload_and_restore_target(self):
        self.assert_late_range_failure(False)

    def test_real_pdf_search_range_failure_can_reload_and_search_complete_book(self):
        self.assert_late_range_failure(True)

    def assert_late_range_failure(self, during_search):
        objects = [b'<< /Type /Catalog /Pages 2 0 R >>', b'',
                   b'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>']
        kids = []
        for number in range(1, 13):
            page_id, stream_id = number + 3, number + 15
            kids.append(f'{page_id} 0 R')
            objects.append(f'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Resources << /Font << /F1 3 0 R >> >> /Contents {stream_id} 0 R >>'.encode())
        for number in range(1, 13):
            stream = f'BT /F1 18 Tf 40 720 Td (needle page {number}) Tj ET\n'.encode() + b' ' * (300 * 1024)
            objects.append(b'<< /Length ' + str(len(stream)).encode() + b' >>\nstream\n' + stream + b'\nendstream')
        objects[1] = f'<< /Type /Pages /Count 12 /Kids [{" ".join(kids)}] >>'.encode()
        payload, offsets = bytearray(b'%PDF-1.7\n'), [0]
        for index, body in enumerate(objects, 1):
            offsets.append(len(payload))
            payload.extend(f'{index} 0 obj\n'.encode() + body + b'\nendobj\n')
        xref = len(payload)
        payload.extend(f'xref\n0 {len(offsets)}\n0000000000 65535 f \n'.encode())
        for offset in offsets[1:]:
            payload.extend(f'{offset:010d} 00000 n \n'.encode())
        payload.extend(f'trailer\n<< /Size {len(offsets)} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n'.encode())
        self.page.unroute('**/static/vendor/pdf.min.*.mjs')
        failed, requests = [], []
        fail_ranges = [False]
        def serve(route):
            match = re.fullmatch(r'bytes=(\d+)-(\d+)', route.request.headers.get('range', ''))
            self.assertIsNotNone(match, 'normal opening must remain range-only')
            start, end = int(match[1]), min(int(match[2]), len(payload) - 1)
            requests.append((start, end))
            if fail_ranges[0] and 2 * 1024 * 1024 <= start < 3 * 1024 * 1024:
                failed.append((start, end))
                route.fulfill(status=503, body='temporary range failure')
                return
            route.fulfill(status=206, content_type='application/pdf', body=bytes(payload[start:end+1]), headers={
                'Content-Range': f'bytes {start}-{end}/{len(payload)}', 'ETag': '"late-range-fixture"',
                'Access-Control-Allow-Origin': '*', 'Access-Control-Expose-Headers': 'Content-Range,ETag,Content-Length'})
        self.page.route('**/api/reader-content**', serve)
        self.open()
        if during_search:
            self.page.locator('#history').click()
            self.page.locator('#full-search-toggle').click()
            self.page.locator('#full-search-input').fill('needle')
        else:
            fail_ranges[0] = True
            self.page.locator('#history').evaluate("b => { if (b.getAttribute('aria-expanded') !== 'true') b.click(); }")
            self.page.wait_for_function("() => !document.querySelector('#history-panel').hidden")
            self.page.locator('#page-number').evaluate("el => { el.value = '10'; el.dispatchEvent(new Event('input', {bubbles: true})); el.dispatchEvent(new Event('change', {bubbles: true})); }")
        fail_ranges[0] = True
        try:
            self.page.locator('#reader-engine-retry').wait_for(timeout=6000)
        except Exception:
            self.fail(str({'failed_ranges': failed, 'requests': requests, 'state': self.page.evaluate("()=>({phase:document.documentElement.dataset.readerPhase,page:document.querySelector('#page-number').value,ready:[...document.querySelectorAll('.reader-page:has(canvas.ready)')].map(e=>e.dataset.page),states:[...document.querySelectorAll('.reader-page-state[data-state=error]')].map(e=>e.textContent)})")}))
        self.assertTrue(failed)
        self.assertLessEqual(len(failed), 4, 'transport retries remain bounded even with concurrent search')
        if not during_search:
            self.assertEqual(len(failed), 2)
        self.assertEqual(self.page.locator('#content').get_attribute('data-error-code'), 'READER_PDF_TRANSPORT')
        self.assertEqual(self.page.locator('html').get_attribute('data-reader-phase'), 'failed')
        self.assertTrue(self.page.locator('#download').get_attribute('href'))
        fail_ranges[0] = False
        self.page.locator('#reader-engine-retry').click()
        target = '1' if during_search else '10'
        self.page.locator(f'.reader-page[data-page="{target}"] canvas.ready').wait_for(timeout=8000)
        self.page.wait_for_function("()=>document.documentElement.dataset.readerPhase==='ready'")
        self.assertEqual(self.page.locator('#page-number').input_value(), target)
        self.search('needle', 12)

    def test_complete_search_reuses_disk_text_on_reopen_and_invalidates_version(self):
        self.open()
        self.search('needleA',12)
        self.assertEqual(self.page.evaluate('__textCalls[8]'),1)
        self.page.wait_for_timeout(100)
        self.page.reload()
        self.page.wait_for_function("()=>document.documentElement.dataset.readerPhase==='ready'")
        self.search('needleA',12)
        self.assertEqual(self.page.evaluate('__textCalls[8]||0'),0)
        self.page.locator('#full-search-input').fill('手机')
        self.page.wait_for_function("()=>document.querySelector('#full-search-status').textContent==='12 个结果'")
        self.version='B'
        self.page.reload()
        self.page.wait_for_function("()=>document.documentElement.dataset.readerPhase==='ready'")
        self.search('needleB',12)
        self.assertEqual(self.page.evaluate('__textCalls[8]'),1)

    def test_optional_cache_module_failure_does_not_block_opening_or_search(self):
        requested=[]
        self.page.route('**/reader/pdf/reader-pdf-text-store.mjs',lambda route:(requested.append(route.request.url),route.abort()))
        self.open()
        self.assertEqual(requested,[])
        self.search('needleA',12)
        self.assertEqual(len(requested),1)
        self.assertEqual(self.page.evaluate('__textCalls[8]'),1)

    def test_weak_validator_does_not_reuse_persistent_text(self):
        self.weak_validator = True
        self.open()
        self.search('needleA',12)
        self.page.reload()
        self.page.wait_for_function("()=>document.documentElement.dataset.readerPhase==='ready'")
        self.search('needleA',12)
        self.assertEqual(self.page.evaluate('__textCalls[8]'),1)
        self.assertIsNone(self.page.evaluate('VoiceOfMLReaderPdfDiagnostics.snapshot().cache'))

    def test_range_recovery_is_bounded_and_never_mixes_versions(self):
        self.page.goto(self.origin+PREFIX+'/static/reader.html?ext=txt')
        result=self.page.evaluate('''async()=>{
          const {createPdfFetchPolicy}=await import('./reader/pdf/reader-pdf-network.mjs');
          const native=fetch,rows=[];
          const headers={'Content-Range':'bytes 0-3/4','ETag':'"A"'};
          async function run(mode){let calls=0,cancels=0;
            globalThis.fetch=async(_url,init)=>{calls++;
              if(mode==='headers'&&calls===1)return new Promise((_,reject)=>init.signal.addEventListener('abort',()=>reject(init.signal.reason)));
              if(mode==='permanent')return new Response('missing',{status:404});
              if(mode==='temporary'&&calls===1)return new Response('retry',{status:503});
              if(mode==='body'||mode==='changed'||mode==='exhausted'||mode==='cancel'){
                if(calls===1||mode==='exhausted'||mode==='cancel')return new Response(new ReadableStream({start(c){c.enqueue(new Uint8Array([1]));},cancel(){cancels++;}}),{status:206,headers});}
              return new Response(new Uint8Array([1,2,3,4]),{status:206,headers:mode==='changed'?{...headers,ETag:'"B"'}:headers});};
            const policy=createPdfFetchPolicy({idleMs:40,attemptMs:200});policy.add(['/fixture.pdf']);
            const controller=new AbortController();
            const task=fetch('/fixture.pdf',{headers:{Range:'bytes=0-3'},signal:controller.signal});
            if(mode==='cancel')setTimeout(()=>controller.abort(),10);
            let bytes,error;
            try{const r=(await task).body.getReader();bytes=[];
              while(true){const part=await r.read();if(part.done)break;bytes.push(...new Uint8Array(part.value.buffer));}
            }catch(e){error=e.message;}
            rows.push({mode,calls,cancels,bytes,error,identity:policy.identity,timings:policy.timings});policy.dispose();}
          try{for(const mode of ['headers','body','temporary','changed','exhausted','cancel','permanent'])await run(mode);return rows;}
          finally{globalThis.fetch=native;}
        }''')
        by_mode={row['mode']:row for row in result}
        for mode in ('headers','body','temporary'):
            self.assertEqual(by_mode[mode]['bytes'],[1,2,3,4])
            self.assertEqual(by_mode[mode]['calls'],2)
        self.assertEqual(by_mode['changed']['error'],'PDF_SOURCE_CHANGED')
        self.assertIsNone(by_mode['changed']['identity'])
        self.assertEqual(by_mode['exhausted']['calls'],2)
        self.assertIn('stalled',by_mode['exhausted']['error'])
        self.assertEqual(by_mode['cancel']['calls'],1)
        self.assertEqual(by_mode['permanent']['calls'],1)
        self.assertGreater(by_mode['body']['cancels'],0)

    def test_disk_store_preserves_unicode_bounds_expiry_and_failure_fallback(self):
        self.page.goto(self.origin+PREFIX+'/static/reader.html?ext=txt')
        result=self.page.evaluate('''async()=>{
          const {createPdfTextStore,pdfTextStoreKey}=await import('./reader/pdf/reader-pdf-text-store.mjs');
          const input={source:'https://example.test/book.pdf',version:'"A"',pageCount:12,engine:'engine1'};
          const key=await pdfTextStoreKey(input),other=await pdfTextStoreKey({...input,version:'"B"'});
          let clock=1000000;const options={now:()=>clock,limits:{bytes:600,entries:2,entryBytes:500,ttl:1000}};
          let store=createPdfTextStore(key,options);
          await store.put(1,'手机 🍀');await store.put(2,'');await store.put(3,'手。机');
          const evicted=await store.get(1),empty=await store.get(2),third=await store.get(3);
          const oversized=await store.put(4,'x'.repeat(500));store.dispose();
          store=createPdfTextStore(key,options);const reopened=await store.get(3);
          const different=createPdfTextStore(other,options);const isolated=await different.get(3);different.dispose();
          clock+=1001;const expired=await store.get(3);store.dispose();
          const native=indexedDB.open.bind(indexedDB);indexedDB.open=()=>{throw Error('storage denied');};
          const broken=createPdfTextStore(key,options);let unavailable;
          try{unavailable=await broken.get(3);}finally{broken.dispose();indexedDB.open=native;}
          return {evicted,empty,third,oversized,reopened,isolated,expired,unavailable,keysDiffer:key!==other};
        }''')
        self.assertEqual(result,dict(evicted=None,empty='',third='手。机',oversized=False,reopened='手。机',
                                    isolated=None,expired=None,unavailable=None,keysDiffer=True))
