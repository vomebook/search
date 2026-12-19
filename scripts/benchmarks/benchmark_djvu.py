"""DjVu original/canvas benchmark; normal, synthetic stall and trace are separate runs."""
import argparse
import contextlib
import functools
import hashlib
import http.server
import json
import re
import statistics
import sys
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import parse_qs, parse_qsl, urlencode, urlsplit

from playwright.sync_api import Error as PlaywrightError, sync_playwright

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))


def pick(flag, yes, no):
    return yes if flag else no


def update_if(condition, target, update):
    if condition:
        target.update(update())


def live_source(args):
    return pick(args.reader_url, args.reader_url, args.live_id)


def fixture_report_hash(fixture):
    from tests.support.reader_native_fixture import RAW
    return hashlib.sha256(fixture_bytes(fixture, RAW)).hexdigest()


@contextlib.contextmanager
def local_server(root, prefix):
    class Handler(http.server.SimpleHTTPRequestHandler):
        def translate_path(self, path):
            if prefix and path.startswith(prefix+'/'):
                path=path[len(prefix):]
            return super().translate_path(path)
        def log_message(self, *_args):
            pass
        def copyfile(self, source, outputfile):
            try:
                super().copyfile(source, outputfile)
            except (BrokenPipeError, ConnectionResetError):
                pass  # Browser cancellation after Reader disposal.
    server=http.server.ThreadingHTTPServer(('127.0.0.1',0),functools.partial(Handler,directory=str(root)))
    thread=threading.Thread(target=server.serve_forever,daemon=True)
    thread.start()
    try:
        yield f'http://127.0.0.1:{server.server_port}'
    finally:
        server.shutdown();server.server_close();thread.join(timeout=5)

MARKS = r"""(() => {
  const result = window.__djvuBenchmark = {firstCanvas:null,firstText:null,operations:[]};
  const NativeWorker=window.Worker;
  window.Worker=function(url,options) {
    const worker=new NativeWorker(url,options);
    if (!String(url).includes('reader-djvu-engine-worker')) return worker;
    const active=new Map(), original=worker.postMessage.bind(worker);
    worker.postMessage=(value,...args)=>{
      if (value?.operation && value.operation!=='range-result')
        active.set(value.id,{operation:value.operation,page:value.page||null,start:performance.now()});
      return original(value,...args);
    };
    worker.addEventListener('message',event=>{
      if (event.data?.operation==='range') return;
      const row=active.get(event.data?.id);
      if (!row) return;
      active.delete(event.data.id);
      result.operations.push({...row,end:performance.now(),ok:event.data.ok===true});
    });
    return worker;
  };
  window.Worker.prototype=NativeWorker.prototype;
  function sample() {
    const shell=document.querySelector('.reader-page[data-page="1"]');
    if (result.firstCanvas===null && shell?.querySelector('canvas.ready')) result.firstCanvas=performance.now();
    if (result.firstText===null && shell?.dataset.textReady==='1' && shell.querySelector('.reader-pdf-text')?.textContent.trim())
      result.firstText=performance.now();
    if (result.firstCanvas===null || result.firstText===null) requestAnimationFrame(sample);
  }
  requestAnimationFrame(sample);
})()"""


def reading_image(path):
    return '/pages/page-' in path or '/preview/' in path


def category(url):
    parsed = urlsplit(url)
    path = parsed.path
    if path.endswith('/api/reader-bucket-resource'):
        bucket_path = parse_qs(parsed.query).get('path', [''])[0]
        resource = any((reading_image(bucket_path), bucket_path.endswith('/page-manifest.json')))
        return pick(resource, 'reading_image', 'ocr_resource')
    if path.endswith('/api/reader-content'):
        return 'source'
    if path.endswith('/api/reader-source-revision'):
        return 'revision'
    if '/djvu-rs-reader/' in path:
        if path.endswith('.wasm'):
            return 'decoder_wasm'
        if path.endswith('.js'):
            return 'decoder_js'
    return pick(reading_image(path), 'reading_image', 'other')


