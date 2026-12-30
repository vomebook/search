"""Native PDF first-paint safety gates using actual pinned PDF.js."""
import contextlib
import functools
import hashlib
import http.server
import io
import os
import shutil
from pathlib import Path
import re
import subprocess
import tempfile
import threading
import time
import unittest
from urllib.parse import urlencode

from playwright.sync_api import sync_playwright
from tests.support.browser_support import ROOT, SearchHandler, ServerState, local_server

SOURCE = "https://huggingface.co/datasets/VoiceOfML/Test/resolve/main/first-page-staged.pdf"


def sparse_pdf(count=130, declared=None, stride=71680, nested=False, linked_padding=False, xfa=False, root_at_end=False,
               parent_id=5000, inline_resources=False):
    declared = count if declared is None else declared
    ids = [10 + 3 * index for index in range(count)]
    root, catalog = (parent_id, parent_id+1) if root_at_end else (2, 1)
    if root_at_end and (nested or xfa):
        raise ValueError('tail fixture is intentionally a simple page tree')
    objects = {
        catalog: b"<< /Type /Catalog /Pages 2 0 R /AcroForm << /XFA [ (template) 5 0 R (datasets) 6 0 R ] >> >>" if xfa
           else f"<< /Type /Catalog /Pages {root} 0 R >>".encode(),
        root: (f'<< /Type /Pages /Count {declared} /Kids [{"10 0 R 4 0 R" if nested else " ".join(f"{n} 0 R" for n in ids)}] >>').encode(),
        3: b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    }
    if nested:
        objects[4] = (f'<< /Type /Pages /Parent 2 0 R /Count {declared - 1} /Kids [{" ".join(f"{n} 0 R" for n in ids[1:])}] >>').encode()
    if xfa:
        objects[5]=b"<< /Length 35 >>\nstream\n<template xmlns='http://www.xfa.org'/>\nendstream"
        objects[6]=b"<< /Length 11 >>\nstream\n<datasets/>\nendstream"
    if root_at_end:
        objects[7]=b"<< /Font << /F1 3 0 R >> >>"
    for index, number in enumerate(ids):
        text = f"BT /F1 14 Tf 10 20 Td (Page {index + 1}) Tj ET".encode()
        if linked_padding:
            text += b'\n%' + hashlib.shake_256(str(index).encode()).hexdigest(stride//2).encode() + b'\n'
        parent = 4 if nested and index else root
        resources = "7 0 R" if root_at_end and not inline_resources else "<< /Font << /F1 3 0 R >> >>"
        page_fields = (f"/Contents {number + 1} 0 R /Resources {resources}" if inline_resources else
                       f"/Resources {resources} /Contents {number + 1} 0 R")
        objects[number] = (f"<< /Type /Page /Parent {parent} 0 R /MediaBox [0 0 200 50] {page_fields} >>").encode()
        objects[number + 1] = f"<< /Length {len(text)} >>\nstream\n".encode() + text + b"\nendstream"
        objects[number + 2] = f"<< /Length {stride} >>\nstream\n".encode() + b"x" * stride + b"\nendstream"
    payload, offsets = bytearray(b"%PDF-1.7\n"), {}
    order = sorted(objects)
    if root_at_end:
        order.remove(ids[0])
        order.insert(0, ids[0])
    for number in order:
        body = objects[number]
        offsets[number] = len(payload)
        payload.extend(f"{number} 0 obj\n".encode() + body + b"\nendobj\n")
    xref = len(payload)
    payload.extend(f"xref\n0 {max(objects) + 1}\n0000000000 65535 f \n".encode())
    for number in range(1, max(objects) + 1):
        payload.extend((f"{offsets[number]:010d} 00000 n \n" if number in offsets else "0000000000 00000 f \n").encode())
    payload.extend(f"trailer\n<< /Size {max(objects) + 1} /Root {catalog} 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode())
    return bytes(payload)


def reordered_linearized_pdf():
    # Start from a genuinely linearized PDF, then append a newer page tree whose
    # first two pages are reversed. The old /L no longer equals the file length;
    # the current catalog, not the old first-page hint, must define identity.
    with tempfile.TemporaryDirectory(prefix='reader-linearized-fixture-') as tmp:
        source=Path(tmp)/'source.pdf';linear=Path(tmp)/'linear.pdf'
        source.write_bytes(sparse_pdf(nested=True,linked_padding=True))
        subprocess.run(['qpdf','--linearize','--stream-data=preserve','--preserve-unreferenced',str(source),str(linear)],check=True,capture_output=True)
        pdf=linear.read_bytes()
        objects={}
        from pypdf import PdfReader
        reader=PdfReader(io.BytesIO(pdf))
        refs=[(page.indirect_reference.idnum,page.indirect_reference.generation) for page in reader.pages]
        for number,_generation in refs:
            objects[number]=subprocess.run(['qpdf',f'--show-object={number}',str(linear)],capture_output=True,check=True).stdout.strip()
    root=reader.trailer['/Root'].indirect_reference
    pages=reader.trailer['/Root']['/Pages'].indirect_reference
    catalog=reader.trailer['/Root']
    if set(str(key) for key in catalog.keys())!={'/Type','/Pages'}:
        raise RuntimeError('unexpected linearized fixture catalog')
    order=[refs[1],refs[0],*refs[2:]]
    old=int(re.findall(rb'startxref\s+(\d+)',pdf)[-1]);entries={}
    def append(obj,content):
        nonlocal pdf
        entries[obj]=len(pdf);pdf+=f'\n{obj} 0 obj\n'.encode()+content+b'\nendobj\n'
    append(pages.idnum,(f'<< /Type /Pages /Count {len(order)} /Kids ['+
        ' '.join(f'{number} {generation} R' for number,generation in order)+'] >>').encode())
    for number,generation in refs:
        if generation != 0:raise RuntimeError('unexpected generation in linearized fixture')
        raw=objects[number]
        updated,count=re.subn(rb'/Parent\s+\d+\s+\d+\s+R',f'/Parent {pages.idnum} 0 R'.encode(),raw,count=1)
        if count != 1:raise RuntimeError('missing page parent')
        append(number,updated)
    size=max(int(reader.trailer['/Size']),max(entries)+1)
    # Add a large valid incremental-update comment so the final object graph
    # stays small while exercising the large-file opening path.
    padding=b'\n%'+b'P'*(9*1024*1024)+b'\n'
    pdf+=padding
    pdf+=b'\n';xref=len(pdf);pdf+=b'xref\n'
    for number,offset in sorted(entries.items()):pdf+=f'{number} 1\n{offset:010d} 00000 n \n'.encode()
    pdf+=(f'trailer\n<< /Size {size} /Root {root.idnum} {root.generation} R /Prev {old} >>\n'
          f'startxref\n{xref}\n%%EOF\n').encode()
    return pdf


@contextlib.contextmanager
def range_source(payload):
    identity = '"' + hashlib.sha256(payload).hexdigest() + '"'
    state = {"block": threading.Event(), "blocked": threading.Event(), "requests": [], "changed": False, "active": 0, "peak": 0, "fail_from": None,
             "block_from": 262144, "block_timeout": 15, "delay": 0, "delay_from": 0}
    lock = threading.Lock()

    built = Path(os.environ['READER_BUILT_SITE']) if os.environ.get('READER_BUILT_SITE') else None
    project = os.environ.get('READER_BUILT_PROJECT', 'github')

    class Handler(SearchHandler):
        def translate_path(self, path):
            if built:
                if path.startswith('/search/'):
                    path=path[len('/search'):]
                if project == 'hf' and path.startswith('/static/'):
                    path=path[len('/static'):]
                return http.server.SimpleHTTPRequestHandler.translate_path(self,path)
            return super().translate_path(path)

        def do_GET(self):
            if not self.path.startswith("/api/reader-content?"):
                return super().do_GET()
            match = re.fullmatch(r"bytes=(\d+)-(\d+)", self.headers.get("Range", ""))
            if not match:
                self.send_error(400)
                return
            begin, end = int(match[1]), min(int(match[2]), len(payload) - 1)
            if begin > end:
                self.send_error(416)
                return
            with lock:
                state["requests"].append((begin, end))
                state["active"] += 1
                state["peak"] = max(state["peak"],state["active"])
                delay = state['delay'] if begin >= state['delay_from'] and end < len(payload) - 524288 else 0
            if delay:
                time.sleep(delay)
            if begin >= state['block_from'] and end < len(payload) - 524288:
                state['blocked'].set()
                state["block"].wait(timeout=state['block_timeout'])
            with lock:
                etag = '"changed"' if state["changed"] and begin >= 262144 and end < len(payload) - 524288 else identity
                fail = state['fail_from'] is not None and begin >= state['fail_from'] and end < len(payload) - 524288
            body = payload[begin:end + 1]
            try:
                if fail:
                    self.send_error(503)
                    return
                self.send_response(206)
                for key, value in {
                    "Content-Type": "application/pdf", "Content-Length": str(len(body)),
                    "Content-Range": f"bytes {begin}-{end}/{len(payload)}", "ETag": etag,
                    "Access-Control-Allow-Origin": "*",
                    "Access-Control-Expose-Headers": "Content-Range,ETag,Content-Length",
                }.items():
                    self.send_header(key, value)
                self.end_headers()
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError):
                pass
            finally:
                with lock: state["active"] -= 1

    Handler.state = ServerState()
    handler = functools.partial(Handler, directory=str(built or ROOT))
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
    # The per-test server also polls for shutdown; avoid waiting the 0.5 s default.
    thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}", state, lock
    finally:
        state["block"].set()
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


class PdfFirstPageTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        stack = contextlib.ExitStack()
        cls.addClassCleanup(stack.close)
        cls.origin, _ = stack.enter_context(local_server())
        playwright = stack.enter_context(sync_playwright())
        browser = getattr(playwright, os.environ.get("READER_TEST_BROWSER", "chromium"))
        cls.browser = browser.launch(headless=True, args=["--no-sandbox"] if browser == playwright.chromium else [])
        cls.addClassCleanup(cls.browser.close)

    def open(self, page, source):
        page.add_init_script('''(() => {
          const native=fetch, origin=ORIGIN;
          window.fetch=(input,init)=>{const url=String(input);return native(url.includes('/api/reader-content?')
            ? origin+'/api/reader-content?'+url.split('/api/reader-content?')[1] : input,init)};
        })()'''.replace("ORIGIN", repr(source)))
        prefix = "/static" if os.environ.get('READER_BUILT_PROJECT') == 'hf' else "/search/static"
        page.goto(source + prefix + "/reader.html?" + urlencode({"url": SOURCE, "ext": "pdf"}), wait_until="domcontentloaded")

    def open_controls(self, page):
        # Mobile hides page/zoom controls in favour of the progress bar and zoom popover;
        # these transport fixtures exercise the desktop toolbar controls.
        if page.evaluate("() => innerWidth <= 600"):
            size = page.viewport_size or {"width": 900, "height": 844}
            page.set_viewport_size({**size, "width": 900})
            page.wait_for_function("() => document.querySelector('.page-controls').parentElement.classList.contains('reader-actions')")
        page.locator('#history').evaluate("b => { if (b.getAttribute('aria-expanded') !== 'true') b.click(); }")
        page.wait_for_function("() => !document.querySelector('#history-panel').hidden")

    def test_long_retry_after_on_initial_range_never_retries_early(self):
        payload=sparse_pdf()
        with range_source(payload) as (source,state,_lock):
            context=self.browser.new_context(service_workers='block');self.addCleanup(context.close)
            page=context.new_page();attempts=[]
            def rate_limit(route):
                attempts.append(route.request.headers.get('range'))
                route.fulfill(status=429,headers={'Retry-After':'60'},body='busy')
            page.route('**/api/reader-content?**',rate_limit)
            self.open(page,source)
            try:page.locator('#reader-engine-retry').wait_for(timeout=20000)
            except Exception as error:
                self.fail(str({'error':str(error),'attempts':attempts,
                  'state':page.evaluate('''()=>({phase:document.documentElement.dataset.readerPhase,status:document.querySelector('#status')?.textContent,
                    error:document.querySelector('.reader-error')?.textContent})''')}))
            self.assertEqual(page.locator('#status').text_content(),'无法打开')
            self.assertEqual(page.locator('#content').get_attribute('data-error-code'),'READER_PDF_TRANSPORT')
            self.assertIn('请求过于频繁',page.locator('.reader-error').text_content())
            page.wait_for_timeout(1200)
            self.assertEqual(len(attempts),1,'long Retry-After must not trigger nested early retries')
            self.assertEqual(state['requests'],[])

    def test_first_page_reused_and_wrong_count_corrected(self):
        with range_source(sparse_pdf(declared=135)) as (source, state, lock):
            context = self.browser.new_context(viewport={"width":390,"height":844}, service_workers="block")
            self.addCleanup(context.close)
            page = context.new_page(); errors = []
            page.on("pageerror", lambda error: errors.append(str(error)))
            self.open(page, source)
            opening = page.locator('.reader-page[data-preview-ready="1"]')
            opening.locator("canvas.ready").wait_for(timeout=15000)
            self.assertIn("正在检查文档", page.locator("#status").text_content())
            self.assertEqual(page.locator("#page-total").text_content(), "")
            if not page.locator('.page-controls').evaluate('node => node.hidden'):
                self.assertTrue(page.locator('#page-number').is_hidden())
            self.assertTrue(page.locator("#bookmark-ribbon").is_disabled())
            page.wait_for_function("()=>document.querySelector('.reader-pdf-opening .reader-pdf-text')?.textContent.includes('Page 1')")
            page.evaluate('''() => {
              const shell=document.querySelector('.reader-pdf-opening');window.__opening=shell;
              const layer=shell.querySelector('.reader-pdf-text');const range=document.createRange();range.selectNodeContents(layer);
              getSelection().removeAllRanges();getSelection().addRange(range);
            }''')
            self.assertIn("Page 1", page.evaluate("() => getSelection().toString()"))
            with lock:
                self.assertLess(len(state["requests"]), 130)
            state["block"].set()
            page.wait_for_function("()=>document.documentElement.dataset.readerPhase==='ready'", timeout=30000)
            self.assertEqual(page.locator("#page-number").get_attribute("max"), "130")
            self.assertEqual(page.locator("#status").text_content(), "130 页")
            self.assertFalse(page.locator("#bookmark-ribbon").is_disabled())
            self.assertTrue(page.evaluate("() => window.__opening===document.querySelector('.reader-page[data-page=\"1\"]')"))
            self.assertIn("Page 1", page.evaluate("() => getSelection().toString()"))
            self.open_controls(page)
            page.locator("#page-number").fill("130");page.locator("#page-number").dispatch_event("change")
            page.locator('.reader-page[data-page="130"] canvas.ready').wait_for(timeout=15000)
            page.wait_for_function('''()=>document.querySelector('.reader-page[data-page="130"]')?.dataset.textReady==='1' ''')
            self.assertIn("Page 130", page.locator('.reader-page[data-page="130"] .reader-pdf-text').text_content())
            self.assertEqual(errors, [])

    def test_staged_first_canvas_walks_and_installs_page_one_in_one_worker_request(self):
        with range_source(sparse_pdf(nested=True)) as (source, state, _lock):
            with self.browser.new_context(service_workers='block') as context:
                page = context.new_page()
                page.add_init_script('''(() => {
                  const send = Worker.prototype.postMessage;
                  window.__pageOneMessages = [];
                  Worker.prototype.postMessage = function(message, ...rest) {
                    const action = message?.action;
                    if (['ReaderPrepareFirstPage', 'ReaderGetPagePrefix', 'ReaderInstallPagePrefix', 'GetPage'].includes(action))
                      window.__pageOneMessages.push(action);
                    return send.call(this, message, ...rest);
                  };
                })()''')
                self.open(page, source)
                page.locator('.reader-page[data-preview-ready="1"] canvas.ready').wait_for(timeout=15000)
                messages = page.evaluate('window.__pageOneMessages')
                self.assertIn('GetPage', messages)
                self.assertEqual(messages[:messages.index('GetPage')], ['ReaderPrepareFirstPage'])
                self.assertEqual(page.locator('#page-total').text_content(), '')
                self.assertTrue(page.locator('#bookmark-ribbon').is_disabled())
                state['block'].set()
                page.wait_for_function("()=>document.documentElement.dataset.readerPhase==='ready'", timeout=30000)
                self.assertEqual(page.locator('#page-number').get_attribute('max'), '130')

    def test_nested_tree_first_page_does_not_wait_for_other_pages(self):
        with range_source(sparse_pdf(nested=True)) as (source, state, lock):
            context=self.browser.new_context(service_workers="block");self.addCleanup(context.close)
            page=context.new_page();self.open(page,source)
            page.locator('.reader-page[data-preview-ready="1"] canvas.ready').wait_for(timeout=15000)
            deadline=time.monotonic()+5
            while time.monotonic()<deadline:
                with lock:
                    active=state['active']
                if active>1:break
                page.wait_for_timeout(50)
            with lock:
                self.assertLess(len(state["requests"]), 15)
                self.assertGreater(state["active"],1)
                self.assertLessEqual(state["peak"],26)  # 24 demand reads plus initial/tail
            if not page.locator('.page-controls').evaluate('node => node.hidden'):
                self.assertTrue(page.locator('#page-number').is_hidden())
            state["block"].set()
            page.wait_for_function("()=>document.documentElement.dataset.readerPhase==='ready'",timeout=30000)
            self.assertEqual(page.locator('#page-number').get_attribute('max'),'130')
            page.locator('#page-number').fill('130');page.locator('#page-number').dispatch_event('change')
            page.locator('.reader-page[data-page="130"] canvas.ready').wait_for(timeout=15000)

    def test_tail_page_tree_is_staged_but_count_still_recovers(self):
        with range_source(sparse_pdf(declared=135, root_at_end=True)) as (source,state,_lock):
            context=self.browser.new_context(service_workers="block");self.addCleanup(context.close)
            page=context.new_page();self.open(page,source)
            page.locator('.reader-page[data-preview-ready="1"] canvas.ready').wait_for(timeout=15000)
            if not page.locator('.page-controls').evaluate('node => node.hidden'):
                self.assertTrue(page.locator('#page-number').is_hidden())
            self.assertEqual(page.locator('#page-total').text_content(),'')
            state['block'].set()
            page.wait_for_function("()=>document.documentElement.dataset.readerPhase==='ready'",timeout=30000)
            self.assertEqual(page.locator('#page-number').get_attribute('max'),'130')
            page.locator('#page-number').fill('130');page.locator('#page-number').dispatch_event('change')
            page.locator('.reader-page[data-page="130"] canvas.ready').wait_for(timeout=15000)

    def test_large_inline_page_parent_is_staged_and_readable(self):
        with range_source(sparse_pdf(declared=135,root_at_end=True,parent_id=3232,inline_resources=True)) as (source,state,_lock):
            state['block_from']=1024*1024
            context=self.browser.new_context(viewport={'width':390,'height':844},service_workers='block');self.addCleanup(context.close)
            page=context.new_page();workers=[]
            page.on('request',lambda r:workers.append(r.url) if 'pdf-worker-wrapper' in r.url else None)
            self.open(page,source)
            page.locator('.reader-page[data-preview-ready="1"] canvas.ready').wait_for(timeout=20000)
            self.assertTrue(any('reader-first-page=1' in url for url in workers))
            self.assertNotEqual(page.locator('html').get_attribute('data-reader-phase'),'ready')
            page.wait_for_function("()=>document.querySelector('#page-number')?.hidden && !document.querySelector('.page-controls').hidden",timeout=15000)
            for number in (2,3,4):
                self.open_controls(page)
                page.locator('#page-next').click()
                page.locator(f'.reader-page[data-page="{number}"] canvas.ready').wait_for(timeout=15000)
            state['block'].set()
            page.wait_for_function("()=>document.documentElement.dataset.readerPhase==='ready'",timeout=30000)
            self.assertEqual(page.locator('#page-number').get_attribute('max'),'130')
            self.assertEqual(page.locator('#page-number').input_value(),'4')

    def test_first_serialized_page_is_not_assumed_to_be_first_tree_page(self):
        payload=sparse_pdf(root_at_end=True,parent_id=3232,inline_resources=True)
        needle=b'/Kids [10 0 R 13 0 R'
        self.assertIn(needle,payload)
        payload=payload.replace(needle,b'/Kids [13 0 R 10 0 R',1)
        with range_source(payload) as (source,state,_lock):
            state['block_from']=1024*1024
            context=self.browser.new_context(viewport={'width':390,'height':844},service_workers='block');self.addCleanup(context.close)
            page=context.new_page();self.open(page,source)
            shell=page.locator('.reader-page[data-preview-ready="1"]')
            shell.locator('canvas.ready').wait_for(timeout=20000)
            page.wait_for_function('''()=>document.querySelector('.reader-pdf-opening .reader-pdf-text')?.textContent.includes('Page 2')''',timeout=15000)
            self.assertNotEqual(page.locator('html').get_attribute('data-reader-phase'),'ready')
            self.assertNotIn('Page 1',shell.locator('.reader-pdf-text').text_content())
            state['block'].set()
            page.wait_for_function("()=>document.documentElement.dataset.readerPhase==='ready'",timeout=30000)
            self.assertEqual(page.locator('#page-number').get_attribute('max'),'130')
            self.assertIn('Page 2',page.locator('.reader-page[data-page="1"] .reader-pdf-text').text_content())

    def test_understated_page_count_is_rebuilt_before_navigation(self):
        with range_source(sparse_pdf(declared=2, root_at_end=True)) as (source,state,_lock):
            state['block'].set()
            context=self.browser.new_context(service_workers="block");self.addCleanup(context.close)
            page=context.new_page();self.open(page,source)
            page.wait_for_function("()=>document.documentElement.dataset.readerPhase==='ready'",timeout=30000)
            self.assertEqual(page.locator('#page-number').get_attribute('max'),'130')
            page.locator('#page-number').fill('130');page.locator('#page-number').dispatch_event('change')
            page.locator('.reader-page[data-page="130"] canvas.ready').wait_for(timeout=15000)
            page.wait_for_function('''()=>document.querySelector('.reader-page[data-page="130"]')?.dataset.textReady==='1' ''')
            self.assertIn('Page 130',page.locator('.reader-page[data-page="130"] .reader-pdf-text').text_content())

    def test_sequential_second_page_before_full_validation(self):
        with range_source(sparse_pdf()) as (source,state,_lock):
            state['block_from'] = 1024*1024
            context=self.browser.new_context(viewport={'width':390,'height':844},service_workers='block');self.addCleanup(context.close)
            page=context.new_page();self.open(page,source)
            page.locator('.reader-page[data-page="1"] canvas.ready').wait_for(timeout=15000)
            page.wait_for_function("()=>document.querySelector('#page-number')?.hidden",timeout=15000)
            self.assertIn('正在检查文档',page.locator('#status').text_content())
            self.assertTrue(page.locator('#page-number').is_hidden())
            self.open_controls(page)
            page.locator('#page-next').click()
            shell=page.locator('.reader-page[data-page="2"]')
            shell.locator('canvas.ready').wait_for(timeout=15000)
            page.wait_for_function('''()=>document.querySelector('.reader-page[data-page="2"]')?.dataset.textReady==='1' ''')
            self.assertIn('Page 2',shell.locator('.reader-pdf-text').text_content())
            self.assertNotEqual(page.locator('html').get_attribute('data-reader-phase'),'ready')
            self.assertTrue(page.locator('#bookmark-ribbon').is_disabled())
            before=shell.evaluate('node=>node.getBoundingClientRect().top')
            state['block'].set()
            page.wait_for_function("()=>document.documentElement.dataset.readerPhase==='ready'",timeout=30000)
            self.assertEqual(page.locator('#page-number').get_attribute('max'),'130')
            self.assertAlmostEqual(before,shell.evaluate('node=>node.getBoundingClientRect().top'),delta=4)
            self.assertEqual(page.locator('#page-number').input_value(),'2')

    def test_continuous_pages_before_validation_and_handoff(self):
        with range_source(sparse_pdf()) as (source,state,_lock):
            state['block_from']=2*1024*1024
            context=self.browser.new_context(viewport={'width':390,'height':844},service_workers='block');self.addCleanup(context.close)
            page=context.new_page();errors=[];page.on('pageerror',lambda error:errors.append(str(error)))
            self.open(page,source)
            page.locator('.reader-page[data-page="1"] canvas.ready').wait_for(timeout=30000)
            page.wait_for_function("()=>document.querySelector('#page-number')?.hidden && !document.querySelector('.page-controls').hidden",timeout=15000)
            for number in range(2,8):
                self.open_controls(page)
                page.locator('#page-next').click()
                shell=page.locator(f'.reader-page[data-page="{number}"]')
                shell.locator('canvas.ready').wait_for(timeout=15000)
                page.wait_for_function('''n=>document.querySelector(`.reader-page[data-page="${n}"]`)?.dataset.textReady==='1' ''',arg=number,timeout=15000)
                self.assertIn(f'Page {number}',shell.locator('.reader-pdf-text').text_content())
                self.assertNotEqual(page.locator('html').get_attribute('data-reader-phase'),'ready')
            self.assertTrue(page.locator('#page-number').is_hidden())
            self.assertEqual(page.locator('#page-total').text_content(),'')
            self.assertTrue(page.locator('#bookmark-ribbon').is_disabled())
            before=page.locator('.reader-page[data-page="7"]').evaluate('node=>node.getBoundingClientRect().top')
            state['block'].set()
            page.wait_for_function("()=>document.documentElement.dataset.readerPhase==='ready'",timeout=30000)
            self.assertEqual(page.locator('#page-number').get_attribute('max'),'130')
            self.assertEqual(page.locator('#page-number').input_value(),'7')
            self.assertAlmostEqual(before,page.locator('.reader-page[data-page="7"]').evaluate('node=>node.getBoundingClientRect().top'),delta=4)
            self.assertEqual(errors,[])

    def test_delayed_frontier_click_survives_validation(self):
        if os.environ.get('READER_BUILT_SITE'): self.skipTest('source module is bundled in a built artifact')
        with range_source(sparse_pdf()) as (source,state,_lock):
            state['block_from']=1024*1024
            context=self.browser.new_context(viewport={'width':390,'height':844},service_workers='block');self.addCleanup(context.close)
            page=context.new_page()
            def hold_frontier(route):
                script=route.fetch().text()
                needle='pdf._transport.messageHandler.sendWithPromise("ReaderGetPagePrefix", {limit}), lifetime.signal'
                self.assertIn(needle,script)
                script=script.replace(needle,'new Promise(()=>{}), lifetime.signal')
                route.fulfill(content_type='text/javascript',body=script)
            page.route('**/static/reader/pdf/reader-pdf-page-window.mjs*',hold_frontier)
            self.open(page,source)
            page.locator('.reader-page[data-page="1"] canvas.ready').wait_for(timeout=15000)
            page.wait_for_function("()=>document.querySelector('#page-number')?.hidden && !document.querySelector('.page-controls').hidden",timeout=15000)
            self.open_controls(page)
            page.locator('#page-next').click()
            page.locator('.reader-page[data-page="2"] canvas.ready').wait_for(timeout=15000)
            self.open_controls(page)
            page.locator('#page-next').click()
            self.assertIn('正在加载下一页',page.locator('#status').text_content())
            self.assertEqual(page.locator('.reader-page[data-page="3"]').count(),0)
            state['block'].set()
            page.wait_for_function("()=>document.documentElement.dataset.readerPhase==='ready'",timeout=30000)
            page.locator('.reader-page[data-page="3"] canvas.ready').wait_for(timeout=15000)
            self.assertEqual(page.locator('#page-number').input_value(),'3')

    def test_understated_count_does_not_cap_continuous_prefix(self):
        with range_source(sparse_pdf(declared=2,root_at_end=True)) as (source,state,_lock):
            state['block_from']=1024*1024
            context=self.browser.new_context(viewport={'width':390,'height':844},service_workers='block');self.addCleanup(context.close)
            page=context.new_page();self.open(page,source)
            page.locator('.reader-page[data-page="1"] canvas.ready').wait_for(timeout=15000)
            page.wait_for_function("()=>document.querySelector('#page-number')?.hidden && !document.querySelector('.page-controls').hidden",timeout=15000)
            for number in range(2,6):
                self.open_controls(page)
                page.locator('#page-next').click()
                shell=page.locator(f'.reader-page[data-page="{number}"]')
                shell.locator('canvas.ready').wait_for(timeout=15000)
                page.wait_for_function('''n=>document.querySelector(`.reader-page[data-page="${n}"]`)?.dataset.textReady==='1' ''',arg=number,timeout=15000)
                self.assertIn(f'Page {number}',shell.locator('.reader-pdf-text').text_content())
            self.assertNotEqual(page.locator('html').get_attribute('data-reader-phase'),'ready')
            state['block'].set()
            page.wait_for_function("()=>document.documentElement.dataset.readerPhase==='ready'",timeout=30000)
            self.assertEqual(page.locator('#page-number').get_attribute('max'),'130')
            self.assertEqual(page.locator('#page-number').input_value(),'5')

    def test_closing_after_many_prefix_pages_keeps_history_unwritten(self):
        if os.environ.get('READER_BUILT_SITE'): self.skipTest('source store URL is content-addressed in a built artifact')
        with range_source(sparse_pdf()) as (source,state,_lock):
            state['block_from']=1024*1024
            context=self.browser.new_context(viewport={'width':390,'height':844},service_workers='block');self.addCleanup(context.close)
            page=context.new_page();self.open(page,source)
            page.locator('.reader-page[data-page="1"] canvas.ready').wait_for(timeout=15000)
            page.wait_for_function("()=>document.querySelector('#page-number')?.hidden && !document.querySelector('.page-controls').hidden",timeout=15000)
            for number in range(2,6):
                self.open_controls(page)
                page.locator('#page-next').click()
                page.locator(f'.reader-page[data-page="{number}"] canvas.ready').wait_for(timeout=15000)
            page.evaluate('''()=>window.dispatchEvent(new PageTransitionEvent('pagehide',{persisted:true}))''')
            self.assertIsNone(page.evaluate('async source=>await VoiceOfMLReaderStore.get(source)',SOURCE))

    def test_prevalidation_navigation_does_not_replace_prior_page_one_history(self):
        if os.environ.get('READER_BUILT_SITE'): self.skipTest('source store URL is content-addressed in a built artifact')
        with range_source(sparse_pdf()) as (source,state,_lock):
            state['block_from']=1024*1024
            context=self.browser.new_context(viewport={'width':390,'height':844},service_workers='block');self.addCleanup(context.close)
            page=context.new_page();page.goto(source+'/search/static/manifest.json')
            page.add_script_tag(url=source+'/search/static/reader/core/reader-store.js')
            page.evaluate('''async source=>{await VoiceOfMLReaderStore.clearHistory();
              await VoiceOfMLReaderStore.put({url:source,page:1,pageCount:130,zoom:100});}''',SOURCE)
            self.open(page,source);page.locator('.reader-page[data-page="1"] canvas.ready').wait_for(timeout=15000)
            page.wait_for_function("()=>document.querySelector('#page-number')?.hidden && !document.querySelector('.page-controls').hidden",timeout=15000)
            for number in range(2,6):
                self.open_controls(page)
                page.locator('#page-next').click();page.locator(f'.reader-page[data-page="{number}"] canvas.ready').wait_for(timeout=15000)
            page.evaluate('''()=>window.dispatchEvent(new PageTransitionEvent('pagehide',{persisted:true}))''')
            entry=page.evaluate('async source=>await VoiceOfMLReaderStore.get(source)',SOURCE)
            self.assertEqual(entry['page'],1);self.assertEqual(entry['pageCount'],130)

    def test_scroll_continues_past_second_page_during_validation(self):
        with range_source(sparse_pdf()) as (source,state,_lock):
            state['block_from']=1024*1024
            context=self.browser.new_context(viewport={'width':390,'height':250},service_workers='block');self.addCleanup(context.close)
            page=context.new_page();self.open(page,source)
            page.locator('.reader-page[data-page="1"] canvas.ready').wait_for(timeout=15000)
            for number in range(2,6):
                shell=page.locator(f'.reader-page[data-page="{number}"]')
                shell.wait_for(timeout=15000);shell.scroll_into_view_if_needed()
                shell.locator('canvas.ready').wait_for(timeout=15000)
            self.assertNotEqual(page.locator('html').get_attribute('data-reader-phase'),'ready')
            state['block'].set()
            page.wait_for_function("()=>document.documentElement.dataset.readerPhase==='ready'",timeout=30000)
            self.assertEqual(page.locator('#page-number').input_value(),'5')

    def test_actual_scroll_after_button_updates_anchor(self):
        with range_source(sparse_pdf()) as (source,state,_lock):
            state['block_from']=1024*1024
            context=self.browser.new_context(viewport={'width':390,'height':250},service_workers='block');self.addCleanup(context.close)
            page=context.new_page();self.open(page,source)
            page.locator('.reader-page[data-page="1"] canvas.ready').wait_for(timeout=15000)
            page.wait_for_function("()=>document.querySelector('#page-number')?.hidden && !document.querySelector('.page-controls').hidden",timeout=15000)
            for number in range(2,5):
                self.open_controls(page)
                page.locator('#page-next').click()
                page.locator(f'.reader-page[data-page="{number}"] canvas.ready').wait_for(timeout=15000)
            viewport=page.locator('#viewport')
            viewport.dispatch_event('wheel',{'deltaY':-100})
            page.locator('.reader-page[data-page="3"]').scroll_into_view_if_needed()
            page.wait_for_timeout(100)
            state['block'].set()
            page.wait_for_function("()=>document.documentElement.dataset.readerPhase==='ready'",timeout=30000)
            self.assertEqual(page.locator('#page-number').input_value(),'3')

    def test_user_scroll_cancels_queued_next_page_demand(self):
        if os.environ.get('READER_BUILT_SITE'): self.skipTest('source module is bundled in a built artifact')
        with range_source(sparse_pdf()) as (source,state,_lock):
            state['block_from']=1024*1024
            context=self.browser.new_context(viewport={'width':390,'height':250},service_workers='block');self.addCleanup(context.close)
            page=context.new_page()
            def hold_frontier(route):
                script=route.fetch().text()
                needle='pdf._transport.messageHandler.sendWithPromise("ReaderGetPagePrefix", {limit}), lifetime.signal'
                self.assertIn(needle,script)
                route.fulfill(content_type='text/javascript',body=script.replace(needle,'new Promise(()=>{}), lifetime.signal'))
            page.route('**/static/reader/pdf/reader-pdf-page-window.mjs*',hold_frontier)
            self.open(page,source)
            page.locator('.reader-page[data-page="1"] canvas.ready').wait_for(timeout=15000)
            page.wait_for_function("()=>document.querySelector('#page-number')?.hidden && !document.querySelector('.page-controls').hidden",timeout=15000)
            self.open_controls(page)
            page.locator('#page-next').click();page.locator('.reader-page[data-page="2"] canvas.ready').wait_for(timeout=15000)
            self.open_controls(page)
            page.locator('#page-next').click();self.assertIn('正在加载下一页',page.locator('#status').text_content())
            page.locator('#viewport').dispatch_event('wheel',{'deltaY':-100})
            page.locator('.reader-page[data-page="1"]').scroll_into_view_if_needed()
            page.wait_for_timeout(100)
            state['block'].set();page.wait_for_function("()=>document.documentElement.dataset.readerPhase==='ready'",timeout=30000)
            self.assertEqual(page.locator('#page-number').input_value(),'1')

    def test_user_key_scroll_after_button_updates_anchor(self):
        with range_source(sparse_pdf()) as (source,state,_lock):
            state['block_from']=1024*1024
            context=self.browser.new_context(viewport={'width':390,'height':250},service_workers='block');self.addCleanup(context.close)
            page=context.new_page();self.open(page,source)
            page.locator('.reader-page[data-page="1"] canvas.ready').wait_for(timeout=15000)
            page.wait_for_function("()=>document.querySelector('#page-number')?.hidden && !document.querySelector('.page-controls').hidden",timeout=15000)
            for number in range(2,5):
                self.open_controls(page)
                page.locator('#page-next').click();page.locator(f'.reader-page[data-page="{number}"] canvas.ready').wait_for(timeout=15000)
            page.locator('#viewport').evaluate('node=>node.tabIndex=0')
            page.locator('#viewport').focus();page.keyboard.press('PageUp')
            page.wait_for_timeout(500)
            state['block'].set();page.wait_for_function("()=>document.documentElement.dataset.readerPhase==='ready'",timeout=30000)
            self.assertLess(int(page.locator('#page-number').input_value()),4)

    def test_visible_page_preempts_stalled_opening_render(self):
        if os.environ.get('READER_BUILT_SITE'): self.skipTest('source module is bundled in a built artifact')
        with range_source(sparse_pdf()) as (source,state,_lock):
            state['block_from']=1024*1024
            context=self.browser.new_context(viewport={'width':390,'height':250},service_workers='block');self.addCleanup(context.close)
            page=context.new_page()
            def stall(route):
                script=route.fetch().text()
                needle='const pdf = readerContext.pdfDocument;\n        if (!pdf) throw readerContext.readerAbortError();'
                self.assertIn(needle,script)
                script=script.replace(needle,'''if (shell.dataset.page === "2") {
                  await readerContext.awaitReader(new Promise(()=>{}), renderController.signal);
                }
        '''+needle,1)
                route.fulfill(content_type='text/javascript',body=script)
            page.route('**/static/reader/pdf/reader-pdf-renderer.mjs*',stall)
            self.open(page,source)
            page.locator('.reader-page[data-page="1"] canvas.ready').wait_for(timeout=15000)
            page.wait_for_function("()=>document.querySelector('#page-number')?.hidden && !document.querySelector('.page-controls').hidden",timeout=15000)
            self.open_controls(page)
            page.locator('#page-next').click()
            page.wait_for_function('''()=>document.querySelector('.reader-page[data-page="2"]')?.dataset.renderState==='rendering' ''',timeout=15000)
            page.locator('.reader-page[data-page="3"]').wait_for(timeout=15000)
            self.open_controls(page)
            page.locator('#page-next').click()
            page.locator('.reader-page[data-page="3"] canvas.ready').wait_for(timeout=5000)
            self.assertNotEqual(page.locator('html').get_attribute('data-reader-phase'),'ready')
            state['block'].set()
            page.wait_for_function("()=>document.documentElement.dataset.readerPhase==='ready'",timeout=30000)
            self.assertEqual(page.locator('#page-number').input_value(),'3')

    def test_duplicate_later_page_tree_ref_never_becomes_a_wrong_page(self):
        payload=sparse_pdf(root_at_end=True)
        needle=b'19 0 R 22 0 R'
        self.assertIn(needle,payload)
        payload=payload.replace(needle,b'19 0 R 19 0 R',1)
        with range_source(payload) as (source,state,_lock):
            state['block_from']=1024*1024
            context=self.browser.new_context(viewport={'width':390,'height':844},service_workers='block');self.addCleanup(context.close)
            page=context.new_page();self.open(page,source)
            page.wait_for_function("()=>!!document.querySelector('.reader-page[data-page=\"1\"] canvas.ready') || document.documentElement.dataset.readerPhase==='failed'",timeout=30000)
            if page.locator('html').get_attribute('data-reader-phase')=='failed':
                self.assertEqual(page.locator('.reader-page[data-page="5"] canvas.ready').count(),0)
                self.assertNotEqual(page.locator('#page-number').get_attribute('max'),'130')
                return
            page.wait_for_function("()=>document.querySelector('#page-number')?.hidden && !document.querySelector('.page-controls').hidden",timeout=15000)
            for number in (2,3,4):
                if page.locator('html').get_attribute('data-reader-phase')=='failed':break
                self.open_controls(page)
                page.locator('#page-next').click()
                page.wait_for_function('''n=>!!document.querySelector(`.reader-page[data-page="${n}"] canvas.ready`) ||
                    document.documentElement.dataset.readerPhase==='failed' ''',arg=number,timeout=15000)
            self.open_controls(page)
            if page.locator('html').get_attribute('data-reader-phase')!='failed':page.locator('#page-next').click()
            page.wait_for_function("()=>document.querySelector('#status')?.textContent.includes('下一页暂不可用') || document.documentElement.dataset.readerPhase==='failed'",timeout=15000)
            self.assertEqual(page.locator('.reader-page[data-page="5"] canvas.ready').count(),0)
            state['block'].set()
            page.wait_for_function("()=>document.documentElement.dataset.readerPhase==='failed'",timeout=30000)
            self.assertNotEqual(page.locator('#page-number').get_attribute('max'),'130')

    def test_changed_source_after_reading_several_prefix_pages_fails_closed(self):
        with range_source(sparse_pdf()) as (source,state,lock):
            state['block_from']=2*1024*1024
            context=self.browser.new_context(viewport={'width':390,'height':844},service_workers='block');self.addCleanup(context.close)
            page=context.new_page();self.open(page,source)
            page.locator('.reader-page[data-page="1"] canvas.ready').wait_for(timeout=15000)
            page.wait_for_function("()=>document.querySelector('#page-number')?.hidden && !document.querySelector('.page-controls').hidden",timeout=15000)
            for number in range(2,6):
                self.open_controls(page)
                page.locator('#page-next').click();page.locator(f'.reader-page[data-page="{number}"] canvas.ready').wait_for(timeout=15000)
            with lock:state['changed']=True
            state['block'].set();page.wait_for_function("()=>document.documentElement.dataset.readerPhase==='failed'",timeout=30000)
            self.assertEqual(page.locator('.reader-page').count(),0)
            self.assertNotEqual(page.locator('#page-number').get_attribute('max'),'130')

    def test_stalled_frontier_does_not_block_whole_tree_validation(self):
        if os.environ.get('READER_BUILT_SITE'): self.skipTest('source worker adapter is bundled in a built artifact')
        with range_source(sparse_pdf()) as (source,state,_lock):
            state['block_from']=1024*1024
            context=self.browser.new_context(viewport={'width':390,'height':844},service_workers='block');self.addCleanup(context.close)
            page=context.new_page()
            def stall(route):
                script=route.fetch().text()
                # Intercept the adapter source template, not the generated worker.
                needle='const refs = await readerWalkPagePrefix(limit);'
                self.assertIn(needle,script)
                script=script.replace(needle,'const refs = limit > 2 ? await new Promise(()=>{}) : await readerWalkPagePrefix(limit);')
                route.fulfill(content_type='text/javascript',body=script)
            page.route('**/static/reader/pdf/pdf-first-page-worker-adapter.mjs*',stall)
            self.open(page,source)
            page.locator('.reader-page[data-page="1"] canvas.ready').wait_for(timeout=15000)
            page.wait_for_function("()=>document.querySelector('#page-number')?.hidden && !document.querySelector('.page-controls').hidden",timeout=15000)
            self.open_controls(page)
            page.locator('#page-next').click();page.locator('.reader-page[data-page="2"] canvas.ready').wait_for(timeout=15000)
            self.open_controls(page)
            page.locator('#page-next').click()
            self.assertIn('正在加载下一页',page.locator('#status').text_content())
            state['block'].set()
            page.wait_for_function("()=>document.documentElement.dataset.readerPhase==='ready'",timeout=30000)
            page.locator('.reader-page[data-page="3"] canvas.ready').wait_for(timeout=15000)
            self.assertEqual(page.locator('#page-number').input_value(),'3')

    def test_prefix_waiting_in_shared_chunk_promotes_real_foreground_demand(self):
        if os.environ.get('READER_BUILT_SITE'): self.skipTest('source test hooks are bundled in a built artifact')
        with range_source(sparse_pdf(stride=200000)) as (source,state,lock):
            state['block_from']=2*1024*1024
            context=self.browser.new_context(viewport={'width':390,'height':844},service_workers='block');self.addCleanup(context.close)
            page=context.new_page()
            def trace_ranges(route):
                script=route.fetch().text()
                # Observe the actual foreground promotion, after the bounds check.
                needle='ratePriority?.(begin,end);'
                self.assertEqual(script.count(needle),1,'foreground priority handoff must exist exactly once')
                script=script.replace(needle,'''(window.__promoted ||= []).push([begin,end]);\n      '''+needle,1)
                route.fulfill(content_type='text/javascript',body=script)
            page.route('**/static/reader/pdf/reader-pdf-network.mjs*',trace_ranges)
            self.open(page,source)
            page.locator('.reader-page[data-page="1"] canvas.ready').wait_for(timeout=15000)
            page.wait_for_function("()=>document.querySelector('#page-number')?.hidden && !document.querySelector('.page-controls').hidden",timeout=15000)
            for number in range(2,5):
                self.open_controls(page)
                page.locator('#page-next').click()
                page.locator(f'.reader-page[data-page="{number}"] canvas.ready').wait_for(timeout=15000)
            page.wait_for_function('()=>window.__promoted?.length>0',timeout=10000)
            self.assertNotEqual(page.locator('html').get_attribute('data-reader-phase'),'ready')
            with lock:self.assertLessEqual(state['peak'],26)
            state['block'].set()
            page.wait_for_function("()=>document.documentElement.dataset.readerPhase==='ready'",timeout=30000)

    def test_read_several_pages_during_slow_whole_tree_validation(self):
        with range_source(sparse_pdf(stride=200000)) as (source,state,_lock):
            state['block'].set()
            state['delay']=0.2
            state['delay_from']=262144
            context=self.browser.new_context(viewport={'width':390,'height':844},service_workers='block');self.addCleanup(context.close)
            page=context.new_page();start=time.monotonic();self.open(page,source)
            page.locator('.reader-page[data-page="1"] canvas.ready').wait_for(timeout=15000)
            page.wait_for_function("()=>document.querySelector('#page-number')?.hidden && !document.querySelector('.page-controls').hidden",timeout=15000)
            for number in range(2,7):
                self.open_controls(page)
                page.locator('#page-next').click()
                page.locator(f'.reader-page[data-page="{number}"] canvas.ready').wait_for(timeout=10000)
                self.assertNotEqual(page.locator('html').get_attribute('data-reader-phase'),'ready',f'page {number} arrived only after validation')
            self.assertLess(time.monotonic()-start,10)
            page.wait_for_function("()=>document.documentElement.dataset.readerPhase==='ready'",timeout=30000)

    def test_scroll_to_second_page_before_full_validation(self):
        with range_source(sparse_pdf()) as (source,state,_lock):
            state['block_from']=1024*1024
            context=self.browser.new_context(viewport={'width':390,'height':250},service_workers='block');self.addCleanup(context.close)
            page=context.new_page();self.open(page,source)
            page.locator('.reader-page[data-page="1"] canvas.ready').wait_for(timeout=15000)
            shell=page.locator('.reader-page[data-page="2"]')
            shell.wait_for(timeout=15000)
            shell.scroll_into_view_if_needed()
            shell.locator('canvas.ready').wait_for(timeout=15000)
            self.assertNotEqual(page.locator('html').get_attribute('data-reader-phase'),'ready')
            state['block'].set()
            page.wait_for_function("()=>document.documentElement.dataset.readerPhase==='ready'",timeout=30000)
            self.assertEqual(page.locator('#page-number').get_attribute('max'),'130')
            self.assertEqual(page.locator('#page-number').input_value(),'2')

    def test_pending_second_page_survives_validation_handoff(self):
        if os.environ.get('READER_BUILT_SITE'): self.skipTest('source module is bundled in a built artifact')
        with range_source(sparse_pdf()) as (source,state,_lock):
            state['block_from']=1024*1024
            context=self.browser.new_context(viewport={'width':390,'height':844},service_workers='block');self.addCleanup(context.close)
            page=context.new_page()
            def delay(route):
                script=route.fetch().text()
                needle='function renderPdfShell(shell, force = false, priority = false) {'
                self.assertIn(needle,script)
                script=script.replace(needle,needle+'''\n    if (shell.dataset.page === "2" && !shell.dataset.testDelayed) {
                  shell.dataset.testDelayed="1"; return new Promise(resolve=>setTimeout(resolve,2500)).then(()=>renderPdfShell(shell,force,priority));
                }''')
                route.fulfill(content_type='text/javascript',body=script)
            page.route('**/static/reader/pdf/reader-pdf-renderer.mjs*',delay)
            self.open(page,source)
            page.wait_for_function("()=>document.querySelector('#page-number')?.hidden",timeout=15000)
            self.open_controls(page)
            page.locator('#page-next').click()
            page.locator('#viewport').evaluate('node=>node.scrollTop=0')
            page.wait_for_timeout(100)
            state['block'].set()
            page.wait_for_function("()=>document.documentElement.dataset.readerPhase==='ready'",timeout=30000)
            page.locator('.reader-page[data-page="2"] canvas.ready').wait_for(timeout=15000)
            self.assertEqual(page.locator('#page-number').input_value(),'2')

    def test_closing_during_prefix_does_not_write_unverified_progress(self):
        if os.environ.get('READER_BUILT_SITE'): self.skipTest('source store URL is content-addressed in a built artifact')
        with range_source(sparse_pdf()) as (source,state,_lock):
            state['block_from']=1024*1024
            context=self.browser.new_context(viewport={'width':390,'height':844},service_workers='block');self.addCleanup(context.close)
            page=context.new_page();self.open(page,source)
            page.wait_for_function("()=>document.querySelector('#page-number')?.hidden",timeout=15000)
            self.open_controls(page)
            page.locator('#page-next').click()
            page.locator('.reader-page[data-page="2"] canvas.ready').wait_for(timeout=15000)
            page.evaluate('''()=>window.dispatchEvent(new PageTransitionEvent('pagehide',{persisted:true}))''')
            entry=page.evaluate('async source=>await VoiceOfMLReaderStore.get(source)',SOURCE)
            self.assertIsNone(entry)

    def test_full_text_search_waits_for_verified_count(self):
        with range_source(sparse_pdf()) as (source,state,_lock):
            context=self.browser.new_context(service_workers='block');self.addCleanup(context.close)
            page=context.new_page();self.open(page,source)
            page.locator('.reader-page[data-preview-ready="1"] canvas.ready').wait_for(timeout=15000)
            page.locator('#history').click();page.locator('#full-search-toggle').click()
            page.locator('#full-search-input').fill('Page 130')
            page.wait_for_function("()=>document.querySelector('#full-search-status')?.textContent.includes('正在检查文档')",timeout=5000)
            self.assertNotIn('0 个结果',page.locator('#full-search-status').text_content())
            state['block'].set()
            page.wait_for_function("()=>document.documentElement.dataset.readerPhase==='ready'",timeout=30000)
            page.wait_for_function("()=>document.querySelector('#full-search-status')?.textContent.includes('个结果')",timeout=30000)
            self.assertIn('1 个结果',page.locator('#full-search-status').text_content())

    def test_progress_panel_cannot_add_bookmark_during_validation(self):
        with range_source(sparse_pdf()) as (source,state,_lock):
            context=self.browser.new_context(service_workers='block');self.addCleanup(context.close)
            page=context.new_page();self.open(page,source)
            page.locator('.reader-page[data-preview-ready="1"] canvas.ready').wait_for(timeout=15000)
            page.locator('#history').click()
            page.locator('.reader-progress-bookmark').click()
            self.assertTrue(page.locator('#bookmark-popover').is_hidden())
            state['block'].set()
            page.wait_for_function("()=>document.documentElement.dataset.readerPhase==='ready'",timeout=30000)
            page.locator('.reader-progress-bookmark').click()
            self.assertTrue(page.locator('#bookmark-popover').is_visible())

    @unittest.skipUnless(shutil.which('qpdf'), 'qpdf is required to build an incremental linearized fixture')
    def test_incremental_linearized_preview_uses_current_first_page(self):
        payload=reordered_linearized_pdf()
        with range_source(payload) as (source,state,_lock):
            state['block'].set()
            context=self.browser.new_context(service_workers="block");self.addCleanup(context.close)
            page=context.new_page()
            page.add_init_script('''(()=>{window.__previewText=null;const run=()=>{
              const s=document.querySelector('.reader-pdf-opening .reader-pdf-text');
              if(s&&s.textContent.includes('Page')){window.__previewText=s.textContent;return;} requestAnimationFrame(run)};
              requestAnimationFrame(run)})()''')
            self.open(page,source)
            try:
                page.wait_for_function('()=>window.__previewText!==null',timeout=15000)
            except Exception as error:
                self.fail(str({'error':str(error),'status':page.locator('#status').text_content(),
                    'phase':page.locator('html').get_attribute('data-reader-phase'),
                    'readerError':page.locator('.reader-error').all_text_contents(), 'requests':state['requests'][:20]}))
            self.assertIn('Page 2',page.evaluate('()=>window.__previewText'))
            self.assertNotIn('Page 1',page.evaluate('()=>window.__previewText'))
            page.wait_for_function("()=>document.documentElement.dataset.readerPhase==='ready'",timeout=90000)
            self.assertEqual(page.locator('#page-number').get_attribute('max'),'130')
            self.assertIn('Page 2',page.locator('.reader-page[data-page="1"] .reader-pdf-text').text_content())
            page.locator('#page-number').fill('2');page.locator('#page-number').dispatch_event('change')
            page.locator('.reader-page[data-page="2"] canvas.ready').wait_for(timeout=15000)
            page.wait_for_function('''()=>document.querySelector('.reader-page[data-page="2"]')?.dataset.textReady==='1' ''')
            self.assertIn('Page 1',page.locator('.reader-page[data-page="2"] .reader-pdf-text').text_content())

    def test_changed_source_after_preview_fails_closed(self):
        with range_source(sparse_pdf()) as (source, state, lock):
            context=self.browser.new_context(service_workers="block");self.addCleanup(context.close)
            page=context.new_page();self.open(page,source)
            page.locator('.reader-page[data-preview-ready="1"] canvas.ready').wait_for(timeout=15000)
            with lock: state["changed"] = True
            state["block"].set()
            page.locator("#reader-engine-retry").wait_for(timeout=20000)
            self.assertEqual(page.locator("#status").text_content(), "无法打开")
            self.assertEqual(page.locator('.reader-page[data-preview-ready="1"]').count(), 0)
            self.assertEqual(page.locator("#content").get_attribute("data-error-code"), "READER_PDF_TRANSPORT")

    def test_failure_in_parallel_validation_never_publishes_page_count(self):
        with range_source(sparse_pdf(nested=True)) as (source,state,lock):
            context=self.browser.new_context(service_workers="block");self.addCleanup(context.close)
            page=context.new_page();self.open(page,source)
            page.locator('.reader-page[data-preview-ready="1"] canvas.ready').wait_for(timeout=15000)
            with lock: state['fail_from']=7*1024*1024
            state['block'].set()
            page.locator('#reader-engine-retry').wait_for(timeout=20000)
            self.assertEqual(page.locator('#status').text_content(),'无法打开')
            self.assertEqual(page.locator('#content').get_attribute('data-error-code'),'READER_PDF_TRANSPORT')
            self.assertEqual(page.locator('.reader-page').count(),0)

    def test_close_aborts_queued_validation_reads(self):
        # Server accept time is not fetch dispatch time: a request handed to the
        # network before close may arrive at this fixture after context.close().
        # Observe native dispatch and abort signals in the page instead.
        with range_source(sparse_pdf()) as (source, state, _lock):
            context = self.browser.new_context(service_workers="block")
            self.addCleanup(context.close)
            page = context.new_page()
            page.add_init_script('''(() => {
              const native = window.fetch;
              const trace = window.__closeRangeTrace = [];
              window.fetch = (input, init) => {
                const url = typeof input === 'string' ? input : input.url;
                if (!url.includes('/api/reader-content?')) return native(input, init);
                const signal = init?.signal || input.signal;
                const item = {range:new Headers(init?.headers || input.headers).get('Range'),
                  abortedAtDispatch:!!signal?.aborted, aborted:!!signal?.aborted, settled:false};
                trace.push(item);
                signal?.addEventListener('abort', () => { item.aborted = true; }, {once:true});
                return native(input, init).then(response => {
                  item.settled = true;
                  return response;
                }, error => { item.settled = true; throw error; });
              };
            })()''')
            self.open(page, source)
            page.locator('.reader-page[data-preview-ready="1"] canvas.ready').wait_for(timeout=15000)
            page.wait_for_function('''() => window.__closeRangeTrace.some(item =>
              !item.settled && item.range && !item.range.startsWith('bytes=0-'))''')
            self.assertTrue(state['blocked'].wait(timeout=10), 'fixture must receive a blocked validation read')
            before = page.evaluate('''() => {
              const before = window.__closeRangeTrace.map(item => ({...item}));
              window.dispatchEvent(new Event('voice-reader-dispose'));
              return before;
            }''')
            self.assertTrue(any(not item['settled'] for item in before), before)
            page.wait_for_function('''() => window.__closeRangeTrace.every(item => item.settled || item.aborted)''')
            after = page.evaluate('''() => window.__closeRangeTrace.map(item => ({...item}))''')
            self.assertEqual(len(after), len(before), 'close must not dispatch new range requests')
            self.assertFalse(any(item['abortedAtDispatch'] for item in after), after)
            self.assertTrue(all(old['settled'] or new['aborted'] for old, new in zip(before, after)), after)
            state['block'].set()
            page.wait_for_timeout(300)
            self.assertEqual(len(page.evaluate('window.__closeRangeTrace')), len(before))
            context.close()

    def test_explicit_close_stops_new_validation_fetches(self):
        # Record fetch dispatch in the browser, rather than server accept times:
        # already-dispatched requests can reach the HTTP fixture after close.
        with range_source(sparse_pdf()) as (source, state, _lock):
            context = self.browser.new_context(service_workers="block")
            self.addCleanup(context.close)
            page = context.new_page()
            page.add_init_script('''(() => {
              const original = window.fetch;
              const trace = window.__validationFetchTrace = [];
              let closed = false;
              window.addEventListener('voice-reader-dispose', () => {
                closed = true;
                trace.push({kind:'close'});
              }, {capture:true});
              window.fetch = (input, init) => {
                const url = typeof input === 'string' ? input : input.url;
                if (url.includes('/api/reader-content?'))
                  trace.push({kind:'fetch', closed, range:new Headers(init?.headers || input.headers).get('Range')});
                return original(input, init);
              };
            })()''')
            self.open(page, source)
            page.locator('.reader-page[data-preview-ready="1"] canvas.ready').wait_for(timeout=15000)
            page.wait_for_function('''() => window.__validationFetchTrace.filter(item =>
              item.kind === 'fetch' && item.range && !item.range.startsWith('bytes=0-')).length >= 2''')
            self.assertTrue(state['blocked'].wait(timeout=10), 'fixture must receive a blocked validation read')
            page.evaluate("() => window.dispatchEvent(new Event('voice-reader-dispose'))")
            trace = page.evaluate("() => window.__validationFetchTrace.slice()")
            self.assertEqual(trace[-1], {'kind': 'close'})
            page.wait_for_timeout(500)
            after = page.evaluate("() => window.__validationFetchTrace.slice()")
            self.assertEqual(after, trace, f'validation fetch dispatched after disposal: {after}')
            # Unblock already-dispatched responses and let PDF.js/Worker
            # continuations run; none may schedule fresh reads after disposal.
            state['block'].set()
            page.wait_for_timeout(500)
            self.assertEqual(page.evaluate("() => window.__validationFetchTrace.slice()"), trace)

    def test_dispose_after_range_admission_never_calls_native_fetch(self):
        if os.environ.get('READER_BUILT_SITE'): self.skipTest('source module is content-addressed in a built artifact')
        # Exercise the exact microtask gap between successful admission and
        # the native fetch; no HTTP server timing is involved in this check.
        with range_source(sparse_pdf(count=1)) as (source, _state, _lock):
            context = self.browser.new_context(service_workers='block')
            self.addCleanup(context.close)
            page = context.new_page()
            page.goto(source + '/search/static/manifest.json')
            result = page.evaluate('''async () => {
              const {createPdfFetchPolicy} = await import('/search/static/reader/pdf/reader-pdf-network.mjs');
              const native = globalThis.fetch, results = [];
              try {
                for (const kind of ['reader', 'caller', 'full']) {
                  let calls = 0;
                  globalThis.fetch = async () => { calls++; return new Response('unexpected'); };
                  const policy = createPdfFetchPolicy(), owner = new AbortController();
                  policy.add(['/fixture.pdf']);
                  const options = {signal:owner.signal};
                  if (kind !== 'full') options.headers = {Range:'bytes=0-3'};
                  const pending = fetch('/fixture.pdf', options);
                  if (kind === 'caller') owner.abort(); else policy.dispose();
                  let name = '';
                  try { await pending; } catch (error) { name = error.name; }
                  results.push({kind,calls,name});
                  policy.dispose();
                }
                return results;
              } finally { globalThis.fetch = native; }
            }''')
            self.assertEqual(result, [{'kind':kind, 'calls':0, 'name':'AbortError'}
                                      for kind in ('reader','caller','full')])

    def test_history_page_restores_after_full_validation(self):
        if os.environ.get('READER_BUILT_SITE'): self.skipTest('source store URL is content-addressed in a built artifact')
        with range_source(sparse_pdf()) as (source, state, _lock):
            state["block"].set()
            context=self.browser.new_context(service_workers="block");self.addCleanup(context.close)
            page=context.new_page();page.goto(source+"/search/static/manifest.json")
            page.add_script_tag(url=source+"/search/static/reader/core/reader-store.js")
            page.evaluate('''async source => {await VoiceOfMLReaderStore.clearHistory();
              await VoiceOfMLReaderStore.put({url:source,page:50,zoom:100});}''',SOURCE)
            self.open(page,source)
            page.locator('.reader-page[data-page="50"] canvas.ready').wait_for(timeout=30000)
            page.wait_for_function("()=>document.documentElement.dataset.readerPhase==='ready'")
            self.assertEqual(page.locator('#page-number').input_value(),'50')
            self.assertEqual(page.locator('.reader-pdf-opening').count(),0)

    def test_changed_source_keeps_existing_deep_history(self):
        if os.environ.get('READER_BUILT_SITE'): self.skipTest('source store URL is content-addressed in a built artifact')
        with range_source(sparse_pdf(root_at_end=True)) as (source,state,lock):
            context=self.browser.new_context(service_workers='block');self.addCleanup(context.close)
            page=context.new_page();page.goto(source+'/search/static/manifest.json')
            page.add_script_tag(url=source+'/search/static/reader/core/reader-store.js')
            page.evaluate('''async source=>{await VoiceOfMLReaderStore.clearHistory();
              await VoiceOfMLReaderStore.put({url:source,page:50,pageCount:130,zoom:100});}''',SOURCE)
            self.open(page,source)
            page.wait_for_function("()=>document.querySelector('#status')?.textContent.includes('检查')",timeout=15000)
            with lock: state['changed']=True
            state['block'].set()
            page.locator('#reader-engine-retry').wait_for(timeout=30000)
            entry=page.evaluate('async source=>await VoiceOfMLReaderStore.get(source)',SOURCE)
            self.assertEqual(entry['page'],50)
            self.assertEqual(entry['pageCount'],130)

    def test_reopening_saved_page_one_keeps_early_navigation(self):
        if os.environ.get('READER_BUILT_SITE'): self.skipTest('source store URL is content-addressed in a built artifact')
        with range_source(sparse_pdf()) as (source,state,_lock):
            state['block_from']=1024*1024
            context=self.browser.new_context(viewport={'width':390,'height':844},service_workers='block');self.addCleanup(context.close)
            page=context.new_page();page.goto(source+'/search/static/manifest.json')
            page.add_script_tag(url=source+'/search/static/reader/core/reader-store.js')
            page.evaluate('''async source=>{await VoiceOfMLReaderStore.clearHistory();
              await VoiceOfMLReaderStore.put({url:source,page:1,pageOffset:0,pageCount:130,zoom:100});}''',SOURCE)
            self.open(page,source)
            page.locator('.reader-page[data-page="1"] canvas.ready').wait_for(timeout=15000)
            self.open_controls(page)
            page.locator('#page-next').wait_for(state='visible',timeout=15000)
            self.open_controls(page)
            page.locator('#page-next').click()
            page.locator('.reader-page[data-page="2"] canvas.ready').wait_for(timeout=15000)
            state['block'].set()
            page.wait_for_function("()=>document.documentElement.dataset.readerPhase==='ready'",timeout=30000)
            self.assertEqual(page.locator('#page-number').input_value(),'2')

    def test_preview_page_recreated_after_virtual_window_eviction(self):
        with range_source(sparse_pdf(count=300,stride=32768)) as (source,state,_lock):
            state['block_from']=1024*1024
            context=self.browser.new_context(viewport={'width':390,'height':844},service_workers='block');self.addCleanup(context.close)
            page=context.new_page();self.open(page,source)
            page.wait_for_function("()=>document.querySelector('#page-number')?.hidden",timeout=15000)
            self.open_controls(page)
            page.locator('#page-next').click()
            shell=page.locator('.reader-page[data-page="2"]');shell.locator('canvas.ready').wait_for(timeout=15000)
            page.wait_for_function('''()=>document.querySelector('.reader-page[data-page="2"]')?.dataset.textReady==='1' ''')
            state['block'].set()
            page.wait_for_function("()=>document.documentElement.dataset.readerPhase==='ready'",timeout=30000)
            self.open_controls(page)
            page.locator('#page-number').fill('299');page.locator('#page-number').dispatch_event('change')
            page.locator('.reader-page[data-page="299"] canvas.ready').wait_for(timeout=15000)
            page.wait_for_function('''()=>!document.querySelector('.reader-page[data-page="2"]')''',timeout=15000)
            self.open_controls(page)
            page.locator('#page-number').fill('2');page.locator('#page-number').dispatch_event('change')
            shell=page.locator('.reader-page[data-page="2"]');shell.locator('canvas.ready').wait_for(timeout=15000)
            page.wait_for_function('''()=>document.querySelector('.reader-page[data-page="2"]')?.dataset.textReady==='1' ''')
            self.assertIn('Page 2',shell.locator('.reader-pdf-text').text_content())

    def test_stalled_second_prefix_does_not_prevent_validation(self):
        if os.environ.get('READER_BUILT_SITE'): self.skipTest('source module is bundled in a built artifact')
        with range_source(sparse_pdf()) as (source,state,_lock):
            state['block_from']=1024*1024
            context=self.browser.new_context(service_workers='block');self.addCleanup(context.close)
            page=context.new_page()
            def stall(route):
                script=route.fetch().text()
                needle='pdf._transport.messageHandler.sendWithPromise("ReaderGetPagePrefix", {limit:2})'
                self.assertIn(needle,script)
                route.fulfill(content_type='text/javascript',body=script.replace(needle,'new Promise(()=>{})'))
            page.route('**/static/reader/pdf/reader-pdf-page-window.mjs*',stall)
            self.open(page,source)
            page.locator('.reader-page[data-page="1"] canvas.ready').wait_for(timeout=15000)
            state['block'].set()
            page.wait_for_function("()=>document.documentElement.dataset.readerPhase==='ready'",timeout=30000)
            self.assertEqual(page.locator('#page-number').get_attribute('max'),'130')

    def test_cyclic_tree_never_commits_count(self):
        payload=sparse_pdf(root_at_end=True)
        needle=b'/Kids [10 0 R 13 0 R'
        self.assertIn(needle,payload)
        payload=payload.replace(needle,b'/Kids [10 0 R 10 0 R',1)
        with range_source(payload) as (source,state,_lock):
            context=self.browser.new_context(service_workers='block');self.addCleanup(context.close)
            page=context.new_page();self.open(page,source)
            page.wait_for_function("()=>document.querySelector('#status')?.textContent.includes('检查') || document.documentElement.dataset.readerPhase==='failed'",timeout=15000)
            state['block'].set()
            page.wait_for_function("()=>document.documentElement.dataset.readerPhase==='failed'",timeout=30000)
            self.assertEqual(page.locator('html').get_attribute('data-reader-phase'),'failed')
            self.assertNotEqual(page.locator('#page-number').get_attribute('max'),'130')

    def test_unknown_or_missing_child_never_commits_count(self):
        payload=sparse_pdf(root_at_end=True)
        needle=b'/Kids [10 0 R 13 0 R'
        self.assertIn(needle,payload)
        payload=payload.replace(needle,b'/Kids [10 0 R 03 0 R',1)
        with range_source(payload) as (source,state,_lock):
            state['block'].set()
            context=self.browser.new_context(service_workers='block');self.addCleanup(context.close)
            page=context.new_page();self.open(page,source)
            page.wait_for_function("()=>document.documentElement.dataset.readerPhase==='failed'",timeout=30000)
            self.assertNotEqual(page.locator('#page-number').get_attribute('max'),'130')

    def test_slow_page_prefix_can_open_while_validation_runs(self):
        if os.environ.get('READER_BUILT_SITE'): self.skipTest('source module is bundled in a built artifact')
        with range_source(sparse_pdf()) as (source,state,_lock):
            state['block_from']=1024*1024
            context=self.browser.new_context(viewport={'width':390,'height':844},service_workers='block');self.addCleanup(context.close)
            page=context.new_page()
            def delay(route):
                script=route.fetch().text()
                needle='pdf._transport.messageHandler.sendWithPromise("ReaderGetPagePrefix", {limit:2})'
                self.assertIn(needle,script)
                script=script.replace(needle,'new Promise(resolve=>setTimeout(resolve,900)).then(()=>'+needle+')')
                route.fulfill(content_type='text/javascript',body=script)
            page.route('**/static/reader/pdf/reader-pdf-page-window.mjs*',delay)
            self.open(page,source)
            page.wait_for_function("()=>document.querySelector('#page-number')?.hidden",timeout=15000)
            self.open_controls(page)
            page.locator('#page-next').click()
            page.locator('.reader-page[data-page="2"] canvas.ready').wait_for(timeout=15000)
            self.assertNotEqual(page.locator('html').get_attribute('data-reader-phase'),'ready')
            state['block'].set()
            page.wait_for_function("()=>document.documentElement.dataset.readerPhase==='ready'",timeout=30000)
            self.assertEqual(page.locator('#page-number').input_value(),'2')

    def test_first_range_failure_retries_before_selecting_staged_worker(self):
        if os.environ.get('READER_BUILT_SITE'): self.skipTest('source module is bundled in a built artifact')
        with range_source(sparse_pdf(root_at_end=True)) as (source,state,_lock):
            state['block_from']=1024*1024
            context=self.browser.new_context(viewport={'width':390,'height':844},service_workers='block');self.addCleanup(context.close)
            page=context.new_page();workers=[];attempts=[]
            def fail_once(route):
                attempts.append(route.request.headers.get('range'))
                if len(attempts) == 1: route.fulfill(status=503,body='temporary')
                else: route.continue_()
            page.route('**/api/reader-content?**',fail_once)
            page.on('request',lambda request:workers.append(request.url) if 'pdf-worker-wrapper' in request.url else None)
            self.open(page,source)
            page.locator('.reader-page[data-preview-ready="1"] canvas.ready').wait_for(timeout=20000)
            self.assertGreaterEqual(len(attempts),2,attempts)
            self.assertTrue(any('reader-first-page=1' in url for url in workers),workers)
            self.assertNotEqual(page.locator('html').get_attribute('data-reader-phase'),'ready')
            state['block'].set()
            page.wait_for_function("()=>document.documentElement.dataset.readerPhase==='ready'",timeout=30000)
            self.assertEqual(page.locator('#page-number').get_attribute('max'),'130')

    def test_delayed_first_range_keeps_staged_worker_selection(self):
        if os.environ.get('READER_BUILT_SITE'): self.skipTest('source module is bundled in a built artifact')
        with range_source(sparse_pdf(root_at_end=True)) as (source,state,_lock):
            state['block_from']=1024*1024
            context=self.browser.new_context(viewport={'width':390,'height':844},service_workers='block');self.addCleanup(context.close)
            page=context.new_page();workers=[]
            def compress_timeout(route):
                script=route.fetch().text()
                self.assertIn('timer = setTimeout(() => resolve(null), 5000)',script)
                route.fulfill(content_type='text/javascript',body=script.replace('timer = setTimeout(() => resolve(null), 5000)',
                    'timer = setTimeout(() => resolve(null), 50)'))
            page.route('**/static/reader/pdf/reader-pdf-engine.mjs*',compress_timeout)
            def hold_first(route):
                time.sleep(.5);route.continue_()
            page.route('**/api/reader-content?**',hold_first,times=1)
            page.on('request',lambda request:workers.append(request.url) if 'pdf-worker-wrapper' in request.url else None)
            self.open(page,source)
            page.locator('.reader-page[data-preview-ready="1"] canvas.ready').wait_for(timeout=20000)
            self.assertTrue(any('reader-first-page=1' in url for url in workers),workers)
            self.assertNotEqual(page.locator('html').get_attribute('data-reader-phase'),'ready')
            state['block'].set()
            page.wait_for_function("()=>document.documentElement.dataset.readerPhase==='ready'",timeout=30000)
            self.assertEqual(page.locator('#page-number').get_attribute('max'),'130')

    def test_pdf_worker_unavailable_does_not_wait_for_slow_initial_range(self):
        if os.environ.get('READER_BUILT_SITE'): self.skipTest('source module is bundled in a built artifact')
        with range_source(sparse_pdf(root_at_end=True)) as (source,state,_lock):
            state['block'].set()
            context=self.browser.new_context(service_workers='block');self.addCleanup(context.close)
            page=context.new_page()
            page.add_init_script('''const original=window.setTimeout.bind(window);window.setTimeout=(fn,ms,...args)=>original(fn,
              ms===20000?150:ms===500?10:ms===1000?20:ms,...args)''')
            page.route('**/static/vendor/pdf.worker.*.mjs*',lambda route:route.abort('failed'))
            def stall(route):
                time.sleep(3);route.continue_()
            page.route('**/api/reader-content?**',stall,times=1)
            self.open(page,source)
            page.locator('#reader-engine-retry').wait_for(timeout=5000)
            self.assertEqual(page.locator('#status').text_content(),'无法打开')

    def test_understated_nested_tree_deep_history_rebuilds_order(self):
        if os.environ.get('READER_BUILT_SITE'): self.skipTest('source store URL is content-addressed in a built artifact')
        payload=sparse_pdf(nested=True,declared=2)
        with range_source(payload) as (source,state,_lock):
            state['block'].set()
            context=self.browser.new_context(service_workers='block');self.addCleanup(context.close)
            page=context.new_page();page.goto(source+'/search/static/manifest.json')
            page.add_script_tag(url=source+'/search/static/reader/core/reader-store.js')
            page.evaluate('''async source=>{await VoiceOfMLReaderStore.clearHistory();
              await VoiceOfMLReaderStore.put({url:source,page:50,pageCount:130,zoom:100});}''',SOURCE)
            # Force the candidate only after validating the bytes and size;
            # fail closed if an extraction or future edit moves the hook again.
            hint=(ROOT/'static/reader/pdf/reader-pdf-range-hints.mjs').read_text()
            needle='if (!(bytes instanceof Uint8Array) || !Number.isSafeInteger(total) || total < 8 * 1024 * 1024) return false;'
            self.assertEqual(hint.count(needle),1,'staged candidate test hook must exist exactly once')
            forced=hint.replace(needle,needle+' return true;')
            self.assertNotEqual(forced,hint)
            routed=[]
            def force_candidate(route):
                routed.append(route.request.url)
                route.fulfill(content_type='text/javascript',body=forced)
            page.route('**/static/reader/pdf/reader-pdf-range-hints.mjs*',force_candidate)
            self.open(page,source)
            self.assertEqual(len(routed),1,'forced candidate module must be served')
            page.locator('.reader-page[data-page="50"] canvas.ready').wait_for(timeout=30000)
            page.wait_for_function("()=>document.documentElement.dataset.readerPhase==='ready'",timeout=30000)
            self.assertEqual(page.locator('#page-number').get_attribute('max'),'130')
            self.assertEqual(page.locator('#page-number').input_value(),'50')
            page.wait_for_function('''()=>document.querySelector('.reader-page[data-page="50"]')?.dataset.textReady==='1' ''')
            self.assertIn('Page 50',page.locator('.reader-page[data-page="50"] .reader-pdf-text').text_content())

    def test_hung_history_does_not_start_untrusted_preview(self):
        if os.environ.get('READER_BUILT_SITE'): self.skipTest('source store URL is content-addressed in a built artifact')
        with range_source(sparse_pdf()) as (source,state,_lock):
            state["block"].set()
            context=self.browser.new_context(service_workers="block");self.addCleanup(context.close)
            page=context.new_page()
            page.route('**/static/reader/core/reader-store.js',lambda route:route.fulfill(content_type='text/javascript',body='''
              window.__historyWrites=0;
              window.VoiceOfMLReaderStore={get:()=>new Promise(()=>{}),put:async()=>{window.__historyWrites++;},list:async()=>[],
                listBookmarks:async()=>[],listAllBookmarks:async()=>[],removeBookmark:async()=>{}};
            '''))
            self.open(page,source)
            page.locator('.reader-page[data-page="1"] canvas.ready').wait_for(timeout=15000)
            self.assertEqual(page.locator('.reader-pdf-opening').count(),0)
            page.locator('html[data-reader-phase="ready"]').wait_for()
            field=page.locator('#page-number');field.fill('2');field.press('Enter')
            page.locator('.reader-page[data-page="2"] canvas.ready').wait_for(timeout=15000)
            page.evaluate("dispatchEvent(new Event('pagehide'))")
            self.assertEqual(page.evaluate('window.__historyWrites'),0)

    def test_scroll_is_preserved_when_preview_becomes_full_reader(self):
        with range_source(sparse_pdf()) as (source,state,_lock):
            context=self.browser.new_context(viewport={"width":390,"height":250},service_workers="block");self.addCleanup(context.close)
            page=context.new_page();self.open(page,source)
            page.locator('.reader-page[data-preview-ready="1"] canvas.ready').wait_for(timeout=15000)
            page.evaluate('''()=>{const v=document.querySelector('#viewport');v.style.maxHeight='80px';v.scrollTop=v.scrollHeight;}''')
            before=page.locator('#viewport').evaluate('node=>node.scrollTop')
            self.assertGreater(before,0)
            state["block"].set()
            page.wait_for_function("()=>document.documentElement.dataset.readerPhase==='ready'",timeout=30000)
            self.assertAlmostEqual(before,page.locator('#viewport').evaluate('node=>node.scrollTop'),delta=3)

    def test_ordinary_pdf_does_not_start_staged_worker(self):
        with range_source(sparse_pdf(count=20,stride=32768)) as (source,state,_lock):
            state["block"].set()
            context=self.browser.new_context(service_workers="block");self.addCleanup(context.close)
            page=context.new_page();worker_sources=[]
            page.on('request',lambda req:worker_sources.append(req.url) if '/pdf.worker.43710009ea26.mjs' in req.url else None)
            self.open(page,source)
            page.locator('.reader-page[data-page="1"] canvas.ready').wait_for(timeout=30000)
            page.wait_for_function("()=>document.documentElement.dataset.readerPhase==='ready'")
            self.assertEqual(page.locator('#page-number').get_attribute('max'),'20')
            self.assertEqual(page.locator('.reader-pdf-opening').count(),0)
            self.assertEqual(worker_sources,[])

    def test_large_ordinary_layout_uses_staged_worker_without_heuristic(self):
        # A first page object with an ordinary low parent number must not need a
        # specific producer, root shape, object-number threshold or page count.
        payload=sparse_pdf(count=30,stride=310000,root_at_end=True,parent_id=200,inline_resources=True)
        self.assertGreater(len(payload),8*1024*1024)
        needle=b'/Kids [10 0 R 13 0 R';self.assertIn(needle,payload)
        payload=payload.replace(needle,b'/Kids [13 0 R 10 0 R',1)
        with range_source(payload) as (source,state,_lock):
            state['block_from']=2*1024*1024
            context=self.browser.new_context(viewport={'width':390,'height':844},service_workers='block');self.addCleanup(context.close)
            page=context.new_page();workers=[];page.on('request',lambda request:workers.append(request.url) if 'pdf-worker-wrapper' in request.url else None)
            self.open(page,source)
            shell=page.locator('.reader-page[data-preview-ready="1"]')
            shell.locator('canvas.ready').wait_for(timeout=20000)
            page.wait_for_function('''()=>document.querySelector('.reader-pdf-opening .reader-pdf-text')?.textContent.includes('Page 2')''',timeout=15000)
            self.assertTrue(any('reader-first-page=1' in url for url in workers),workers)
            self.assertNotEqual(page.locator('html').get_attribute('data-reader-phase'),'ready')
            state['block'].set();page.wait_for_function("()=>document.documentElement.dataset.readerPhase==='ready'",timeout=30000)
            self.assertEqual(page.locator('#page-number').get_attribute('max'),'30')

    def test_large_nonpdf_signature_does_not_use_staged_worker(self):
        payload=b'NOTPDF---'+b'Z'*(9*1024*1024)
        with range_source(payload) as (source,state,_lock):
            state['block'].set()
            context=self.browser.new_context(service_workers='block');self.addCleanup(context.close)
            page=context.new_page();workers=[];page.on('request',lambda request:workers.append(request.url) if 'pdf-worker-wrapper' in request.url else None)
            self.open(page,source)
            page.wait_for_function("()=>document.documentElement.dataset.readerPhase==='failed'",timeout=30000)
            self.assertFalse(any('reader-first-page=1' in url for url in workers),workers)

    def test_large_ordinary_deep_restoration_does_not_use_new_staging_rule(self):
        if os.environ.get('READER_BUILT_SITE'): self.skipTest('source store URL is content-addressed in a built artifact')
        payload=sparse_pdf(count=30,stride=310000,root_at_end=True,parent_id=200,inline_resources=True)
        with range_source(payload) as (source,state,_lock):
            state['block'].set()
            context=self.browser.new_context(viewport={'width':390,'height':844},service_workers='block');self.addCleanup(context.close)
            page=context.new_page();workers=[]
            page.goto(source+'/search/static/manifest.json')
            page.add_script_tag(url=source+'/search/static/reader/core/reader-store.js')
            page.evaluate('''async source=>{await VoiceOfMLReaderStore.clearHistory();
              await VoiceOfMLReaderStore.put({url:source,page:20,pageCount:30,zoom:100});}''',SOURCE)
            page.on('request',lambda request:workers.append(request.url) if 'pdf-worker-wrapper' in request.url else None)
            self.open(page,source)
            page.locator('.reader-page[data-page="20"] canvas.ready').wait_for(timeout=30000)
            page.wait_for_function("()=>document.documentElement.dataset.readerPhase==='ready'",timeout=30000)
            self.assertEqual(page.locator('#page-number').input_value(),'20')
            self.assertFalse(any('reader-first-page=1' in url for url in workers),workers)

    def test_continuous_handoff_preserves_large_nonvirtual_window_order(self):
        # Verify the transition for fewer than 257 pages as well as the large
        # virtual window: no duplicate provisional shells or stale spacer.
        payload=sparse_pdf(count=30,stride=310000,root_at_end=True,parent_id=200,inline_resources=True)
        with range_source(payload) as (source,state,_lock):
            state['block_from']=3*1024*1024
            context=self.browser.new_context(viewport={'width':390,'height':250},service_workers='block');self.addCleanup(context.close)
            page=context.new_page();self.open(page,source)
            page.locator('.reader-page[data-page="1"] canvas.ready').wait_for(timeout=15000)
            page.wait_for_function("()=>document.querySelector('#page-number')?.hidden && !document.querySelector('.page-controls').hidden",timeout=15000)
            for number in range(2,6):
                self.open_controls(page)
                page.locator('#page-next').click()
                page.locator(f'.reader-page[data-page="{number}"] canvas.ready').wait_for(timeout=15000)
            before=page.locator('.reader-page[data-page="5"]').evaluate('node=>node.getBoundingClientRect().top')
            state['block'].set();page.wait_for_function("()=>document.documentElement.dataset.readerPhase==='ready'",timeout=30000)
            self.assertEqual(page.locator('#page-number').input_value(),'5')
            self.assertEqual(page.locator('.reader-page').count(),30)
            self.assertEqual(page.locator('.reader-page').evaluate_all('xs=>xs.map(x=>Number(x.dataset.page))'),list(range(1,31)))
            self.assertAlmostEqual(before,page.locator('.reader-page[data-page="5"]').evaluate('node=>node.getBoundingClientRect().top'),delta=4)

    def test_nonvirtual_handoff_keeps_selected_text(self):
        payload=sparse_pdf(count=30,stride=310000,root_at_end=True,parent_id=200,inline_resources=True)
        with range_source(payload) as (source,state,_lock):
            state['block_from']=3*1024*1024
            context=self.browser.new_context(viewport={'width':390,'height':250},service_workers='block');self.addCleanup(context.close)
            page=context.new_page();self.open(page,source)
            page.locator('.reader-page[data-page="1"] canvas.ready').wait_for(timeout=15000)
            page.wait_for_function("()=>document.querySelector('#page-number')?.hidden && !document.querySelector('.page-controls').hidden",timeout=15000)
            for number in (2,3,4,5):
                self.open_controls(page)
                page.locator('#page-next').click();page.locator(f'.reader-page[data-page="{number}"] canvas.ready').wait_for(timeout=15000)
            page.wait_for_function('''()=>document.querySelector('.reader-page[data-page="5"]')?.dataset.textReady==='1' ''',timeout=15000)
            page.evaluate('''()=>{window.__selectedShells=[document.querySelector('.reader-page[data-page="4"]'),document.querySelector('.reader-page[data-page="5"]')]}''')
            page.evaluate('''()=>{const layer=document.querySelector('.reader-page[data-page="4"] .reader-pdf-text');
              const other=document.querySelector('.reader-page[data-page="5"] .reader-pdf-text');
              const range=document.createRange();range.setStart(layer,0);range.setEnd(other,other.childNodes.length);
              getSelection().removeAllRanges();getSelection().addRange(range)}''')
            self.assertIn('Page 4',page.evaluate('()=>getSelection().toString()'))
            self.assertIn('Page 5',page.evaluate('()=>getSelection().toString()'))
            state['block'].set();page.wait_for_function("()=>document.documentElement.dataset.readerPhase==='ready'",timeout=30000)
            self.assertTrue(page.evaluate('''()=>window.__selectedShells.every((shell,i)=>shell===document.querySelector(`.reader-page[data-page="${i+4}"]`))'''))
            self.assertIn('Page 4',page.evaluate('()=>getSelection().toString()'))
            self.assertIn('Page 5',page.evaluate('()=>getSelection().toString()'))

    def test_virtual_handoff_keeps_selected_text(self):
        with range_source(sparse_pdf(count=300,stride=32768)) as (source,state,_lock):
            # Use the same prefix machinery with a virtual-window-sized tree.
            state['block_from']=2*1024*1024
            context=self.browser.new_context(viewport={'width':390,'height':250},service_workers='block');self.addCleanup(context.close)
            page=context.new_page();self.open(page,source)
            page.locator('.reader-page[data-page="1"] canvas.ready').wait_for(timeout=15000)
            page.wait_for_function("()=>document.querySelector('#page-number')?.hidden && !document.querySelector('.page-controls').hidden",timeout=15000)
            for number in (2,3,4,5):
                self.open_controls(page)
                page.locator('#page-next').click();page.locator(f'.reader-page[data-page="{number}"] canvas.ready').wait_for(timeout=15000)
            page.wait_for_function('''()=>document.querySelector('.reader-page[data-page="5"]')?.dataset.textReady==='1' ''',timeout=15000)
            page.evaluate('''()=>{const layer=document.querySelector('.reader-page[data-page="4"] .reader-pdf-text');
              const other=document.querySelector('.reader-page[data-page="5"] .reader-pdf-text');
              const range=document.createRange();range.setStart(layer,0);range.setEnd(other,other.childNodes.length);
              getSelection().removeAllRanges();getSelection().addRange(range)}''')
            self.assertIn('Page 4',page.evaluate('()=>getSelection().toString()'))
            self.assertIn('Page 5',page.evaluate('()=>getSelection().toString()'))
            state['block'].set();page.wait_for_function("()=>document.documentElement.dataset.readerPhase==='ready'",timeout=30000)
            self.assertIn('Page 4',page.evaluate('()=>getSelection().toString()'))
            self.assertIn('Page 5',page.evaluate('()=>getSelection().toString()'))

    def test_virtual_handoff_keeps_selection_across_chunk_boundary(self):
        with range_source(sparse_pdf(count=300,stride=32768)) as (source,state,_lock):
            state['block_from']=4*1024*1024
            context=self.browser.new_context(viewport={'width':390,'height':844},service_workers='block');self.addCleanup(context.close)
            page=context.new_page();self.open(page,source)
            page.locator('.reader-page[data-page="1"] canvas.ready').wait_for(timeout=20000)
            page.wait_for_function("()=>document.querySelector('#page-number')?.hidden && !document.querySelector('.page-controls').hidden",timeout=15000)
            for number in range(2,34):
                self.open_controls(page)
                page.locator('#page-next').click();page.locator(f'.reader-page[data-page="{number}"] canvas.ready').wait_for(timeout=15000)
            page.wait_for_function('''()=>[32,33].every(n=>document.querySelector(`.reader-page[data-page="${n}"]`)?.dataset.textReady==='1')''',timeout=15000)
            page.evaluate('''()=>{const a=document.querySelector('.reader-page[data-page="32"] .reader-pdf-text');
              const b=document.querySelector('.reader-page[data-page="33"] .reader-pdf-text');
              const r=document.createRange();r.setStart(a,0);r.setEnd(b,b.childNodes.length);getSelection().removeAllRanges();getSelection().addRange(r)}''')
            self.assertIn('Page 32',page.evaluate('()=>getSelection().toString()'))
            self.assertIn('Page 33',page.evaluate('()=>getSelection().toString()'))
            state['block'].set();page.wait_for_function("()=>document.documentElement.dataset.readerPhase==='ready'",timeout=30000)
            self.assertIn('Page 32',page.evaluate('()=>getSelection().toString()'))
            self.assertIn('Page 33',page.evaluate('()=>getSelection().toString()'))
    def test_prefix_crosses_virtual_chunk_before_validation(self):
        payload=sparse_pdf(count=300,stride=32768)
        with range_source(payload) as (source,state,_lock):
            state['block_from']=4*1024*1024
            context=self.browser.new_context(viewport={'width':390,'height':844},service_workers='block');self.addCleanup(context.close)
            page=context.new_page();errors=[];page.on('pageerror',lambda error:errors.append(str(error)))
            self.open(page,source)
            page.locator('.reader-page[data-page="1"] canvas.ready').wait_for(timeout=20000)
            page.wait_for_function("()=>document.querySelector('#page-number')?.hidden && !document.querySelector('.page-controls').hidden",timeout=15000)
            for number in range(2,36):
                self.open_controls(page)
                page.locator('#page-next').click()
                shell=page.locator(f'.reader-page[data-page="{number}"]')
                shell.locator('canvas.ready').wait_for(timeout=15000)
                page.wait_for_function('''n=>document.querySelector(`.reader-page[data-page="${n}"]`)?.dataset.textReady==='1' ''',arg=number,timeout=15000)
                self.assertIn(f'Page {number}',shell.locator('.reader-pdf-text').text_content())
                self.assertNotEqual(page.locator('html').get_attribute('data-reader-phase'),'ready')
            before=page.locator('.reader-page[data-page="35"]').evaluate('node=>node.getBoundingClientRect().top')
            state['block'].set();page.wait_for_function("()=>document.documentElement.dataset.readerPhase==='ready'",timeout=30000)
            page.locator('.reader-page[data-page="35"] canvas.ready').wait_for(timeout=15000)
            page.wait_for_timeout(1000)
            self.assertEqual(page.locator('#page-number').get_attribute('max'),'300')
            self.assertEqual(page.locator('#page-number').input_value(),'35')
            self.assertEqual(page.locator('.reader-page[data-page="35"]').count(),1)
            numbers=page.locator('.reader-page').evaluate_all('xs=>xs.map(x=>Number(x.dataset.page))')
            self.assertEqual(numbers,sorted(set(numbers)))
            self.assertAlmostEqual(before,page.locator('.reader-page[data-page="35"]').evaluate('node=>node.getBoundingClientRect().top'),delta=4)
            self.assertEqual(errors,[])

    def test_late_preview_pages_remount_in_virtual_window_after_handoff(self):
        payload=sparse_pdf(count=500,stride=20000)
        with range_source(payload) as (source,state,_lock):
            state['block_from']=4*1024*1024
            state['block_timeout']=180
            context=self.browser.new_context(viewport={'width':390,'height':844},service_workers='block');self.addCleanup(context.close)
            page=context.new_page()
            # This intentionally long 134-page interaction checks virtualization,
            # not transport timeout; avoid a test timeout masquerading as failure.
            page.add_init_script('''const nativeSetTimeout=window.setTimeout.bind(window);window.setTimeout=(fn,ms,...args)=>
              nativeSetTimeout(fn,ms===120000?300000:ms,...args)''')
            self.open(page,source)
            page.locator('.reader-page[data-page="1"] canvas.ready').wait_for(timeout=20000)
            page.wait_for_function("()=>document.querySelector('#page-number')?.hidden && !document.querySelector('.page-controls').hidden",timeout=15000)
            for number in range(2,135):
                self.open_controls(page)
                page.locator('#page-next').click()
                page.wait_for_function('''n=>!!document.querySelector(`.reader-page[data-page="${n}"]`) || document.documentElement.dataset.readerPhase==='failed' ''',arg=number,timeout=15000)
                self.assertNotEqual(page.locator('html').get_attribute('data-reader-phase'),'failed',
                    {'page':number,'status':page.locator('#status').text_content(),
                     'code':page.locator('#content').get_attribute('data-error-code'),
                     'error':page.locator('.reader-error').text_content() if page.locator('.reader-error').count() else None})
            self.assertNotEqual(page.locator('html').get_attribute('data-reader-phase'),'ready')
            state['block'].set();page.wait_for_function("()=>document.documentElement.dataset.readerPhase==='ready'",timeout=30000)
            page.wait_for_timeout(500)
            self.assertEqual(page.locator('#page-number').input_value(),'134')
            self.open_controls(page)
            page.locator('#page-number').fill('1');page.locator('#page-number').dispatch_event('change')
            page.locator('.reader-page[data-page="1"] canvas.ready').wait_for(timeout=15000)
            numbers=page.locator('.reader-page').evaluate_all('xs=>xs.map(x=>Number(x.dataset.page))')
            self.assertEqual(numbers,sorted(set(numbers)))
            self.assertEqual(page.locator('.reader-page[data-page="134"]').count(),0,'old offscreen preview must be virtualized')
            self.open_controls(page)
            page.locator('#page-number').fill('134');page.locator('#page-number').dispatch_event('change')
            shell=page.locator('.reader-page[data-page="134"]')
            try:shell.locator('canvas.ready').wait_for(timeout=15000)
            except Exception as error:
                self.fail(str({'error':str(error),'phase':page.locator('html').get_attribute('data-reader-phase'),
                    'status':page.locator('#status').text_content(),'input':page.locator('#page-number').input_value(),
                    'shell':shell.count(),'pages':page.locator('.reader-page').evaluate_all('xs=>xs.map(x=>({n:x.dataset.page,state:x.dataset.renderState,ready:!!x.querySelector("canvas.ready")}))')}))
            page.wait_for_function('''()=>document.querySelector('.reader-page[data-page="134"]')?.dataset.textReady==='1' ''',timeout=15000)
            self.assertIn('Page 134',shell.locator('.reader-pdf-text').text_content())

    def test_xfa_document_does_not_show_unvalidated_preview(self):
        with range_source(sparse_pdf(xfa=True)) as (source,state,_lock):
            state['block'].set()
            context=self.browser.new_context(service_workers='block');self.addCleanup(context.close)
            page=context.new_page();seen=[]
            page.add_init_script('''(()=>{new MutationObserver(()=>{if(document.querySelector('.reader-pdf-opening'))
              document.documentElement.dataset.sawPreview='1';}).observe(document,{childList:true,subtree:true})})()''')
            page.on('request',lambda req:seen.append(req.url) if 'pdf-worker-wrapper' in req.url else None)
            self.open(page,source)
            page.locator('.reader-page[data-page="1"] canvas.ready').wait_for(timeout=30000)
            page.wait_for_function("()=>document.documentElement.dataset.readerPhase==='ready'")
            self.assertEqual(page.locator('.reader-pdf-opening').count(),0)
            self.assertNotEqual(page.locator('html').get_attribute('data-saw-preview'),'1')
            self.assertTrue(any('reader-first-page=1' in url for url in seen))
            self.assertEqual(page.locator('#page-number').get_attribute('max'),'130')

    def test_zoom_during_validation(self):
        with range_source(sparse_pdf()) as (source,state,_lock):
            context=self.browser.new_context(viewport={"width":390,"height":844},service_workers="block");self.addCleanup(context.close)
            page=context.new_page();self.open(page,source)
            page.locator('.reader-page[data-preview-ready="1"] canvas.ready').wait_for(timeout=15000)
            before=page.locator('.reader-page[data-page="1"] canvas.ready').evaluate('node=>node.width')
            self.open_controls(page)
            page.locator('#zoom').fill('150');page.locator('#zoom').dispatch_event('change')
            page.wait_for_function('width=>document.querySelector(\'.reader-page[data-page="1"] canvas.ready\')?.width>width',arg=before,timeout=5000)
            state["block"].set()
            page.wait_for_function("()=>document.documentElement.dataset.readerPhase==='ready'",timeout=30000)
            page.locator('.reader-page[data-page="1"] canvas.ready').wait_for(timeout=15000)
            self.assertEqual(page.locator('#zoom').input_value(),'150')
            page.wait_for_function('''()=>document.querySelector('.reader-page[data-page="1"]')?.dataset.textReady==='1' ''')
            self.assertIn('Page 1',page.locator('.reader-page[data-page="1"] .reader-pdf-text').text_content())

    def test_initial_candidate_failure_reopens_with_stock_worker(self):
        if os.environ.get('READER_BUILT_SITE'): self.skipTest('source module is bundled in a built artifact')
        with range_source(sparse_pdf()) as (source,state,_lock):
            state["block"].set()
            context=self.browser.new_context(service_workers="block");self.addCleanup(context.close)
            page=context.new_page();attempts=[]
            def fail_once(route):
                response=route.fetch();script=response.text()
                needle='return readerContext.measurePdf(readerContext.loadPdfWithTimeout(pdfjs, options, proxyUrl, takeInitial), "document")'
                self.assertIn(needle,script)
                script=script.replace(needle,'''return readerContext.measurePdf(stagedWorker
                    ? Promise.reject(new Error("injected staged parser failure"))
                    : readerContext.loadPdfWithTimeout(pdfjs, options, proxyUrl, takeInitial), "document")''')
                route.fulfill(response=response,body=script)
            page.route('**/static/reader/pdf/reader-pdf-engine.mjs*',fail_once)
            page.on('request',lambda req:attempts.append(req.url) if 'pdf-worker-wrapper.mjs' in req.url else None)
            self.open(page,source)
            page.locator('.reader-page[data-page="1"] canvas.ready').wait_for(timeout=30000)
            page.wait_for_function("()=>document.documentElement.dataset.readerPhase==='ready'")
            self.assertEqual(page.locator('#page-number').get_attribute('max'),'130')
            self.assertEqual(page.locator('.reader-pdf-opening').count(),0)
            self.assertTrue(any('reader-first-page=1' in url for url in attempts))

    def test_worker_source_unavailable_falls_back_to_stock(self):
        for mode in ("unavailable", "integrity"):
            with self.subTest(mode=mode), range_source(sparse_pdf()) as (source,state,_lock):
                state["block"].set()
                context=self.browser.new_context(service_workers="block");self.addCleanup(context.close)
                page=context.new_page();attempts=[];workers=[];errors=[]
                page.on('request',lambda req:workers.append(req.url) if 'pdf-worker-wrapper' in req.url else None)
                page.on('pageerror',lambda error:errors.append(str(error)))
                def fail(route):
                    attempts.append(route.request.url)
                    route.fulfill(status=503 if mode == "unavailable" else 200,body="not the pinned worker")
                page.route('**/static/vendor/pdf.worker.43710009ea26.mjs',fail)
                self.open(page,source)
                try:
                    page.locator('.reader-page[data-page="1"] canvas.ready').wait_for(timeout=30000)
                except Exception as error:
                    with _lock: server={'requests':list(state['requests']),'active':state['active'],'peak':state['peak']}
                    self.fail(str({'failure':str(error),'mode':mode,'attempts':attempts,'workers':workers,
                        'errors':errors,'server':server,'phase':page.locator('html').get_attribute('data-reader-phase'),
                        'status':page.locator('#status').text_content(),'code':page.locator('#content').get_attribute('data-error-code'),
                        'message':page.locator('.reader-error').text_content() if page.locator('.reader-error').count() else None}))
                page.wait_for_function("()=>document.documentElement.dataset.readerPhase==='ready'")
                self.assertEqual(page.locator('#page-number').get_attribute('max'),'130')
                self.assertEqual(page.locator('.reader-pdf-opening').count(),0)
                self.assertEqual(len(attempts),1)
                self.assertEqual(errors,[])

    def test_staged_adapter_failure_stops_source_fetch_and_uses_stock(self):
        if os.environ.get('READER_BUILT_SITE'): self.skipTest('source module is bundled in a built artifact')
        with range_source(sparse_pdf()) as (source,state,_lock):
            state['block'].set()
            context=self.browser.new_context(viewport={'width':390,'height':844},service_workers='block');self.addCleanup(context.close)
            page=context.new_page();errors=[];page.on('pageerror',lambda e:errors.append(str(e)))
            page.route('**/static/reader/pdf/pdf-first-page-worker-adapter.mjs*',
                       lambda route:route.fulfill(status=503,body='unavailable'))
            self.open(page,source)
            page.locator('.reader-page[data-page="1"] canvas.ready').wait_for(timeout=30000)
            page.wait_for_function("()=>document.documentElement.dataset.readerPhase==='ready'",timeout=30000)
            self.assertEqual(page.locator('#page-number').get_attribute('max'),'130')
            self.assertEqual(page.locator('.reader-pdf-opening').count(),0)
            self.assertEqual(errors,[])
