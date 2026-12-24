"""Actual module imports and PDF.js with cold cache and transport faults."""
import contextlib
import gzip
import hashlib
import json
from pathlib import Path
import re
import threading
import time
import unittest
import urllib.parse
from unittest.mock import patch

from tests.support.browser_support import local_server
from tests.support.browser_support import SearchHandler
from tests.performance.test_reader_performance import PDF_MODULE, sync_playwright, PlaywrightError, minimal_pdf, minimal_wav

MODULE = '**/static/vendor/pdf.min.*.mjs*'
SOURCE = 'https://huggingface.co/datasets/VoiceOfML/Test/resolve/main/cold-retry.pdf'
HIT_PROJECTION = '**/static/reader/search/reader-pdf-hit-projection*.mjs*'
BOOK_VALIDATE = '**/static/reader/search/reader-pdf-book-validate*.mjs*'


@unittest.skipIf(sync_playwright is None, 'Playwright is unavailable')
class PdfLoadingTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        resources = contextlib.ExitStack()
        cls.addClassCleanup(resources.close)
        cls.origin, _ = resources.enter_context(local_server())
        playwright = resources.enter_context(sync_playwright())
        try:
            cls.browser = playwright.chromium.launch(headless=True, args=['--no-sandbox'])
        except PlaywrightError as error:
            raise unittest.SkipTest(str(error))
        cls.addClassCleanup(cls.browser.close)

    def setUp(self):
        self.context = self.browser.new_context(service_workers='block')
        self.addCleanup(self.context.close)
        self.page = self.context.new_page()
        self.page.set_default_timeout(10000)
        self.errors, self.modules, self.documents = [], [], []
        self.page.on('pageerror', lambda error: self.errors.append(str(error)))
        self.page.on('request', lambda request: self.modules.append(request.url)
                     if '/vendor/pdf.min.' in request.url else None)
        self.page.route('**/api/reader-content**', self.document)

    def document(self, route):
        self.documents.append(route.request.url)
        route.fulfill(content_type='application/pdf', body=minimal_pdf())

    def open(self):
        self.page.goto(self.origin + '/search/static/reader.html?' + urllib.parse.urlencode(
            dict(url=SOURCE, ext='pdf', title='Cold retry')), wait_until='domcontentloaded')

    def ready(self):
        self.page.locator('.reader-page canvas.ready').wait_for(state='attached')
        self.assertEqual(self.page.locator('#status').text_content(), '1 页')
        self.assertEqual(self.errors, [])

    def open_ocr_search(self, *, text='索引独有文字', book_status=200, corrupt=False):
        sha = 'a' * 64
        root = f'objects/aa/{sha}/' + 'b' * 16
        manifest_path, book_path = root + '/ocr-manifest.json', root + '/ocr/book-text.json.gz'
        book = gzip.compress(json.dumps({'version': 2, 'kind': 'pdf-book-text', 'complete': True,
            'offset_unit': 'unicode-codepoint', 'source_sha256': sha, 'page_count': 1,
            'pages': [{'page': 1, 'text': text, 'layout': {'offset_unit': 'unicode-codepoint'},
                'text_spans': [{'start': 0, 'end': len(text), 'box': [0.1, 0.2, 0.4, 0.3]}]}]}).encode())
        page_path = root + '/ocr/page-000001.json.gz'
        ocr_page = gzip.compress(json.dumps({'version': 1, 'kind': 'pdf-ocr-page', 'page': 1, 'width': 200, 'height': 200,
            'blocks': [{'t': 'Different OCR page text', 'b': [0.1, 0.2, 0.4, 0.3]}]}).encode())
        manifest = {'version': 1, 'kind': 'pdf-ocr', 'complete': True, 'source_sha256': sha,
            'profile': 'test-layout-v1-index', 'page_count': 1,
            'pages': [{'p': 1, 'o': page_path, 'ob': len(ocr_page), 'os': hashlib.sha256(ocr_page).hexdigest()}],
            'book_text': {'path': book_path, 'bytes': len(book), 'sha256': hashlib.sha256(book).hexdigest()}}

        def resource(route):
            path = urllib.parse.parse_qs(urllib.parse.urlsplit(route.request.url).query)['path'][0]
            headers = {'Access-Control-Allow-Origin': '*'}
            if path == manifest_path:
                route.fulfill(json=manifest, headers=headers)
            elif path == book_path:
                route.fulfill(status=book_status, content_type='application/gzip',
                              body=b'x' * len(book) if corrupt else book, headers=headers)
            elif path == page_path:
                route.fulfill(content_type='application/gzip', body=ocr_page, headers=headers)
            else:
                route.fulfill(status=404, headers=headers)

        self.page.route(MODULE, lambda route: route.fulfill(content_type='text/javascript',
            body=PDF_MODULE.replace('numPages: 30', 'numPages: 1')))
        self.page.route('**/api/reader-bucket-resource**', resource)
        params = urllib.parse.urlencode(dict(url=SOURCE, ext='pdf', title='OCR hit',
            ocr_manifest='https://voiceofml-search.hf.space/api/reader-bucket-resource?path=' + manifest_path))
        self.page.goto(self.origin + '/search/static/reader.html?' + params)
        self.ready()
        self.assertEqual(self.page.evaluate('''() => performance.getEntriesByType('resource')
            .filter(entry => /reader-(book-text|pdf-book-validate|pdf-hit-projection)\\./.test(entry.name))
            .map(entry => entry.name)'''), [])
        self.page.locator('#history').click()
        self.page.locator('#full-search-toggle').click()

    def open_ocr_hit(self):
        # A result only the OCR worker can find; native PDF text cannot mask failures.
        self.open_ocr_search()
        self.page.locator('#full-search-input').fill('索引独有')
        self.page.wait_for_function("() => document.querySelector('#full-search-status').textContent === '1 个结果'")
        self.page.evaluate('() => { window.pdfHitTestDocument = true; }')
        return self.page.locator('.full-search-result')

    def test_pdf_search_uses_native_offsets_when_external_index_is_unavailable(self):
        self.open_ocr_search(book_status=503)
        layer = self.page.locator('.reader-page[data-page="1"] .reader-pdf-text')
        self.page.wait_for_function("() => document.querySelector('.reader-pdf-text')?.textContent.includes('Different OCR')")
        self.page.locator('#full-search-input').fill('Accessible')
        self.page.wait_for_function("() => document.querySelector('#full-search-status').textContent === '1 个结果'")
        self.assertEqual(layer.locator('.full-search-highlight').count(), 0)
        self.page.locator('.full-search-result').click()
        mark = layer.locator('.full-search-highlight')
        mark.wait_for(state='attached')
        self.assertEqual(mark.text_content(), 'Accessible')
        self.assertEqual(layer.locator('xpath=..').get_attribute('data-native-text-fallback'), '1')
        self.assertEqual(self.errors, [])

    def test_pdf_search_rejects_bad_ocr_index_even_when_native_text_matches(self):
        self.open_ocr_search(corrupt=True)
        self.page.locator('#full-search-input').fill('Accessible')
        self.page.wait_for_function("() => document.querySelector('#full-search-status').textContent.includes('PDF_OCR_HASH_MISMATCH')")
        self.assertEqual(self.page.locator('.full-search-result').count(), 0)
        self.assertTrue(self.page.locator('#full-search-retry').is_visible())
        self.assertEqual(self.errors, [])

    def assert_pdf_search_worker_page_retry(self, *, cancel_rebuild=False):
        worker = '**/static/reader/search/workers/reader-pdf-book-search-worker.mjs*'

        def crash_worker(route):
            response = route.fetch()
            route.fulfill(response=response, body=response.text() + '''
                const receive = self.onmessage;
                self.onmessage = event => {
                    if (event.data.testCrash) throw new Error('test: page worker crashed');
                    return receive(event);
                };
            ''')

        self.page.route(worker, crash_worker)
        self.page.add_init_script('''
          window.pdfSearchTrace = [];
          let workers = 0;
          window.Worker = class extends Worker {
            constructor(url, options) {
              super(url, options);
              this.searchWorker = String(url).includes('/reader-pdf-book-search-worker.mjs') ? ++workers : 0;
            }
            postMessage(data, ...args) {
              if (this.searchWorker && ['search', 'page'].includes(data.type)) {
                pdfSearchTrace.push([this.searchWorker, data.type, data.query ?? data.offset]);
                if (this.searchWorker === 1 && data.type === 'page') data = {...data, testCrash: true};
                if (window.holdPdfSearchRebuild && this.searchWorker === 2 && data.type === 'search') {
                  window.releasePdfSearchRebuild = () => {
                    try { super.postMessage(data, ...args); } catch (_) {}
                  };
                  return;
                }
              }
              return super.postMessage(data, ...args);
            }
          };
        ''')
        self.open_ocr_search(text='needle ' * 130)
        self.page.locator('#full-search-input').fill('needle')
        self.page.wait_for_function("() => document.querySelector('#full-search-status').textContent === '130 个结果'")
        self.page.locator('#full-search-page').fill('3')
        self.page.locator('#full-search-page').dispatch_event('change')
        retry = self.page.locator('#full-search-retry')
        retry.wait_for()
        self.assertEqual(retry.text_content(), '重试本页')
        self.assertEqual(self.page.locator('.full-search-rank').first.text_content(), '1.')
        if cancel_rebuild:
            self.page.evaluate('window.holdPdfSearchRebuild = true')
        retry.click()
        if cancel_rebuild:
            self.page.wait_for_function('() => !!window.releasePdfSearchRebuild')
            self.page.locator('#full-search-cancel').click()
            self.page.evaluate('window.releasePdfSearchRebuild()')
            self.page.evaluate('window.holdPdfSearchRebuild = false')
            retry.click()
            self.page.wait_for_function("() => document.querySelector('#full-search-status').textContent === '130 个结果'")
            self.assertEqual(self.page.locator('.full-search-rank').first.text_content(), '1.')
            trace = self.page.evaluate('pdfSearchTrace')
            self.assertEqual(trace[:3], [[1, 'search', 'needle'], [1, 'page', 100], [2, 'search', 'needle']])
            self.assertEqual(len(trace), 4)
            self.assertEqual(trace[-1][1:], ['search', 'needle'])
            self.assertEqual(self.errors, [])
            return
        self.page.wait_for_function("() => document.querySelector('.full-search-rank')?.textContent === '101.'")
        self.assertEqual(self.page.locator('.full-search-result').count(), 30)
        self.assertEqual(self.page.evaluate('pdfSearchTrace'), [
            [1, 'search', 'needle'], [1, 'page', 100], [2, 'search', 'needle'], [2, 'page', 100]])
        self.assertEqual(self.errors, [])

    def test_pdf_search_retry_rebuilds_crashed_worker_and_restores_offset(self):
        self.assert_pdf_search_worker_page_retry()

    def test_pdf_search_retry_does_not_restore_offset_after_cancelled_rebuild(self):
        self.assert_pdf_search_worker_page_retry(cancel_rebuild=True)

    def test_pdf_hit_projection_cold_success_has_one_request(self):
        result = self.open_ocr_hit()
        attempts = []

        def observe_leaf(route):
            attempts.append(route.request.url)
            route.continue_()

        self.page.route(HIT_PROJECTION, observe_leaf)
        result.click()
        self.page.locator('.reader-text-hit-box').wait_for(state='attached')
        self.assertEqual([urllib.parse.urlsplit(url).query for url in attempts], [''])
        self.assertEqual(self.errors, [])

    def test_pdf_hit_projection_retries_with_rejected_validator_in_document(self):
        result = self.open_ocr_hit()
        validator = []

        def fail_validator(route):
            validator.append(route.request.url)
            route.fulfill(status=503)

        # Poison only the document's module map, not the already successful Worker.
        validator_url = self.origin + '/search/static/reader/search/reader-pdf-book-validate.mjs'
        self.page.route(BOOK_VALIDATE, fail_validator)
        imports = '''async url => { try { await import(url); return true; } catch { return false; } }'''
        self.assertFalse(self.page.evaluate(imports, validator_url))
        # Leave the validator unavailable regardless of whether this browser
        # caches the failed import. The hit projection must not depend on it.
        self.assertEqual(validator, [validator_url])

        attempts = []

        def recover_leaf(route):
            attempts.append(route.request.url)
            if len(attempts) == 1:
                route.abort('connectionreset')
            elif len(attempts) == 2:
                route.fulfill(status=503)
            else:
                route.continue_()

        self.page.route(HIT_PROJECTION, recover_leaf)
        result.click()
        mark = self.page.locator('.reader-page[data-page="1"] .reader-text-hit-box')
        mark.wait_for(state='attached')
        self.assertEqual(mark.count(), 1)
        self.assertEqual(mark.get_attribute('data-mapping-precision'), 'block')
        parsed = [urllib.parse.urlsplit(url) for url in attempts]
        self.assertEqual([url.query for url in parsed], ['', 'reader-module-retry=1', 'reader-module-retry=2'])
        self.assertEqual(len({url.path for url in parsed}), 1)
        self.assertEqual(validator, [validator_url])
        self.assertTrue(self.page.evaluate('window.pdfHitTestDocument'))
        self.assertEqual(self.errors, [])

    def test_pdf_hit_projection_exhaustion_is_bounded_and_manual_retry_recovers(self):
        result = self.open_ocr_hit()
        attempts = []
        available = False

        def temporary_failure(route):
            attempts.append(route.request.url)
            if available:
                route.continue_()
            else:
                route.fulfill(status=503)

        self.page.route(HIT_PROJECTION, temporary_failure)
        result.click()
        self.page.wait_for_function("() => document.querySelector('#full-search-status').textContent === '搜索结果定位失败，请重试'")
        self.assertEqual(self.page.locator('.reader-text-hit-box').count(), 0)
        available = True
        # Give a stray automatic retry time to run before the second click.
        self.page.wait_for_timeout(1100)
        first_batch = ['', 'reader-module-retry=1', 'reader-module-retry=2']
        self.assertEqual([urllib.parse.urlsplit(url).query for url in attempts], first_batch)

        result.click()
        mark = self.page.locator('.reader-page[data-page="1"] .reader-text-hit-box')
        mark.wait_for(state='visible')
        self.assertEqual(mark.get_attribute('data-mapping-precision'), 'block')
        self.assertEqual([urllib.parse.urlsplit(url).query for url in attempts], first_batch + ['reader-module-retry=3'])
        self.assertTrue(self.page.evaluate('window.pdfHitTestDocument'))
        self.assertEqual(self.errors, [])

    def test_cold_success_uses_one_module_request(self):
        self.open()
        self.ready()
        self.assertEqual(len(self.modules), 1)
        self.assertNotIn('reader-module-retry', self.modules[0])

    def test_resolved_original_download_name_keeps_exact_repeated_extension(self):
        original='https://huggingface.co/datasets/VoiceOfML/Test/resolve/main/poster.jpg.jpg'
        image=b'GIF89a\x01\x00\x01\x00\x80\x00\x00\x00\x00\x00\xff\xff\xff!\xf9\x04\x01\x00\x00\x00\x00,\x00\x00\x00\x00\x01\x00\x01\x00\x00\x02\x02D\x01\x00;'
        self.page.route('**/api/reader-resolve?id=filename-test',lambda route:route.fulfill(json={
            'url':original,'download':original,'extension':'jpg','original_extension':'jpg',
            'title':'poster.jpg','filename':'poster.jpg.jpg'}))
        self.page.route('**/api/reader-content**',lambda route:route.fulfill(content_type='image/gif',body=image))
        self.page.goto(self.origin+'/search/static/reader.html?id=filename-test&ext=jpg',wait_until='domcontentloaded')
        self.page.locator('.reader-image').wait_for()
        query=urllib.parse.parse_qs(urllib.parse.urlsplit(self.page.locator('#download').get_attribute('href')).query)
        self.assertEqual(query['file'],['poster.jpg.jpg'])
        self.assertEqual(query['link'],[original])

    def test_malformed_original_filename_metadata_is_not_used_for_download(self):
        source='https://huggingface.co/datasets/VoiceOfML/Test/resolve/main/safe.txt'
        self.page.route('**/api/reader-resolve?id=filename-invalid',lambda route:route.fulfill(json={
            'url':source,'download':source,'extension':'txt','original_extension':'txt',
            'title':'safe','filename':'../unsafe.txt'}))
        self.page.route('**/api/reader-content**',lambda route:route.fulfill(content_type='text/plain',body='safe'))
        self.page.goto(self.origin+'/search/static/reader.html?id=filename-invalid&ext=txt',wait_until='domcontentloaded')
        self.page.locator('.reader-text').wait_for()
        query=urllib.parse.parse_qs(urllib.parse.urlsplit(self.page.locator('#download').get_attribute('href')).query)
        self.assertEqual(query['file'],['safe.txt'])

    def test_original_download_name_survives_title_change_and_button_handoff(self):
        source='https://huggingface.co/datasets/VoiceOfML/Test/resolve/main/Sample%20.PDF'
        checks=[]
        self.page.on('request',lambda request:checks.append(request.url) if '/api/download?' in request.url else None)
        self.page.route('**/api/reader-resolve?id=filename-click',lambda route:route.fulfill(json={
            'url':source,'download':source,'extension':'txt','original_extension':'pdf',
            'title':'Sample ','filename':'Sample .PDF'}))
        self.page.route('**/api/reader-content**',lambda route:route.fulfill(content_type='text/plain',body='safe'))
        self.page.route('**/api/download/check?**',lambda route:route.fulfill(json={'ok':True}))
        self.page.route('**/api/download?**',lambda route:route.fulfill(body='file'))
        self.page.goto(self.origin+'/search/static/reader.html?id=filename-click&ext=txt',wait_until='domcontentloaded')
        self.page.locator('.reader-text').wait_for()
        # The UI reports that the iframe was appended, not that its request
        # has reached Playwright. Await both independent observable events.
        with self.page.expect_request('**/api/download?**') as requested:
            self.page.locator('#download').click()
            self.page.wait_for_function("()=>document.querySelector('#download-feedback')?.textContent.includes('已发起下载')")
        self.assertEqual(checks,[requested.value.url])
        query=urllib.parse.parse_qs(urllib.parse.urlsplit(requested.value.url).query)
        self.assertEqual(query['file'],['Sample .PDF'])
        self.assertEqual(query['link'],[source])

    def test_real_pdf_malformed_page_tree_preserves_all_page_numbers_and_text(self):
        fixture = Path(__file__).parents[2] / 'fixtures/issue8088.pdf'
        self.page.route('**/api/reader-content**', lambda route: route.fulfill(
            content_type='application/pdf', body=fixture.read_bytes()))
        self.open()
        self.page.locator('.reader-page[data-page="1"][data-text-ready="1"] canvas.ready').wait_for()
        self.assertEqual(self.page.locator('#status').text_content(), '3 页')
        for number in (1, 2, 3):
            if number > 1:
                self.page.locator('#page-number').fill(str(number))
                self.page.locator('#page-number').dispatch_event('change')
            page = self.page.locator(f'.reader-page[data-page="{number}"]')
            page.locator('canvas.ready').wait_for()
            self.page.wait_for_function('number => document.querySelector(`.reader-page[data-page="${number}"]`)?.dataset.textReady === "1"', arg=number)
            self.assertIn(f'Issue 8088 - Page {number}', page.locator('.reader-pdf-text').text_content())
        self.assertEqual(self.errors, [])

    def test_real_pdf_native_text_double_click_and_drag_selection(self):
        fixture = Path(__file__).parents[2] / 'fixtures/issue8088.pdf'
        self.page.route('**/api/reader-content**', lambda route: route.fulfill(
            content_type='application/pdf', body=fixture.read_bytes()))
        self.open()
        shell = self.page.locator('.reader-page[data-page="1"][data-text-ready="1"]')
        shell.locator('canvas.ready').wait_for()
        run = shell.locator('.reader-pdf-text-run').filter(has_text='Issue 8088').first
        run.dblclick()
        self.page.wait_for_timeout(100)
        self.assertTrue(self.page.evaluate('getSelection().toString()').strip())
        self.page.evaluate('getSelection().removeAllRanges()')
        box = run.bounding_box()
        y = box['y'] + box['height'] / 2
        self.page.mouse.move(box['x'] + 2, y)
        self.page.mouse.down()
        self.page.mouse.move(box['x'] + box['width'] - 2, y, steps=10)
        self.page.mouse.up()
        self.page.wait_for_timeout(100)
        self.assertIn('Issue 8088', self.page.evaluate('getSelection().toString()'))
        self.assertEqual(self.errors, [])

    def test_sparse_mode_malformed_page_tree_still_uses_real_pdfjs_validation(self):
        # Based on PDF.js issue8088: the first of two child page-tree nodes is
        # empty, so assuming every child is one page silently shifts page IDs.
        # Padding pushes the nested catalog past the sparse detector's first
        # 16 KiB without changing the visible page text or source object order.
        kids = [4 + 6 * i for i in range(129)] + [800]
        objects = {
            1: b'<< /Type /Catalog /Pages 2 0 R >>',
            2: (f'<< /Type /Pages /Count 130 /Kids [{" ".join(f"{n} 0 R" for n in kids)}] >>').encode(),
            3: b'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
            800: b'<< /Type /Pages /Parent 2 0 R /Count 1 /Kids [801 0 R 802 0 R] >>',
            801: b'<< /Type /Pages /Parent 800 0 R /Count 0 /Kids [] >>',
            802: b'<< /Type /Pages /Parent 800 0 R /Count 1 /Kids [803 0 R] >>',
        }
        for number in range(129):
            objects[kids[number]] = (f'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 50] '
                f'/Resources << /Font << /F1 3 0 R >> >> /Contents {2000 + number} 0 R >>').encode()
            stream = f'BT /F1 14 Tf 10 20 Td (Page {number + 1}) Tj ET'.encode()
            objects[2000 + number] = (f'<< /Length {len(stream)} >>\nstream\n'.encode() + stream +
                                      b'\nendstream')
        objects[803] = (b'<< /Type /Page /Parent 802 0 R /MediaBox [0 0 200 50] '
                        b'/Resources << /Font << /F1 3 0 R >> >> /Contents 2129 0 R >>')
        stream = b'BT /F1 14 Tf 10 20 Td (Page 130 final) Tj ET'
        objects[2129] = f'<< /Length {len(stream)} >>\nstream\n'.encode() + stream + b'\nendstream'
        # Place page dictionaries far apart to exercise range admission.
        payload, offsets = bytearray(b'%PDF-1.7\n'), {}
        for number in sorted(objects):
            if number == 800:
                pad = 9 * 1024 * 1024
                payload.extend(b'1999 0 obj\n<< /Length ' + str(pad).encode() + b' >>\nstream\n' +
                               b'x' * pad + b'\nendstream\nendobj\n')
            offsets[number] = len(payload)
            payload.extend(f'{number} 0 obj\n'.encode() + objects[number] + b'\nendobj\n')
        xref = len(payload)
        payload.extend(f'xref\n0 {max(objects) + 1}\n0000000000 65535 f \n'.encode())
        for number in range(1, max(objects) + 1):
            payload.extend((f'{offsets[number]:010d} 00000 n \n' if number in offsets else
                            '0000000000 00000 f \n').encode())
        payload.extend(f'trailer\n<< /Size {max(objects) + 1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n'.encode())
        ranges = []
        def record_engine(route):
            response = route.fetch()
            code = response.text()
            needle = 'task = engine.getDocument({...options, rangeChunkSize:chunkSize, range:transport});'
            self.assertEqual(code.count(needle), 1)
            route.fulfill(response=response, body=code.replace(needle,
                'window.__actualPdfChunk = chunkSize; ' + needle))
        self.page.route('**/static/reader/pdf/reader-pdf-network.mjs*', record_engine)
        def serve(route):
            match = re.fullmatch(r'bytes=(\d+)-(\d+)', route.request.headers.get('range', ''))
            self.assertIsNotNone(match)
            start, end = int(match[1]), min(int(match[2]), len(payload) - 1)
            ranges.append((start, end))
            route.fulfill(status=206, content_type='application/pdf', body=bytes(payload[start:end + 1]),
                          headers={'Content-Range': f'bytes {start}-{end}/{len(payload)}', 'ETag': '"sparse-malformed"',
                                   'Access-Control-Allow-Origin': '*',
                                   'Access-Control-Expose-Headers': 'Content-Range,ETag,Content-Length'})
        self.page.route('**/api/reader-content**', serve)
        self.open()
        self.page.locator('.reader-page[data-page="1"][data-text-ready="1"] canvas.ready').wait_for(timeout=30000)
        # First paint can precede complete page-tree validation. The corrected
        # count is only authoritative once the reader transitions to ready.
        self.page.wait_for_function("()=>document.documentElement.dataset.readerPhase==='ready'",timeout=30000)
        self.assertEqual(self.page.locator('#status').text_content(), '130 页')
        self.assertEqual(self.page.evaluate('window.__actualPdfChunk'), 16384, ranges)
        self.page.locator('#page-number').fill('130')
        self.page.locator('#page-number').dispatch_event('change')
        self.page.locator('.reader-page[data-page="130"][data-text-ready="1"] canvas.ready').wait_for(timeout=30000)
        self.assertIn('Page 130 final', self.page.locator('.reader-page[data-page="130"] .reader-pdf-text').text_content())
        self.assertEqual(self.errors, [])

    def test_two_chunk_pdf_overlaps_tail_before_prefix_body_and_paints_with_stock_worker(self):
        from tests.reader.browser.test_reader_pdf_first_page import sparse_pdf

        payload = sparse_pdf(count=8, stride=48000)
        chunk = 262144
        self.assertLess(chunk, len(payload))
        self.assertLessEqual(len(payload), 2 * chunk)
        self.page.add_init_script('''Object.defineProperty(navigator, 'connection', {
          configurable: true, value: {saveData:false, effectiveType:'4g'}
        });''')
        # Expose the first 206 headers to the real transport but hold its body.
        # Playwright's route.fulfill delivers both together, so use a fetch shim.
        self.page.add_init_script('''(() => {
          const nativeFetch = fetch;
          window.fetch = async (url, options) => {
            const response = await nativeFetch(url, options);
            if (!String(url).includes('/api/reader-content?') ||
                new Headers(options?.headers).get('Range') !== 'bytes=0-262143') return response;
            const bytes = await response.arrayBuffer();
            return new Response(new ReadableStream({start(controller) {
              window.__releasePdfPrefix = () => {
                controller.enqueue(new Uint8Array(bytes)); controller.close();
              };
            }}), {status:response.status, headers:response.headers});
          };
        })();''')
        ranges = []

        def serve(route):
            match = re.fullmatch(r'bytes=(\d+)-(\d+)', route.request.headers.get('range', ''))
            self.assertIsNotNone(match)
            start, end = int(match[1]), min(int(match[2]), len(payload) - 1)
            ranges.append((start, end))
            route.fulfill(status=206, content_type='application/pdf', body=payload[start:end + 1],
                          headers={'Content-Range': f'bytes {start}-{end}/{len(payload)}', 'ETag': '"two-chunk"',
                                   'Access-Control-Allow-Origin': '*',
                                   'Access-Control-Expose-Headers': 'Content-Range,ETag,Content-Length'})

        self.page.route('**/api/reader-content**', serve)
        self.page.route('**/static/reader/core/reader-store.js*', lambda route: route.fulfill(
            content_type='text/javascript', body='''window.VoiceOfMLReaderStore={get:async()=>null,
              put:async()=>{},list:async()=>[],listBookmarks:async()=>[],listAllBookmarks:async()=>[]};'''))
        suffix = f'bytes={chunk}-{len(payload) - 1}'
        with self.page.expect_response(lambda response: response.request.headers.get('range') == suffix):
            self.open()
        self.page.wait_for_function('() => !!window.__releasePdfPrefix')
        self.assertEqual(self.page.locator('canvas.ready').count(), 0)
        self.page.evaluate('() => window.__releasePdfPrefix()')
        self.page.locator('.reader-page[data-page="1"] canvas.ready').wait_for(state='attached')
        self.assertEqual(self.page.locator('#page-number').get_attribute('max'), '8')
        self.assertEqual(ranges, [(0, chunk - 1), (chunk, len(payload) - 1)])
        self.assertEqual(len(self.page.workers), 1)
        self.assertNotIn('reader-first-page', self.page.workers[0].url)
        stages = self.page.evaluate('VoiceOfMLReaderPdfDiagnostics.snapshot().pages.map(row => row.stage)')
        self.assertTrue({'resolve', 'engine-module', 'engine-worker', 'initial-range', 'draw'}.issubset(stages))
        self.assertEqual(self.errors, [])

    def test_first_range_overlaps_held_engine_and_is_consumed_once(self):
        held = []
        self.page.route(MODULE, lambda route: held.append(route))
        with self.page.expect_response('**/api/reader-content**') as opened:
            self.open()
        self.assertEqual(opened.value.request.headers.get('range'), 'bytes=0-262143')
        self.assertEqual(len(self.documents), 1)
        self.assertEqual(self.page.locator('.reader-page canvas.ready').count(), 0)
        self.assertEqual(self.page.workers, [])
        self.assertTrue(held)
        self.page.unroute(MODULE)
        for route in held:
            route.continue_()
        self.ready()
        self.assertEqual(len(self.documents), 1)
        self.assertEqual(len(self.modules), 1)

    def test_reopen_skips_identical_zoom_but_restores_a_different_saved_zoom(self):
        self.page.add_init_script("localStorage.setItem('reader-zoom','100')")
        for zoom, draws in ((100, 1), (125, 2)):
            with self.subTest(zoom=zoom):
                self.page.goto(self.origin + '/search/static/manifest.json')
                self.page.add_script_tag(url=self.origin + '/search/static/reader/core/reader-store.js')
                self.page.evaluate('''async ({source,zoom})=>{
                  await VoiceOfMLReaderStore.clearHistory();
                  await VoiceOfMLReaderStore.put({url:source,page:1,zoom});
                }''', dict(source=SOURCE, zoom=zoom))
                self.open()
                self.ready()
                self.page.wait_for_function("()=>document.documentElement.dataset.readerPhase==='ready'")
                self.page.wait_for_function("n=>VoiceOfMLReaderPdfDiagnostics.snapshot().pages.filter(r=>r.page===1&&r.stage==='draw'&&r.outcome==='ready').length>=n", arg=draws)
                self.page.wait_for_timeout(100)
                self.assertEqual(self.page.evaluate("VoiceOfMLReaderPdfDiagnostics.snapshot().pages.filter(r=>r.page===1&&r.stage==='draw'&&r.outcome==='ready').length"), draws)
                self.assertEqual(self.page.locator('#zoom').input_value(), str(zoom))
                self.assertEqual(self.page.locator('#page-number').input_value(), '1')
                self.page.evaluate("window.dispatchEvent(new Event('voice-reader-dispose'))")

    def test_transient_worker_download_failure_recovers_without_reader_reload(self):
        self.page.add_init_script('''const native = window.setTimeout.bind(window);
          window.setTimeout = (fn, ms, ...args) => native(fn, ms === 20000 ? 300 : ms, ...args);''')
        self.page.route(MODULE, lambda route: route.fulfill(content_type='text/javascript', body='''
          export const GlobalWorkerOptions = {};
          export class PDFWorker {
            constructor() {
              window.__workerAttempts = (window.__workerAttempts || 0) + 1;
              (window.__workerUrls ||= []).push(GlobalWorkerOptions.workerSrc);
              this.promise = window.__workerAttempts === 1 ? new Promise(() => {}) : Promise.resolve();
            }
            destroy() { window.__workerDestroys = (window.__workerDestroys || 0) + 1; }
          }
          export function getDocument() {
            const page = {getViewport:({scale})=>({width:600*scale,height:800*scale}),
              getTextContent:async()=>({items:[]}),render:()=>({promise:Promise.resolve()})};
            return {promise:Promise.resolve({numPages:1,getPage:async()=>page,getOutline:async()=>null}),destroy(){}};
          }
        '''))
        self.open()
        self.ready()
        self.assertEqual(self.page.evaluate('__workerAttempts'), 2)
        self.assertEqual(self.page.evaluate('__workerDestroys'), 1)
        self.assertIn('reader-worker-retry=1', self.page.evaluate('__workerUrls[1]'))
        self.assertEqual(len(self.documents), 1)

    def test_pdf_range_policy_keeps_default_browser_cache_from_serializing_reads(self):
        payload = b''.join(bytes([index]) * 128 for index in range(16))
        metrics = {mode: {'active': 0, 'peak': 0} for mode in ('upstream', 'reader')}
        lock = threading.Lock()
        original = SearchHandler.do_GET

        def serve(handler):
            if not handler.path.startswith('/cache-lock-probe.pdf?'):
                return original(handler)
            mode = urllib.parse.parse_qs(urllib.parse.urlsplit(handler.path).query)['mode'][0]
            match = re.fullmatch(r'bytes=(\d+)-(\d+)', handler.headers.get('Range', ''))
            start, end = int(match[1]), int(match[2])
            headers = {'Content-Type': 'application/pdf', 'Cache-Control': 'public, max-age=31536000',
                       'ETag': '"range-cache-probe"', 'Accept-Ranges': 'bytes',
                       'Content-Range': f'bytes {start}-{end}/{len(payload)}', 'Content-Length': str(end-start+1)}
            with lock:
                metrics[mode]['active'] += 1
                metrics[mode]['peak'] = max(metrics[mode]['peak'], metrics[mode]['active'])
            try:
                time.sleep(.08)
                handler.send_response(206)
                for name, value in headers.items():
                    handler.send_header(name, value)
                handler.end_headers()
                handler.wfile.write(payload[start:end+1])
                handler.wfile.flush()
            finally:
                with lock:
                    metrics[mode]['active'] -= 1

        # Playwright routing also disables HTTP caching. Use an un-routed context.
        with patch.object(SearchHandler, 'do_GET', serve), \
                self.browser.new_context(service_workers='block') as context:
            page = context.new_page()
            page.goto(self.origin + '/search/static/manifest.json')
            page.evaluate("async () => { window.__pdfNetwork = await import('/search/static/reader/pdf/reader-pdf-network.mjs'); }")
            for mode in ('upstream', 'reader'):
                results = page.evaluate('''async mode => {
                  const url = '/cache-lock-probe.pdf?mode=' + mode;
                  const policy = mode === 'reader' ? __pdfNetwork.createPdfFetchPolicy() : null;
                  policy?.add([url]);
                  try { return await Promise.all(Array.from({length:16}, async (_, index) => {
                    const headers = {Range:'bytes=' + index*128 + '-' + (index*128+127)};
                    const response = await fetch(url, {headers});
                    const bytes = new Uint8Array(await response.arrayBuffer());
                    return {status:response.status, range:response.headers.get('Content-Range'),
                            exact:bytes.length === 128 && bytes.every(value => value === index)};
                  })); } finally { policy?.dispose(); }
                }''', mode)
                self.assertEqual(results, [{'status':206, 'range':f'bytes {index*128}-{index*128+127}/2048',
                                            'exact':True} for index in range(16)])
        self.assertGreater(metrics['reader']['peak'], 1, metrics)
        self.assertEqual(self.errors, [])

    def test_pdf_fetch_policy_scopes_requests_preserves_options_and_restores_owner(self):
        with self.browser.new_context(service_workers='block') as context:
            page = context.new_page()
            page.goto(self.origin + '/search/static/manifest.json')
            result = page.evaluate('''async () => {
              const {createPdfFetchPolicy} = await import('/search/static/reader/pdf/reader-pdf-network.mjs');
              const native = fetch, calls = [], signal = new AbortController().signal;
              const init = {cache:'force-cache', signal, headers:{Range:'bytes=0-1'}};
              const spy = (input, options) => {calls.push({input, options}); return Promise.resolve(new Response('ok'));};
              globalThis.fetch = spy;
              const policy = createPdfFetchPolicy();
              try {
                policy.add(['/document.pdf']);
                await fetch('/document.pdf', init);
                await fetch('/document.pdf?other=1', init);
                policy.add(['/fallback.pdf']);
                const request = new Request(new URL('/fallback.pdf', location.href));
                await fetch(request, init);
                policy.dispose();
                const restored = fetch === spy;
                await fetch('/document.pdf', init);
                return {caches:calls.map(call => call.options.cache),
                         signals:calls[0].options.signal.aborted && calls[2].options.signal.aborted &&
                           !signal.aborted && calls[1].options.signal === signal && calls[3].options.signal === signal,
                        headers:calls.every(call => call.options.headers === init.headers),
                        request:calls[2].input === request, outside:calls[1].options === init,
                        restored, originalCache:init.cache};
              } finally { policy.dispose(); globalThis.fetch = native; }
            }''')
        self.assertEqual(result, {'caches':['no-store','force-cache','no-store','force-cache'],
                                 'signals':True, 'headers':True, 'request':True, 'outside':True,
                                 'restored':True, 'originalCache':'force-cache'})

    def test_v2_bucket_pdf_uses_external_proxy_without_nested_content_request(self):
        path = 'derived/test/' + 'a' * 32 + '/document.pdf'
        source = 'https://voiceofml-search.hf.space/api/reader-bucket-resource?path=' + path
        for width, height, opening in ((1280, 800, 'direct'), (390, 844, 'resolved')):
            with self.subTest(opening=opening, width=width):
                self.page.set_viewport_size({'width': width, 'height': height})
                held = []
                self.page.route('**/api/reader-bucket-resource?**', lambda route: held.append(route))
                self.page.route('**/api/reader-resolve?**', lambda route: route.fulfill(
                    content_type='application/json', body=json.dumps({
                        'url': source, 'download': SOURCE, 'extension': 'pdf',
                    })))
                options = dict(ext='pdf', title='Bucket PDF')
                if opening == 'direct':
                    options['url'] = '/api/reader-bucket-resource?path=' + path
                else:
                    options['id'] = '398vk0yyy8m29'
                with self.page.expect_request('**/api/reader-bucket-resource?**'):
                    self.page.goto(self.origin + '/search/static/reader.html?' + urllib.parse.urlencode(options),
                                   wait_until='domcontentloaded')
                deadline = time.monotonic() + 5
                while not held and time.monotonic() < deadline:
                    self.page.wait_for_timeout(20)
                self.assertEqual(len(held), 1)
                self.assertEqual(held[0].request.url, source)
                self.assertEqual(self.documents, [])
                self.assertEqual(self.page.locator('.reader-preparing-surface').count(), 0)
                self.assertEqual(self.page.locator('.reader-loading-indicator').count(), 1)
                held[0].fulfill(content_type='application/pdf', body=minimal_pdf())
                self.ready()
                self.assertEqual(self.page.locator('.reader-loading-indicator').count(), 0)
                self.assertGreaterEqual(self.page.evaluate("document.querySelector('.reader-page').getBoundingClientRect().top - document.querySelector('#viewport').getBoundingClientRect().top"), -1)
                self.page.unroute('**/api/reader-bucket-resource?**')

    def test_legacy_v2_bucket_pdf_links_stay_on_proxy_for_both_buckets(self):
        direct = []
        self.page.route('https://huggingface.co/**', lambda route: (direct.append(route.request.url), route.abort()))
        for bucket, path in (
            ('reader-assets-v2', 'documents/pdf/ppt/' + 'a' * 64 + '/document.pdf'),
            ('pdf-pages-v2', 'derived/test/' + 'b' * 32 + '/document.pdf'),
        ):
            with self.subTest(bucket=bucket):
                requested = []
                def proxy(route):
                    requested.append(route.request.url)
                    route.fulfill(content_type='application/pdf', body=minimal_pdf())
                self.page.route('**/api/reader-bucket-resource?**', proxy)
                source = f'https://huggingface.co/buckets/vomebook/{bucket}/resolve/{path}'
                self.page.goto(self.origin + '/search/static/reader.html?' + urllib.parse.urlencode(
                    dict(url=source, ext='pdf', title='Legacy bucket link')), wait_until='domcontentloaded')
                self.ready()
                self.assertEqual(len(requested), 1)
                self.assertTrue(requested[0].startswith('https://voiceofml-search.hf.space/api/reader-bucket-resource?'))
                self.assertEqual(urllib.parse.parse_qs(urllib.parse.urlsplit(requested[0]).query)['path'], [path])
                self.assertEqual(self.documents, [])
                self.assertEqual(direct, [])
                self.page.unroute('**/api/reader-bucket-resource?**', proxy)

    def test_pdf_engine_loads_while_id_resolution_is_pending(self):
        pending = []
        self.page.route('**/api/reader-resolve?**', lambda route: pending.append(route))
        with self.page.expect_worker() as opened:
            self.page.goto(self.origin + '/search/static/reader.html?id=398vk0yyy8m29&ext=pdf', wait_until='domcontentloaded')
        opened.value.evaluate('''() => new Promise((resolve, reject) => {
          const deadline = setTimeout(() => reject(Error('Worker did not initialize')), 5000);
          const check = () => globalThis.pdfjsWorker ? (clearTimeout(deadline), resolve(true)) : setTimeout(check, 10);
          check();
        })''')
        self.assertEqual(len(pending), 1)
        self.assertEqual(self.documents, [])
        pending[0].fulfill(content_type='application/json', body=json.dumps({
            'url': SOURCE, 'download': SOURCE, 'extension': 'pdf',
        }))
        self.ready()
        self.assertEqual(len(self.modules), 1)
        self.assertEqual(len(self.page.workers), 1)
        self.assertEqual(len(pending), 1)

    def test_early_resolve_runs_before_main_module_and_retries_transient_http_once(self):
        held, lookups = [], []
        self.page.route('**/static/reader.js*', lambda route: held.append(route))
        def lookup(route):
            lookups.append(route)
            if len(lookups) == 1:
                route.fulfill(status=503, body='try again')
            else:
                route.fulfill(content_type='application/json', body=json.dumps({
                    'url': SOURCE, 'download': SOURCE, 'extension': 'pdf',
                }))
        self.page.route('**/api/reader-resolve?**', lookup)
        self.page.goto(self.origin + '/search/static/reader.html?id=398vk0yyy8m29&ext=pdf', wait_until='commit')
        self.page.wait_for_function('() => !!window.__VOICE_READER_RESOLVE__')
        self.assertEqual(self.page.evaluate('() => window.__VOICE_READER_RESOLVE__.promise.then(x => x.status)'), 503)
        self.assertEqual(self.documents, [])
        self.page.unroute('**/static/reader.js*')
        for route in held: route.continue_()
        self.ready()
        self.assertEqual(len(lookups), 2)

    def test_cached_media_resolution_refreshes_early_signed_target(self):
        source = 'https://huggingface.co/datasets/VoiceOfML/Test/resolve/main/audio.mp3'
        cached = {'url': source, 'download': source, 'extension': 'mp3', 'original_extension': 'mp3',
                  'title': 'Audio', 'filename': 'audio.mp3', 'repo': 'VOMEBOOK', 'folder': ['music']}
        signed = 'https://us.aws.cdn.hf.co/signed/audio.wav?Expires=' + str(int(time.time()) + 3600)
        self.page.add_init_script('sessionStorage.setItem("reader-resolve:aaaaaaaaaaaaa", ' +
            json.dumps(json.dumps(cached)) + ');')
        lookups = []
        def resolve(route):
            lookups.append(route.request.url)
            route.fulfill(content_type='application/json', body=json.dumps({**cached, 'content_cdn': signed}),
                          headers={'Access-Control-Allow-Origin': '*'})
        self.page.route('**/api/reader-resolve?**', resolve)
        self.page.route('https://us.aws.cdn.hf.co/**', lambda route: route.fulfill(
            content_type='audio/wav', body=minimal_wav()))
        self.page.goto(self.origin + '/search/static/reader.html?id=aaaaaaaaaaaaa&ext=mp3&title=Audio',
                       wait_until='domcontentloaded')
        audio = self.page.locator('.reader-audio')
        audio.wait_for(state='attached')
        self.page.wait_for_function("() => document.querySelector('.reader-audio')?.src.startsWith('https://us.aws.cdn.hf.co/')")
        self.assertEqual(audio.evaluate("element => ({src: element.src, preload: element.preload})"),
                         {'src': signed, 'preload': 'metadata'})
        self.assertEqual(len(lookups), 1)
        self.assertEqual(self.documents, [])
        self.assertEqual(self.errors, [])

    def test_cached_media_signed_target_skips_early_network_lookup(self):
        source = 'https://huggingface.co/datasets/VoiceOfML/Test/resolve/main/audio.mp3'
        signed = 'https://us.aws.cdn.hf.co/signed/audio.wav?Expires=' + str(int(time.time()) + 3600)
        cached = {'url': source, 'download': source, 'extension': 'mp3', 'original_extension': 'mp3',
                  'title': 'Audio', 'filename': 'audio.mp3', 'repo': 'VOMEBOOK', 'folder': ['music'],
                  'content_cdn': signed}
        self.page.add_init_script('sessionStorage.setItem("reader-resolve:aaaaaaaaaaaaa", ' +
            json.dumps(json.dumps(cached)) + ');')
        lookups = []
        self.page.route('**/api/reader-resolve?**', lambda route: (lookups.append(route.request.url), route.abort()))
        self.page.route('https://us.aws.cdn.hf.co/**', lambda route: route.fulfill(
            content_type='audio/wav', body=minimal_wav()))
        self.page.goto(self.origin + '/search/static/reader.html?id=aaaaaaaaaaaaa&ext=mp3&title=Audio',
                       wait_until='domcontentloaded')
        audio = self.page.locator('.reader-audio')
        audio.wait_for(state='attached')
        self.page.wait_for_function("() => document.querySelector('.reader-audio')?.src.startsWith('https://us.aws.cdn.hf.co/')")
        self.assertEqual(audio.evaluate("element => ({src: element.src, preload: element.preload})"),
                         {'src': signed, 'preload': 'metadata'})
        self.assertEqual(lookups, [])
        self.assertEqual(self.documents, [])
        self.assertEqual(self.errors, [])

    def test_media_placeholder_appears_before_module_and_is_adopted(self):
        source = 'https://huggingface.co/datasets/VoiceOfML/Test/resolve/main/audio.mp3'
        signed = 'https://us.aws.cdn.hf.co/signed/audio.wav?Expires=' + str(int(time.time()) + 3600)
        held, lookups = [], []
        self.page.route('**/static/reader.js*', lambda route: held.append(route))
        def resolve(route):
            lookups.append(route.request.url)
            route.fulfill(content_type='application/json', body=json.dumps({
                'url': source, 'download': source, 'extension': 'mp3', 'original_extension': 'mp3',
                'title': 'Audio', 'content_cdn': signed}), headers={'Access-Control-Allow-Origin': '*'})
        self.page.route('**/api/reader-resolve?**', resolve)
        self.page.route('https://us.aws.cdn.hf.co/**', lambda route: route.fulfill(
            content_type='audio/wav', body=minimal_wav()))
        self.page.goto(self.origin + '/search/static/reader.html?id=aaaaaaaaaaaaa&ext=mp3&title=Audio',
                       wait_until='commit')
        audio = self.page.locator('.reader-audio')
        audio.wait_for(state='attached')
        self.page.wait_for_function("() => document.querySelector('.reader-audio')?.src.startsWith('https://us.aws.cdn.hf.co/')")
        self.assertEqual(self.page.locator('.reader-audio').count(), 1)
        self.assertTrue(audio.evaluate("element => element.controls && element.preload === 'metadata'"))
        self.assertTrue(self.page.evaluate('() => !!window.__VOICE_READER_EARLY_MEDIA__'))
        self.page.evaluate("() => { window.__earlyAudioNode = document.querySelector('.reader-audio'); }")
        self.assertEqual(self.documents, [])
        self.page.unroute('**/static/reader.js*')
        for route in held: route.continue_()
        self.page.locator('html[data-reader-phase="ready"]').wait_for()
        self.assertEqual(self.page.locator('.reader-audio').count(), 1)
        self.assertTrue(self.page.evaluate("() => document.querySelector('.reader-audio') === window.__earlyAudioNode"))
        self.assertEqual(self.page.locator('#status').text_content(), '音频')
        self.assertEqual(len(lookups), 1)
        self.assertEqual(self.errors, [])

    def test_early_media_placeholder_removed_when_resolution_is_not_media(self):
        source = 'https://huggingface.co/datasets/VoiceOfML/Test/resolve/main/book.txt'
        cors = {'Access-Control-Allow-Origin': '*'}
        self.page.route('**/api/reader-resolve?**', lambda route: route.fulfill(content_type='application/json',
            headers=cors, body=json.dumps({'url': source, 'download': source, 'extension': 'txt',
                                           'original_extension': 'txt', 'title': 'Text'})))
        self.page.route('**/api/reader-content**', lambda route: route.fulfill(
            content_type='text/plain', headers=cors, body='Readable text'))
        self.page.goto(self.origin + '/search/static/reader.html?id=aaaaaaaaaaaaa&ext=mp4&title=Mismatch',
                       wait_until='domcontentloaded')
        self.page.locator('html[data-reader-phase="ready"]').wait_for()
        self.assertEqual(self.page.locator('.reader-audio, .reader-video').count(), 0)
        self.assertEqual(self.page.locator('.reader-text').text_content(), 'Readable text')
        self.assertEqual(self.page.locator('#status').text_content(), '已加载')
        self.assertEqual(self.errors, [])

    def test_cached_image_metadata_refreshes_early_signed_target(self):
        source = 'https://huggingface.co/datasets/VoiceOfML/Test/resolve/main/poster.jpg'
        image = b'GIF89a\x01\x00\x01\x00\x80\x00\x00\x00\x00\x00\xff\xff\xff!\xf9\x04\x01\x00\x00\x00\x00,\x00\x00\x00\x00\x01\x00\x01\x00\x00\x02\x02D\x01\x00;'
        cached = {'url': source, 'download': source, 'extension': 'jpg', 'original_extension': 'jpg',
                  'title': 'Poster', 'filename': 'poster.jpg', 'repo': 'VOMEBOOK', 'folder': ['images']}
        signed = 'https://us.aws.cdn.hf.co/signed/poster.jpg?Expires=' + str(int(time.time()) + 3600)
        self.page.add_init_script('sessionStorage.setItem("reader-resolve:aaaaaaaaaaaaa", ' +
            json.dumps(json.dumps(cached)) + ');')
        lookups, proxy = [], []
        def resolve(route):
            lookups.append(route.request.url)
            route.fulfill(content_type='application/json', headers={'Access-Control-Allow-Origin': '*'},
                          body=json.dumps({**cached, 'content_cdn': signed}))
        self.page.route('**/api/reader-resolve?**', resolve)
        self.page.route('https://us.aws.cdn.hf.co/**', lambda route: route.fulfill(content_type='image/gif', body=image))
        self.page.route('**/api/reader-content**', lambda route: (proxy.append(route.request.url), route.abort()))
        self.page.goto(self.origin + '/search/static/reader.html?id=aaaaaaaaaaaaa&ext=jpg&title=Poster',
                       wait_until='domcontentloaded')
        self.page.locator('.reader-image').wait_for()
        self.page.wait_for_function("() => { const image = document.querySelector('.reader-image'); return !!image && image.complete && image.naturalWidth > 0; }")
        self.assertEqual(self.page.locator('.reader-image').evaluate('image => image.src'), signed)
        self.assertEqual(len(lookups), 1)
        self.assertEqual(proxy, [])
        self.assertEqual(self.page.locator('#status').text_content(), '图片')
        self.assertEqual(self.errors, [])

    def test_signed_image_failure_falls_back_to_proxy(self):
        source = 'https://huggingface.co/datasets/VoiceOfML/Test/resolve/main/poster.jpg'
        image = b'GIF89a\x01\x00\x01\x00\x80\x00\x00\x00\x00\x00\xff\xff\xff!\xf9\x04\x01\x00\x00\x00\x00,\x00\x00\x00\x00\x01\x00\x01\x00\x00\x02\x02D\x01\x00;'
        signed = 'https://us.aws.cdn.hf.co/signed/poster.jpg?Expires=' + str(int(time.time()) + 3600)
        cdn, proxy, direct = [], [], []
        self.page.route('**/api/reader-resolve?**', lambda route: route.fulfill(content_type='application/json',
            headers={'Access-Control-Allow-Origin': '*'}, body=json.dumps({'url': source, 'download': source,
                'extension': 'jpg', 'original_extension': 'jpg', 'title': 'Poster', 'content_cdn': signed})))
        self.page.route('https://us.aws.cdn.hf.co/**', lambda route: (cdn.append(route.request.url), route.abort()))
        self.page.route('**/api/reader-content**', lambda route: (proxy.append(route.request.url), route.fulfill(
            content_type='image/gif', body=image)))
        self.page.route(source, lambda route: (direct.append(route.request.url), route.abort()))
        self.page.goto(self.origin + '/search/static/reader.html?id=aaaaaaaaaaaaa&ext=jpg&title=Poster',
                       wait_until='domcontentloaded')
        self.page.locator('.reader-image').wait_for()
        self.page.wait_for_function("() => { const image = document.querySelector('.reader-image'); return !!image && image.complete && image.naturalWidth > 0; }")
        self.assertEqual(self.page.locator('.reader-image').evaluate('image => image.src'), proxy[0])
        self.assertTrue(cdn)
        self.assertEqual(len(proxy), 1)
        self.assertEqual(direct, [])
        self.assertEqual(self.page.locator('#status').text_content(), '图片')
        self.assertEqual(self.errors, [])

    def test_demand_id_partial_body_stall_recovers_before_total_deadline(self):
        self.page.set_default_timeout(2500)
        self.page.add_init_script('''(() => {
          const nativeFetch=fetch,nativeTimer=setTimeout;
          window.__idLookups=0;window.__partialCancelled=false;
          window.setTimeout=(callback,delay,...args)=>nativeTimer(callback,delay===10000?100:delay,...args);
          window.fetch=(url,init)=>{
            if(!String(url).includes('/api/reader-resolve?'))return nativeFetch(url,init);
            __idLookups++;
            if(__idLookups===1)return Promise.resolve(new Response('temporary',{status:503}));
            if(__idLookups!==2)return nativeFetch(url,init);
            return Promise.resolve(new Response(new ReadableStream({start(controller){
              controller.enqueue(new TextEncoder().encode('{"url":"abandoned'));
              init.signal.addEventListener('abort',()=>{
                __partialCancelled=true;controller.error(init.signal.reason);
              },{once:true});
            }}),{headers:{'Content-Type':'application/json'}}));
          };
        })();''')
        self.page.route('**/api/reader-resolve?**',lambda route:route.fulfill(
            content_type='application/json',body=json.dumps({'url':SOURCE,'download':SOURCE,'extension':'pdf'})))
        self.page.goto(self.origin+'/search/static/reader.html?id=398vk0yyy8m29&ext=pdf',wait_until='domcontentloaded')
        self.ready()
        self.assertEqual(self.page.evaluate('__idLookups'),3)
        self.assertTrue(self.page.evaluate('__partialCancelled'))
        self.assertEqual(len(self.documents),1)

    def test_disposal_terminates_prepared_worker_and_pending_resolve(self):
        self.page.add_init_script('''window.__lookupAborted = false;
          const nativeFetch = window.fetch;
          window.fetch = (url, options) => String(url).includes('/api/reader-resolve?')
            ? new Promise((resolve, reject) => options.signal.addEventListener('abort', () => {
                window.__lookupAborted = true; reject(new DOMException('closed', 'AbortError'));
              }, {once:true})) : nativeFetch(url, options);''')
        with self.page.expect_worker() as opened:
            self.page.goto(self.origin + '/search/static/reader.html?id=398vk0yyy8m29&ext=pdf', wait_until='domcontentloaded')
        with opened.value.expect_event('close'):
            self.page.evaluate("() => window.dispatchEvent(new Event('pagehide'))")
        self.assertTrue(self.page.evaluate('() => window.__lookupAborted'))
        self.assertEqual(self.documents, [])
        self.assertEqual(self.errors, [])

    def assert_pdf_module_requests(self, requests, retries):
        # Chromium may retry a failed modulepreload on demand at the original
        # URL before it exposes the import error to the Reader. All Reader
        # retries must still be ordered, bounded, and use the same module path.
        parsed = [urllib.parse.urlsplit(url) for url in requests]
        retry_queries = [f'reader-module-retry={attempt}' for attempt in range(1, retries + 1)]
        queries = [url.query for url in parsed]
        self.assertTrue(parsed and all(url.path == parsed[0].path for url in parsed), requests)
        self.assertIn(queries, [[''] + retry_queries, ['', ''] + retry_queries])

    def test_first_connection_failure_recovers_with_real_pdf_engine(self):
        def serve(route):
            if 'reader-module-retry' not in route.request.url:
                route.abort('connectionreset')
            else:
                route.continue_()
        self.page.route(MODULE, serve)
        self.open()
        self.ready()
        self.assert_pdf_module_requests(self.modules, 1)
        self.assertEqual(len(self.documents), 1)

    def test_http_failure_recovers_on_last_attempt(self):
        self.page.route(MODULE, lambda route: route.continue_()
                        if 'reader-module-retry=2' in route.request.url
                        else route.fulfill(status=503, body='temporarily unavailable'))
        self.open()
        self.ready()
        self.assert_pdf_module_requests(self.modules, 2)

    def test_exhaustion_has_bounded_requests_and_manual_reload_recovers(self):
        self.page.route(MODULE, lambda route: route.abort('connectionreset'))
        self.open()
        self.page.locator('#reader-engine-retry').wait_for()
        self.assert_pdf_module_requests(self.modules, 2)
        self.assertEqual(len(self.documents), 1)
        self.assertEqual(self.page.locator('#content').get_attribute('data-error-code'), 'READER_ENGINE_NETWORK')
        self.assertNotIn('Failed to fetch', self.page.locator('.reader-error').inner_text())
        self.page.unroute(MODULE)
        self.page.locator('#reader-engine-retry').click()
        self.ready()
        self.assertEqual(len(self.documents), 2)

    def test_disposal_cancels_retry_backoff(self):
        self.page.route(MODULE, lambda route: route.abort('connectionreset'))
        self.open()
        self.page.wait_for_timeout(100)
        self.page.evaluate("() => window.dispatchEvent(new Event('pagehide'))")
        self.page.wait_for_timeout(1800)
        self.assert_pdf_module_requests(self.modules, 0)
        self.assertLessEqual(len(self.documents), 1)
        self.assertEqual(self.errors, [])

    def test_timed_out_import_cannot_start_document_after_disposal(self):
        held = []
        self.page.add_init_script('''const native = window.setTimeout.bind(window);
          window.setTimeout = (fn, ms, ...args) => native(fn, ms === 20000 ? 50 : ms, ...args);''')
        self.page.route(MODULE, lambda route: held.append(route))
        self.open()
        self.page.locator('#reader-engine-retry').wait_for()
        self.assertEqual(len(self.modules), 3)
        for route in held:
            route.fulfill(content_type='text/javascript', body='''
              export const GlobalWorkerOptions = {};
              export function getDocument() { window.__latePdfStarted=true; throw Error('late'); }
            ''')
        self.page.wait_for_timeout(200)
        self.assertFalse(self.page.evaluate('() => !!window.__latePdfStarted'))
        self.assertEqual(len(self.documents), 1)
        self.assertEqual(self.errors, [])

    def test_syntax_error_is_not_retried_as_network_failure(self):
        self.page.route(MODULE, lambda route: route.fulfill(content_type='text/javascript', body='export const = ;'))
        self.open()
        self.page.locator('.reader-error').wait_for()
        self.assertEqual(len(self.modules), 1)
        self.assertEqual(self.page.locator('#reader-engine-retry').count(), 0)

    def test_first_http_failure_recovers_under_real_service_worker(self):
        original = SearchHandler.do_GET
        requests = []
        def serve(handler):
            if '/vendor/pdf.min.' in handler.path:
                requests.append(handler.path)
                # Fail the base URL consistently, including a browser-owned
                # retry after the failed modulepreload.
                if not urllib.parse.urlsplit(handler.path).query:
                    handler.send_error(503)
                    return
            original(handler)
        with patch.object(SearchHandler, 'do_GET', serve), \
                self.browser.new_context(service_workers='allow') as context:
            page = context.new_page()
            context.route('**/api/reader-content**', lambda route: route.fulfill(
                content_type='application/pdf', body=minimal_pdf()))
            page.goto(self.origin + '/search/manifest.json')
            page.evaluate('''async () => {
              await navigator.serviceWorker.register('/search/sw.js',{scope:'/search/'});
              await navigator.serviceWorker.ready;
            }''')
            page.goto(self.origin + '/search/static/reader.html?' + urllib.parse.urlencode(
                dict(url=SOURCE, ext='pdf', title='Cold SW retry')))
            page.locator('.reader-page canvas.ready').wait_for(state='attached', timeout=15000)
            self.assertTrue(page.evaluate('() => !!navigator.serviceWorker.controller'))
            self.assert_pdf_module_requests(requests, 1)

    def test_engine_preload_starts_while_reader_dependency_is_still_pending(self):
        held=[]
        self.page.route('**/static/reader/core/reader-runtime.js',lambda route:held.append(route))
        self.page.goto(self.origin+'/static/reader.html?'+urllib.parse.urlencode(dict(url=SOURCE,ext='pdf')),wait_until='commit')
        self.page.locator('link[rel="modulepreload"][href*="pdf.min"]').wait_for(state='attached')
        for _ in range(100):
            if held: break
            self.page.wait_for_timeout(10)
        for _ in range(100):
            if self.modules: break
            self.page.wait_for_timeout(10)
        self.assertGreaterEqual(len(self.modules),1)
        self.assertEqual(len(self.documents),0)
        self.assertEqual(len(held),1)
        self.page.unroute('**/static/reader/core/reader-runtime.js')
        held[0].continue_()
        self.ready()
        self.assertEqual(len(self.modules),1)