def snapshot_requests(rows):
    return [{**row, 'if_range': bool(row['if_range'])} for row in rows]


def record_requests(page, elapsed_ms):
    requests = []
    request_rows = {}
    def on_request(request):
        kind = category(request.url)
        if kind == 'other':
            return
        headers = request.headers
        row = {'kind': kind, 'method': request.method, 'start_ms': elapsed_ms(),
               'range': headers.get('range'), 'if_range': headers.get('if-range')}
        request_rows[request] = row
        requests.append(row)

    def on_response(response):
        row = request_rows.get(response.request)
        if row is not None:
            row.update(status=response.status, headers_ms=elapsed_ms(),
                       declared_bytes=response.headers.get('content-length'))

    def on_end(request):
        row = request_rows.get(request)
        if row is not None:
            row['finished_ms'] = elapsed_ms()
            try:
                row['encoded_body_bytes'] = request.sizes()['responseBodySize']
            except PlaywrightError:
                row['encoded_body_bytes'] = None

    page.on('request', on_request)
    page.on('response', on_response)
    page.on('requestfinished', on_end)
    def on_failure(request):
        row=request_rows.get(request)
        if row is not None:
            row.update(error=request.failure, finished_ms=elapsed_ms())
    page.on('requestfailed', on_failure)
    return requests


def fixture_bytes(fixture, default=None):
    from tests.support.reader_native_fixture import separated_pages

    if fixture == 'separated':
        return separated_pages()
    if fixture == 'long':
        return (ROOT / 'tests/fixtures/synthetic-djvu-benchmark.djvu').read_bytes()
    return default


def install_fixture(page, reader_url, fixture, prefix, mode, stall_ms, ocr_mismatch):
    from tests.support.reader_native_fixture import install

    body = fixture_bytes(fixture)
    options = {'prefix': prefix, 'ocr': fixture == 'ocr', 'mismatch': ocr_mismatch}
    if body is not None:
        options['body'] = body
    delayed = False
    if mode == 'stall':
        def stall(route):
            nonlocal delayed
            if not delayed and route.request.method == 'GET':
                delayed = True
                time.sleep(stall_ms / 1000)
            state['respond_source'](route)
        options['source_handler'] = stall
    state = install(page, reader_url, **options)
    return state


def install_live_proxy(page, reader_url, timeout, pinned_revision, live_validators, event_failures):
    selected = parse_qs(urlsplit(reader_url).query).get('id', [])
    if len(selected) != 1:
        raise ValueError('local-vs-live comparison requires an id-only DjVu URL')

    def relay(route):
        remote='https://voiceofml-search.hf.space'+urlsplit(route.request.url).path+'?'+urlsplit(route.request.url).query
        response=route.fetch(url=remote,timeout=timeout)
        if all((urlsplit(route.request.url).path.endswith('/api/reader-content'), route.request.method=='GET')):
            live_validators.append(response.headers.get('etag'))
        route.fulfill(response=response)
    def resolve(route):
        try:
            remote='https://voiceofml-search.hf.space/api/reader-resolve?'+urlsplit(route.request.url).query
            response=route.fetch(url=remote,timeout=timeout)
            metadata=response.json()
            source=metadata.get('url','')
            parsed=urlsplit(source)
            if not all((response.ok, parsed.scheme=='https', parsed.hostname in ('huggingface.co','hf-mirror.com'),
                        metadata.get('extension')=='djvu')):
                raise ValueError('live ID did not resolve to a DjVu dataset source')
            if not all((not pinned_revision, '/resolve/main/' in source)):
                raise ValueError('live source is not a mutable main link')
            metadata['url']=pin_source_url(source, pinned_revision)
            route.fulfill(response=response,json=metadata)
        except Exception as error:
            event_failures.append(str(error))
            route.abort()
    page.route('**/api/reader-resolve?**',resolve)
    page.route('**/api/reader-source-revision?**',relay)
    page.route('**/api/reader-content?**',relay)


def pin_source_url(source, revision):
    return source.replace('/resolve/main/', f'/resolve/{revision}/', 1)


def pin_fixture_url(reader_url, revision):
    parts = urlsplit(reader_url)
    values = parse_qsl(parts.query, keep_blank_values=True)
    values = [(key, source_value.replace('/resolve/main/', f'/resolve/{revision}/', 1) if key == 'url' else source_value)
              for key, source_value in values]
    return parts._replace(query=urlencode(values)).geturl()


def first_canvas(page, reader_url, timeout):
    page.goto(reader_url, wait_until='domcontentloaded', timeout=timeout)
    page.locator('.reader-page[data-page="1"] canvas.ready').wait_for(timeout=timeout)
    page.wait_for_function("() => window.__djvuBenchmark?.firstCanvas !== null", timeout=timeout)
    return page.evaluate("""() => ({at:performance.now(),count:Number(document.querySelector('#page-number').max),
      phase:document.documentElement.dataset.readerPhase,marks:window.__djvuBenchmark,
      canvas:(()=>{const c=document.querySelector('.reader-page[data-page="1"] canvas.ready');return {width:c.width,height:c.height}})(),
      diagnostics:window.VoiceOfMLReaderPdfDiagnostics?.snapshot()})""")


def source_at_canvas(requests, first, started):
    # Align the DOM's performance clock with the host request clock. This
    # is approximate (the evaluate round trip is not instantaneous).
    cutoff_ms = (time.monotonic()-started)*1000 - first['at'] + first['marks']['firstCanvas']
    return snapshot_requests([row for row in requests if row['kind'] == 'source' and row['start_ms'] <= cutoff_ms])


def measure_jump(page, target, timeout, textless):
    jump = page.evaluate("""async ({target,timeout})=>{
      const input=document.querySelector('#page-number'),start=performance.now();
      const before=!!document.querySelector(`.reader-page[data-page="${target}"] canvas.ready`);
      input.value=String(target);input.dispatchEvent(new Event('input',{bubbles:true}));
      input.dispatchEvent(new Event('change',{bubbles:true}));
      return new Promise((resolve,reject)=>{function check(){
        const c=document.querySelector(`.reader-page[data-page="${target}"] canvas.ready`);
        if(c && input.value===String(target)) return resolve({ms:performance.now()-start,readyBefore:before,width:c.width,height:c.height});
        if(performance.now()-start>timeout)return reject(Error('target canvas timeout'));
        requestAnimationFrame(check);
      }check()});
    }""", {'target':target, 'timeout':timeout})
    if not textless:
        page.wait_for_function("n => document.querySelector(`.reader-page[data-page=\"${n}\"]`)?.dataset.textReady === '1'", arg=target, timeout=timeout)
    details = page.evaluate("""n => ({marks:window.__djvuBenchmark,
      text:document.querySelector(`.reader-page[data-page="${n}"] .reader-pdf-text`)?.textContent || '',
      selection:(()=>{const x=document.querySelector(`.reader-page[data-page="${n}"] .reader-pdf-text`);
        if(!x)return '';
        const r=document.createRange();r.selectNodeContents(x);getSelection().removeAllRanges();getSelection().addRange(r);return getSelection().toString()})(),
      diagnostics:window.VoiceOfMLReaderPdfDiagnostics?.snapshot(),
      heap:performance.memory ? {used:performance.memory.usedJSHeapSize,total:performance.memory.totalJSHeapSize} : null})""", target)
    if not textless and (not details['text'].strip() or details['selection'].strip() != details['text'].strip()):
        raise RuntimeError(f"target page text is missing or cannot be selected: {details['text']!r} / {details['selection']!r}")
    return jump, details


def check_ocr_fixture(state, target, text, ocr_mismatch):
    expected = pick(ocr_mismatch, f'Page{target}text', state['texts'][target-1])
    if expected not in text:
        raise RuntimeError('OCR/source text did not match the fixture verification case')
    if all((ocr_mismatch, state['page_attempts'])):
        raise RuntimeError('OCR pages were fetched after a source hash mismatch')
    if any((not state['source'], any(row['range'] is not None for row in state['source']))):
        raise RuntimeError('OCR fixture must authenticate the complete source')


def canvas_digest(page, target):
    return page.locator(f'.reader-page[data-page="{target}"] canvas.ready').evaluate("""async canvas=>{
      const pixels=canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data;
      const digest=await crypto.subtle.digest('SHA-256',pixels);
      return Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,'0')).join('');
    }""")


def check_measurement(page, requests, fixture, errors, event_failures, expected_etag, live_validators):
    if any((errors, event_failures)):
        raise RuntimeError(f'page errors: {errors}; routing errors: {event_failures}')
    if any((any(row['kind'] == 'reading_image' for row in requests),
            page.locator('.reader-page img').count())):
        raise RuntimeError('DjVu unexpectedly requested a reading-page image')
    if fixture == 'separated':
        check_separated_fixture(requests)
    if all((expected_etag, any((not live_validators,
                                any(value != expected_etag for value in live_validators))))):
        raise RuntimeError('source ETag differs from the expected benchmark identity')


def check_separated_fixture(requests):
    if not any((row['kind'] == 'source' and row.get('if_range') for row in requests)):
        raise RuntimeError('synthetic jump did not exercise an If-Range request')


def reader_error_details(page):
    try:
        phase = page.locator('html').get_attribute('data-reader-phase', timeout=2000)
        text = page.locator('.reader-error').all_text_contents(timeout=2000)
    except Exception:
        return None, []
    return phase, text


def measure(browser, reader_url, *, fixture, prefix, mode, stall_ms, target, timeout, trace_path,
            live_proxy=False, ocr_mismatch=False, pinned_revision=None, expected_etag=None, textless=False):
    context = browser.new_context(viewport={'width': 390, 'height': 844}, service_workers='block')
    page = context.new_page()
    page.set_default_timeout(timeout)
    page.add_init_script(MARKS)
    started = None
    requests = record_requests(page, lambda: round((time.monotonic() - started) * 1000, 2))
    errors, event_failures, live_validators = [], [], []
    page.on('pageerror', lambda error: errors.append(str(error)))
    state = None
    if fixture:
        state = install_fixture(page, reader_url, fixture, prefix, mode, stall_ms, ocr_mismatch)
        reader_url = pin_fixture_url(state['url'], pinned_revision) if pinned_revision else state['url']
    elif mode == 'stall':
        raise ValueError('stall mode is only supported for the offline fixture')
    elif live_proxy:
        install_live_proxy(page, reader_url, timeout, pinned_revision, live_validators, event_failures)

    def capture():
        nonlocal started
        started = time.monotonic()
        first = first_canvas(page, reader_url, timeout)
        source_at_first = source_at_canvas(requests, first, started)
        if first['count'] < target:
            raise RuntimeError(f"target page {target} exceeds {first['count']}")
        jump, details = measure_jump(page, target, timeout, textless)
        if fixture == 'ocr':
            check_ocr_fixture(state, target, details['text'], ocr_mismatch)
        canvas_pixels = canvas_digest(page, target)
        check_measurement(page, requests, fixture, errors, event_failures, expected_etag, live_validators)
        return measurement_result(first, source_at_first, jump, details, canvas_pixels, requests, state,
                                  live_validators)

    if mode == 'trace':
        context.tracing.start(screenshots=True, snapshots=True, sources=True)
    try:
        return capture()
    except Exception as error:
        phase, text = reader_error_details(page)
        raise RuntimeError(f'DjVu benchmark failed: {error}; phase={phase}; reader_errors={text}; page_errors={errors}; requests={snapshot_requests(requests)}') from error
    finally:
        if mode == 'trace':
            context.tracing.stop(path=str(trace_path))
        context.close()


def measurement_result(first, source_at_first, jump, details, canvas_pixels, requests, state, live_validators):
    return {'first':first,'source_at_first':source_at_first,'jump':jump,
            'operations':details['marks']['operations'],'target_text_sha256':hashlib.sha256(details['text'].encode()).hexdigest(),
            'target_canvas_sha256':canvas_pixels,
            'target_text_characters':len(details['text']),'diagnostics':details['diagnostics'],
            'js_heap_snapshot':details['heap'],'requests':snapshot_requests(requests),
            'fixture_source_bytes':len(state['raw']) if state else None,
            'live_source_validator_sha256':hashlib.sha256(live_validators[0].encode()).hexdigest()
              if live_validators and live_validators[0] else None}


def summarize(rows):
    values_by_key = {'first_canvas':[row['first']['marks']['firstCanvas'] for row in rows],
                     'jump_canvas':[row['jump']['ms'] for row in rows]}
    return {key:{'median_ms':round(statistics.median(values),2),'min_ms':round(min(values),2),
                 'max_ms':round(max(values),2),'samples':len(values)}
            for key, values in values_by_key.items()}


def parse_args():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--mode',choices=['normal','stall','trace'],default='normal')
    parser.add_argument('--root',type=Path,default=ROOT,help='Reader checkout under test')
    parser.add_argument('--fixture',choices=['long','separated','small','ocr'],default='long')
    parser.add_argument('--reader-url',help='live URL; omit for isolated offline fixture')
    parser.add_argument('--live-id',help='run local Reader against this live source ID with proxied original requests')
    parser.add_argument('--browser',choices=['chromium','firefox','webkit'],default='chromium')
    parser.add_argument('--iterations',type=int,default=3)
    parser.add_argument('--target',type=int,default=20)
    parser.add_argument('--stall-ms',type=int,default=1500,help='stall only the first synthetic source response')
    parser.add_argument('--timeout-ms',type=int,default=90000)
    parser.add_argument('--output',type=Path,required=True)
    parser.add_argument('--trace',type=Path,help='required only in trace mode; never compare its times with normal runs')
    parser.add_argument('--ocr-mismatch',action='store_true',help='use the mismatched OCR source hash fixture')
    parser.add_argument('--source-revision',help='already-pinned 40-hex dataset commit for a local fixture or live-ID run')
    parser.add_argument('--expected-etag',help='strong source ETag required for every local live-proxy range')
    parser.add_argument('--textless',action='store_true',help='allow no embedded text in a non-fixture source')
    args = parser.parse_args()
    validate_run_options(parser, args)
    validate_source_options(parser, args)
    return args


def validate_run_options(parser, args):
    if any((args.iterations<1, args.target<2, args.timeout_ms<1000, args.stall_ms<0)):
        parser.error('invalid iteration, target, timeout or stall')
    trace = args.mode == 'trace'
    if any((trace != bool(args.trace), all((trace, args.iterations != 1)))):
        parser.error('trace mode requires --trace and --iterations 1; other modes cannot use --trace')


def validate_source_options(parser, args):
    if all((args.reader_url, args.live_id)):
        parser.error('--reader-url and --live-id are mutually exclusive')
    live = live_source(args)
    if all((live, args.mode == 'stall')):
        parser.error('stall mode is for the offline fixture only')
    validate_fixture_options(parser, args, live)
    validate_source_pins(parser, args)
    if all((args.textless, not live)):
        parser.error('--textless is for live sources only')


def validate_fixture_options(parser, args, live):
    if args.live_id and not re.fullmatch(r'[a-z0-9]{13}', args.live_id):
        parser.error('live ID must have 13 lowercase alphanumeric characters')
    if all((args.ocr_mismatch, any((live, args.fixture != 'ocr')))):
        parser.error('--ocr-mismatch requires the offline OCR fixture')


def validate_source_pins(parser, args):
    if args.source_revision and (args.reader_url or not re.fullmatch(r'[0-9a-f]{40}',args.source_revision)):
        parser.error('--source-revision requires a local source and a 40-hex revision')
    if args.expected_etag and (not args.live_id or not re.fullmatch(r'"[^"\r\n]{1,250}"',args.expected_etag)):
        parser.error('--expected-etag requires --live-id and a quoted strong ETag')


def start_report(args, target_root):
    import subprocess
    revision=subprocess.run(['git','rev-parse','HEAD'],cwd=target_root,text=True,capture_output=True,check=False)
    dirty=subprocess.run(['git','status','--porcelain=v1','--untracked-files=all'],cwd=target_root,text=True,capture_output=True,check=False)
    live = live_source(args)
    report={'started_at':datetime.now(timezone.utc).isoformat(),'mode':args.mode,'browser':args.browser,
            'reader_root':str(target_root),
            'reader_head':pick(revision.returncode==0, revision.stdout.strip(), None),
            'reader_dirty':pick(dirty.returncode==0, bool(dirty.stdout), None),
            'viewport':{'width':390,'height':844},'fixture':pick(live, None, args.fixture),
            'cache_policy':pick(args.reader_url,
                           'fresh context each run; service workers blocked; live runs use no routed requests',
                           pick(args.live_id,
                                'fresh context each run; service workers blocked; local Reader with routed live original requests',
                                'fresh context each run; service workers blocked; fixture uses routed requests')),
            'stall_ms':pick(args.mode=='stall', args.stall_ms, None),'target':args.target,'runs':[]}
    report['ocr_mismatch']=args.ocr_mismatch
    report['pinned_revision']=bool(args.source_revision)
    report['textless_allowed']=args.textless
    update_if(args.reader_url, report,
              lambda: {'reader_url_sha256':hashlib.sha256(args.reader_url.encode()).hexdigest()})
    update_if(args.live_id, report,
              lambda: {'live_id_sha256':hashlib.sha256(args.live_id.encode()).hexdigest()})
    update_if(not live, report,
              lambda: {'fixture_source_sha256':fixture_report_hash(args.fixture)})
    return report


def main():
    args = parse_args()
    target_root = args.root.resolve()
    prefix = '/search' if '/search/static/' in (target_root / 'static/reader.html').read_text() else ''
    report = start_report(args, target_root)

    def run(origin):
        with sync_playwright() as p:
            browser=getattr(p,args.browser).launch(headless=True)
            report['browser_version']=browser.version
            try:
                for iteration in range(args.iterations):
                    target_url=args.reader_url or (origin+prefix+'/static/reader.html?id='+args.live_id+'&ext=djvu' if args.live_id else origin)
                    report['runs'].append(measure(browser,target_url,
                        fixture=None if args.reader_url or args.live_id else args.fixture,prefix=prefix,mode=args.mode,
                        stall_ms=args.stall_ms,target=args.target,timeout=args.timeout_ms,trace_path=args.trace,
                        live_proxy=bool(args.live_id),ocr_mismatch=args.ocr_mismatch,pinned_revision=args.source_revision,
                        expected_etag=args.expected_etag,textless=args.textless))
                    print(f'{args.mode} {args.browser} {iteration+1}/{args.iterations}: first={report["runs"][-1]["first"]["marks"]["firstCanvas"]:.1f}ms jump={report["runs"][-1]["jump"]["ms"]:.1f}ms',file=sys.stderr)
            finally:
                browser.close()
    if args.reader_url:
        run(None)
    else:
        with local_server(target_root,prefix) as origin: run(origin)
    report['summary']=summarize(report['runs'])
    args.output.write_text(json.dumps(report,ensure_ascii=False,indent=2)+'\n')
    print(json.dumps(report['summary'],ensure_ascii=False,indent=2))


if __name__=='__main__':
    main()
