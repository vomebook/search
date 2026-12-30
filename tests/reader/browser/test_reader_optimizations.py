"""Focused offline acceptance for Reader scheduling, retention and text reuse."""

import gzip
import hashlib
import json
import unittest
import urllib.parse

from tests.reader.browser import test_reader_refactor as fixtures


@unittest.skipIf(fixtures.support.sync_playwright is None, "Playwright is unavailable")
class ReaderOptimizationTests(unittest.TestCase):
    setUpClass = classmethod(fixtures.ReaderRefactorTest.setUpClass.__func__)
    tearDownClass = classmethod(fixtures.ReaderRefactorTest.tearDownClass.__func__)
    setUp = fixtures.ReaderRefactorTest.setUp
    tearDown = fixtures.ReaderRefactorTest.tearDown
    reader_url = fixtures.ReaderRefactorTest.reader_url
    serve = fixtures.ReaderRefactorTest.serve
    open = fixtures.ReaderRefactorTest.open
    search = fixtures.ReaderRefactorTest.search

    def expose(self):
        fixtures.expose_dom_search_tools(self.page)
        def instrument_chapters(route):
            response = route.fetch()
            needle = 'readerContext.chapterManifestCleanup = () => {'
            script = response.text()
            self.assertIn(needle, script)
            route.fulfill(response=response, body=script.replace(needle, '''
              window.__chapterStats = () => ({active: chapterScheduler.activeCount,
                pending: chapterScheduler.pendingCount, bytes: chapterBudget.used});
            ''' + needle))
        self.page.route('**/static/reader/formats/reader-chapter-format.mjs*', instrument_chapters)
        def instrument(route):
            response = route.fetch()
            script = response.text()
            route.fulfill(response=response, body=script + '''
               window.__chunkWindow = createPdfShellWindow;
                window.__snapshot = () => window.__domSearchTools.snapshot();
              window.__markerPage = () => pageAtMarker()?.dataset.page;
              window.__restoreText = top => restoreProgressState({scrollTop:top});
              window.__cancelNavigation = () => beginReaderNavigation();
              window.__headingTools = {set:setToc,sync:syncHeadingLocation,index:()=>navigationState.currentChapterIndex,
                hasCache:()=>!!headingLocationCache};
              window.__pdfTools = {trim: trimPdfSurfaces, pixels: pdfRetainedPixels, budget: pdfPixelBudget,
                prefetch: pdfManifestPrefetches, setPage: page => updateDocumentState({page})};
              window.__pdfRenderContext = readerContext;
              window.__startPdfProbe = () => {
                pdfTextContentCache.clear(); pdfTextContentCacheBytes = 0;
                pdfSearchTextCache.clear(); pdfSearchTextCacheBytes = 0;
                window.__extraction = {active:0, peak:0, calls:[], releases:[]};
                const page = number => ({getTextContent: async () => {
                  const state = __extraction;
                  state.calls.push(number); state.peak = Math.max(state.peak, ++state.active);
                  try {
                    if (number <= 2) await new Promise(resolve => state.releases.push(resolve));
                    else await new Promise(resolve => setTimeout(resolve, 10));
                    return {items:[{str:'needle page ' + number + ' needle'}], styles:{}};
                  } finally { state.active--; }
                }});
                pdfDocument = {numPages:30, getPage: async number => page(number)};
                window.__demandPdfProbe = () => loadPdfTextContent(100, page(100));
                window.__finishPdfProbe = () => __extraction.releases.splice(0).forEach(resolve => resolve());
                const generation = nextReaderGeneration('search');
                window.__pdfProbeTask = fullSearchPdfMatches('needle', generation);
                window.__pdfProbeTask.catch(() => {});
              };
              window.__pdfProbePage = offset => fullSearchSession.pageLoader(offset);
              window.__pdfProbeTotal = () => fullSearchSession.page.total;
              window.__cancelPdfProbe = () => {nextReaderGeneration('search'); fullSearchSession.page = {total:123};};
              window.__retryCancelledPageProbe = () => loadPdfTextContent(2, {
                getTextContent:async()=>({items:[{str:'fresh demand'}],styles:{}})});
              window.__query = async query => {
                fullSearchInput.value = query;
                await runFullSearch();
                return fullSearchSession.page?.total || 0;
              };
              window.__goChapter = index => navigationState.tocEntries[index-1].activate(beginReaderNavigation());
              window.__walkProbe = () => {
                const doc = (htmlFrame?.contentDocument?.body || content).ownerDocument;
                const native = doc.createTreeWalker.bind(doc);
                window.__visits = 0;
                doc.createTreeWalker = (...args) => {
                  const walker = native(...args);
                  // Full search uses element+text traversal for block boundaries.
                  // The optional speech adapter may attach concurrently and uses
                  // text-only traversal; don't attribute its work to the search.
                  if (args[1] === (NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT)) {
                    const next = walker.nextNode.bind(walker);
                    walker.nextNode = () => { __visits++; return next(); };
                  }
                  return walker;
                };
              };
            ''')
        self.page.route('**/static/reader.js*', instrument)

    def expose_progress(self):
        def instrument(route):
            response = route.fetch()
            route.fulfill(response=response, body=response.text() + '''
              window.__progressContext = readerContext;
              window.__progressCounts = {updates:0, percents:0};
              const originalProgressUpdate = updateProgressTools, originalPercent = readerProgressPercent;
              updateProgressTools = (...args) => { __progressCounts.updates++; return originalProgressUpdate(...args); };
              readerProgressPercent = (...args) => { __progressCounts.percents++; return originalPercent(...args); };
            ''')
        self.page.route('**/static/reader.js*', instrument)

    def test_progress_independent_updates_skip_unchanged_writes_and_accept_late_toc(self):
        self.expose_progress()
        self.serve('progress fixture\n' * 300)
        self.open(self.reader_url('txt'))
        result = self.page.evaluate('''() => {
          const c=__progressContext, counts=__progressCounts;
          c.updateProgressTools();
          const observer=new MutationObserver(()=>{});
          observer.observe(document.querySelector('#history-panel'),{subtree:true,attributes:true,childList:true,characterData:true});
          let writes=0;
          const descriptor=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value');
          Object.defineProperty(c.progressRange,'value',{configurable:true,
            get(){return descriptor.get.call(this)},set(value){writes++;descriptor.set.call(this,value)}});
          counts.updates=counts.percents=0;
          c.updateProgressTools();
          const unchanged={...counts,writes,mutations:observer.takeRecords().length};
          observer.disconnect();delete c.progressRange.value;
          c.viewport.scrollTop=200;c.updateReadingProgressSummary();
          const summary=c.readingProgressSummary.querySelector('.reader-progress-summary-value').textContent,
            expected=c.readerProgressPercent().toFixed(1)+'%';
          c.updateProgressTools();
          const shared=c.progressPercent.textContent===expected && c.progressRange.getAttribute('aria-valuetext')===expected;
          c.setToc([{label:'Group',group:true},{label:'First',activate:()=>true},{label:'Last',activate:()=>true}]);
          c.updateNavigationState({currentChapterIndex:1});c.updateProgressTools();
          const late={parent:c.progressTools.parentElement.id,summaryHidden:c.readingProgressSummary.hidden,
            prevDisabled:c.chapterPrev.disabled,nextDisabled:c.chapterNext.disabled,visible:!c.chapterNext.hidden};
          c.previousProgressState={scrollTop:200};c.updateProgressTools();
          const undoVisible=!c.progressUndo.hidden;
          c.setToc([]);c.updateProgressTools();
          return {unchanged,summary,expected,shared,late,undoVisible,
            reset:c.progressTools.parentElement.id==='toc-panel' && !c.readingProgressSummary.hidden && c.chapterNext.hidden};
        }''')
        self.assertEqual(result['unchanged'], dict(updates=1, percents=1, writes=0, mutations=0))
        self.assertEqual(result['summary'], result['expected'])
        self.assertTrue(result['shared'] and result['undoVisible'] and result['reset'], result)
        self.assertEqual(result['late'], dict(parent='history-panel', summaryHidden=True,
                                             prevDisabled=True, nextDisabled=False, visible=True))

    def test_marker_frame_publishes_once_and_standalone_sync_still_updates(self):
        self.expose_progress()
        self.serve('marker fixture')
        self.open(self.reader_url('txt'))
        result = self.page.evaluate('''() => {
          const c=__progressContext, counts=__progressCounts, raf=window.requestAnimationFrame;
          if(c.markerFrame) cancelAnimationFrame(c.markerFrame);c.markerFrame=0;
          const original={pageAtMarker:c.pageAtMarker,refresh:c.refreshNearbyPdfPages,
            heading:c.syncHeadingLocation,save:c.scheduleSave};
          let next=2,callback,saves=0;
          c.pageAtMarker=()=>({dataset:{page:String(next)}});
          c.refreshNearbyPdfPages=()=>{};c.syncHeadingLocation=()=>{};c.scheduleSave=()=>{saves++};
          window.requestAnimationFrame=fn=>{callback=fn;return 123};
          function frame(){counts.updates=counts.percents=0;c.scheduleMarkerSync();c.scheduleMarkerSync();callback();
            return {...counts,page:c.documentState.page};}
          try {
            c.pageNavigationLockUntil=0;
            const changed=frame(),same=frame();
            next=3;c.pageNavigationLockUntil=Infinity;const locked=frame();
            c.pageNavigationLockUntil=0;counts.updates=counts.percents=0;c.syncCurrentPageFromMarker();
            const standalone={...counts,page:c.documentState.page};
            counts.updates=counts.percents=0;c.syncCurrentPageFromMarker();const standaloneSame={...counts};
            next=0;const missing=frame();
            next=4;c.refreshNearbyPdfPages=()=>{throw Error('fixture refresh failure')};
            let failure;try{frame()}catch(error){failure=error.message}
            const failed={...counts,page:c.documentState.page,failure};
            c.refreshNearbyPdfPages=()=>{};c.progressSeeking=true;const seeking=frame();c.progressSeeking=false;
            return {changed,same,locked,standalone,standaloneSame,missing,failed,seeking,saves};
          } finally {
            window.requestAnimationFrame=raf;c.pageAtMarker=original.pageAtMarker;
            c.refreshNearbyPdfPages=original.refresh;c.syncHeadingLocation=original.heading;c.scheduleSave=original.save;
            c.pageNavigationLockUntil=0;c.progressSeeking=false;
          }
        }''')
        for name, page in [('changed', 2), ('same', 2), ('locked', 2), ('standalone', 3), ('missing', 3)]:
            self.assertEqual(result[name], dict(updates=1, percents=1, page=page), name)
        self.assertEqual(result['standaloneSame'], dict(updates=0, percents=0))
        self.assertEqual(result['failed'], dict(updates=1, percents=1, page=4, failure='fixture refresh failure'))
        self.assertEqual(result['seeking'], dict(updates=1, percents=0, page=4))
        self.assertEqual(result['saves'], 5)

    def test_marker_lookup_reuses_live_page_collection(self):
        self.expose_progress()
        self.serve('marker fixture')
        self.open(self.reader_url('txt'))
        result = self.page.evaluate('''() => {
          const c=__progressContext, root=c.content;
          root.replaceChildren();
          const queries=root.querySelectorAll, collections=root.getElementsByClassName;
          let pageQueries=0, pageCollections=0;
          root.querySelectorAll=function(selector){if(selector==='.reader-page')pageQueries++;return queries.call(this,selector)};
          root.getElementsByClassName=function(names){if(names==='reader-page')pageCollections++;return collections.call(this,names)};
          const selected=()=>Number(c.pageAtMarker()?.dataset.page || 0);
          const addPage=page=>{
            const shell=document.createElement('section');shell.className='reader-page';shell.dataset.page=page;
            shell.style.cssText='height:900px;min-height:0';root.append(shell);return shell;
          };
          try {
            const empty=selected(), first=addPage(1), second=addPage(2);
            c.viewport.scrollTop=c.readerPageScrollTop(second)+100;
            const picks=Array.from({length:20},selected);
            const last=addPage(3);
            c.viewport.scrollTop=c.readerPageScrollTop(last)+100;
            const appended=selected();
            last.classList.remove('reader-page');
            const reclassified=selected();
            root.replaceChildren();
            addPage(4);
            const replaced=selected();
            return {empty,picks,appended,reclassified,replaced,pageQueries,pageCollections};
          } finally {
            root.querySelectorAll=queries;root.getElementsByClassName=collections;
          }
        }''')
        self.assertEqual(result, dict(empty=0,picks=[2]*20,appended=3,reclassified=2,replaced=4,
                                      pageQueries=0,pageCollections=1))

    def test_marker_scroll_tracks_dynamic_pages_and_pdf_bottom(self):
        self.expose_progress()
        self.serve('scroll fixture')
        self.open(self.reader_url('txt'))
        self.page.evaluate('''() => {
          const c=__progressContext;c.content.replaceChildren();c.capability={...c.capability,mode:'pdf'};
          c.updateDocumentState({page:1,pageCount:3});c.pageNavigationLockUntil=0;
          for(let page=1;page<=3;page++){
            const shell=document.createElement('section');shell.className='reader-page';shell.dataset.page=page;
            shell.dataset.renderState='rendered';shell.style.cssText='height:900px;min-height:0';c.content.append(shell);
          }
          c.setToc([{label:'First · 第 1 页',page:1,activate:()=>true},{label:'Third · 第 3 页',page:3,activate:()=>true}]);
          const shell=c.content.children[1];c.viewport.scrollTop=c.readerPageScrollTop(shell)+100;
          c.viewport.dispatchEvent(new Event('scroll'));
        }''')
        self.page.wait_for_function("()=>__progressContext.documentState.page===2")
        self.page.evaluate('''() => {
          const c=__progressContext,shell=document.createElement('section');shell.className='reader-page';shell.dataset.page=4;
          shell.dataset.renderState='rendered';shell.style.cssText='height:100px;min-height:0';c.content.append(shell);
          c.updateDocumentState({pageCount:4});c.viewport.scrollTop=c.viewport.scrollHeight;
          c.viewport.dispatchEvent(new Event('scroll'));
        }''')
        self.page.wait_for_function("()=>__progressContext.documentState.page===4")
        result=self.page.evaluate('''() => {
          const c=__progressContext,entry=c.captureProgressEntry();
          return {page:entry.page,count:entry.pageCount,chapter:c.navigationState.currentChapterIndex,
            percent:c.progressPercent.textContent,input:c.pageInput.value,offset:entry.pageOffset};
        }''')
        self.assertEqual((result['page'],result['count'],result['chapter']), (4,4,1))
        self.assertEqual((result['percent'],result['input']), ('100.0%','4'))
        self.assertGreaterEqual(result['offset'],0)

    def test_immediate_pdf_progress_capture_respects_jump_then_manual_scroll(self):
        self.expose_progress()
        self.serve('progress fixture')
        self.open(self.reader_url('txt'))
        result = self.page.evaluate('''async () => {
          const c = __progressContext, viewport = c.viewport;
          c.content.replaceChildren();
          c.capability = {...c.capability, mode:'pdf'};
          c.updateDocumentState({page:1, pageCount:3});
          c.renderPdfInBackground = () => null;
          for (const [i, height] of [2400, 40, 2400].entries()) {
            const shell = document.createElement('section');
            shell.className = 'reader-page';
            shell.dataset.page = String(i + 1);
            shell.dataset.renderState = 'rendered';
            shell.style.cssText = `height:${height}px;min-height:0`;
            c.content.append(shell);
          }
          // The ribbon can point to page 3 immediately after a deliberate jump
          // to short page 2. The programmatic scroll event is not manual input.
          const pagehide = new Event('pagehide');
          const jumped = await c.goToPage(2);
          viewport.dispatchEvent(new Event('scroll'));
          const marker = Number(c.pageAtMarker()?.dataset.page);
          const explicit = [c.captureProgressEntry().page, c.captureProgressEntry(pagehide).page];
          const move = () => {
            viewport.dispatchEvent(new WheelEvent('wheel', {deltaY:150}));
            viewport.scrollTop = c.readerPageScrollTop(c.content.lastElementChild) + 150;
          };
          move();
          const pagehideEntry = c.captureProgressEntry(pagehide);
          const published = c.documentState.page;
          const closeEntry = c.captureProgressEntry();
          return {jumped, marker, explicit, published, hidden:pagehideEntry.page,
            hiddenOffset:pagehideEntry.pageOffset, close:closeEntry.page, closeOffset:closeEntry.pageOffset};
        }''')
        self.assertEqual(result, dict(jumped=True, marker=3, explicit=[2, 2], published=2,
                                      hidden=3, hiddenOffset=150, close=3, closeOffset=150))

    def test_pdf_scroll_reconciliation_bounds_geometry_reads(self):
        self.expose()
        self.serve('visible render fixture')
        self.open(self.reader_url('txt'))
        runs = self.page.evaluate('''() => {
          const c=__pdfRenderContext, root=c.content, viewport=c.viewport;
          const raf=window.requestAnimationFrame, render=c.renderPdfInBackground, bounds=viewport.getBoundingClientRect;
          const originalCapability=c.capability, originalMode=root.dataset.mode;
          let view, frame, reads=0, calls=[];
          const makePage=page=>{
            const node=document.createElement('section');
            node.className='reader-page';node.dataset.page=String(page);
            node.style.height=(160+(page%5)*75)+'px';
            const rect=node.getBoundingClientRect.bind(node);
            node.getBoundingClientRect=()=>{reads++;return rect()};
            return node;
          };
          function run(force) {
            reads=0;calls=[];frame=null;
            c.scheduleVisiblePdfRenderReconciliation(force);
            if (!frame) throw Error('No reconciliation scheduled');
            frame();
            return {reads,calls};
          }
          try {
            window.requestAnimationFrame=fn=>{frame=fn;return 1};
            viewport.getBoundingClientRect=()=>view;
            c.renderPdfInBackground=(shell,force,priority)=>calls.push([Number(shell.dataset.page),force,priority]);
            return ['pdf','image-pages'].map(mode=>{
              c.capability={...originalCapability,mode};root.dataset.mode=mode;
              const pages=Array.from({length:256},(_,i)=>makePage(i+1));
              const chunks=[0,128].map(start=>{
                const chunk=document.createElement('div');chunk.className='reader-pdf-chunk';
                chunk.append(...pages.slice(start,start+128));return chunk;
              });
              root.replaceChildren(...chunks);
              const page=n=>pages[n-1];
              page(130).dataset.renderState='rendered';page(131)._backgroundRender=Promise.resolve();
              page(132).dataset.renderFailed='1';page(133)._pdfRenderNeedsRequeue=true;
              view={top:page(128).getBoundingClientRect().bottom,bottom:page(134).getBoundingClientRect().top};
              const release=run(false), cleared=!page(133)._pdfRenderNeedsRequeue;
              const forced=run(true);
              view.top=page(129).getBoundingClientRect().top+50;
              const partial=run(true);
              const replacement=makePage(600);root.replaceChildren(replacement);
              view={top:replacement.getBoundingClientRect().top-1,bottom:replacement.getBoundingClientRect().bottom+1};
              const replaced=run(true);
              root.replaceChildren();const empty=run(true);
              return {mode,release,cleared,forced,partial,replaced,empty};
            });
          } finally {
            window.requestAnimationFrame=raf;c.renderPdfInBackground=render;viewport.getBoundingClientRect=bounds;
            c.capability=originalCapability;root.dataset.mode=originalMode;
          }
        }''')
        for run in runs:
            with self.subTest(mode=run['mode']):
                self.assertTrue(run['cleared'])
                self.assertEqual(run['release']['calls'], [[133, False, 3]])
                self.assertEqual(run['forced']['calls'], [[129, False, 3], [133, False, 3]])
                self.assertEqual(run['partial']['calls'], [[129, False, 2], [133, False, 3]])
                self.assertEqual(run['replaced']['calls'], [[600, False, 3]])
                self.assertEqual(run['empty'], {'reads': 0, 'calls': []})
                for key in ('release', 'forced', 'partial'):
                    self.assertLessEqual(run[key]['reads'], 18, run)

    def test_pdf_zoom_rerender_reads_priority_once_per_nearby_shell(self):
        self.expose()
        self.serve('zoom priority fixture')
        self.open(self.reader_url('txt'))
        result=self.page.evaluate('''()=>{
          const c=__pdfRenderContext;
          const keys=[2,1,3,3,2,0,1,3,0,2,3,2], markerIndex=7, pendingIndex=11;
          const shells=keys.map((priority,index)=>{
            const shell=document.createElement('section');shell.className='reader-page';
            shell.dataset.page=String(index);
            shell.getBoundingClientRect=()=>index===10?{top:innerHeight+1400,bottom:innerHeight+1600}:{top:0,bottom:200};
            return shell;
          });
          c.content.replaceChildren(...shells); shells[pendingIndex]._renderPromise=Promise.resolve();
          let reads=0; const order=[];
          c.pageAtMarker=()=>shells[markerIndex];
          c.pdfPagePriority=shell=>{reads++;return keys[Number(shell.dataset.page)]};
          c.renderPdfInBackground=(shell,force)=>order.push([Number(shell.dataset.page),force]);
          c.rerenderVisiblePdfPages();
          return {order,reads,pending:shells[pendingIndex].dataset.pendingRerender};
        }''')
        self.assertEqual(result['order'],[[i,True] for i in (7,2,3,0,4,9,1,6,5,8)])
        self.assertEqual(result['pending'],'1')
        self.assertEqual(result['reads'],10)

    def test_speculative_render_does_not_preemptively_evict_completed_neighbor(self):
        self.expose()
        self.serve('render priority fixture')
        self.open(self.reader_url('txt'))
        result=self.page.evaluate('''async()=>{
          const c=__pdfRenderContext, root=c.content;root.replaceChildren();
          const shell=document.createElement('section');shell.className='reader-page';
          shell.dataset.page='50';shell.style.height='800px';root.append(shell);
          const originals={pdf:c.pdfDocument,mode:c.capability,priority:c.pdfPagePriority,
            trim:c.trimPdfSurfaces,text:c.renderPdfText,track:c.trackReaderResource,
            can:c.trimPdfCanvases,acquire:c.acquirePdfRenderSlot,release:c.releasePdfRenderSlot};
          let trims=0,done;
          try {
            c.capability={...c.capability,mode:'pdf'};c.pdfPagePriority=()=>1;
            c.trimPdfSurfaces=()=>{trims++};c.renderPdfText=async()=>{};c.trackReaderResource=()=>()=>{};
            c.trimPdfCanvases=()=>{};c.acquirePdfRenderSlot=async()=>{};c.releasePdfRenderSlot=()=>{};
            c.pdfDocument={getPage:async()=>({getViewport:()=>({width:100,height:100}),
              render:()=>({promise:new Promise(resolve=>done=resolve),cancel:()=>done()})})};
            const task=c.renderPdfShell(shell,false,1);
            await new Promise(resolve=>setTimeout(resolve,0));
            const speculative=trims;shell._renderCancel();done();await task.catch(()=>{});
            shell.dataset.renderState='idle';c.pdfPagePriority=()=>3;
            const demand=c.renderPdfShell(shell,false,3);
            await new Promise(resolve=>setTimeout(resolve,0));const foreground=trims;done();await demand;
            return {speculative,foreground};
          } finally {c.pdfDocument=originals.pdf;c.capability=originals.mode;c.pdfPagePriority=originals.priority;
            c.trimPdfSurfaces=originals.trim;c.renderPdfText=originals.text;c.trackReaderResource=originals.track;
            c.trimPdfCanvases=originals.can;c.acquirePdfRenderSlot=originals.acquire;c.releasePdfRenderSlot=originals.release;}
        }''')
        self.assertEqual(result,{'speculative':0,'foreground':1})

    def test_pdf_preallocation_reclaims_offscreen_before_new_backing_store(self):
        self.expose()
        self.serve('preallocation fixture')
        self.open(self.reader_url('txt'))
        result=self.page.evaluate('''() => {
          const root=document.querySelector('#content');root.replaceChildren();
          __pdfTools.setPage(1);
          const make=(page,pixels)=>{const shell=document.createElement('div');
            shell.className='reader-page';shell.dataset.page=page;shell.dataset.renderState='rendered';
            shell.style.height='1400px';const canvas=document.createElement('canvas');
            canvas.className='ready';canvas.width=3000;canvas.height=pixels ? 2000 : 0;
            canvas.getContext('2d').fillRect(0,0,pixels,1);shell.append(canvas);root.append(shell);return shell;};
          const current=make(1,6000000),old=make(2,6000000),target=make(3,0);
          target.dataset.renderState='rendering';
          const incoming=__pdfTools.budget();
          __pdfTools.trim(target,incoming);
          const before={current:current.querySelector('canvas').width,old:old.querySelector('canvas').width,
            resident:__pdfTools.pixels(),budget:__pdfTools.budget()};
          target.querySelector('canvas').width=3000;target.querySelector('canvas').height=2000;
          return {...before,after:__pdfTools.pixels(),oldState:old.dataset.renderState};
        }''')
        self.assertEqual(result['current'],3000,result)
        self.assertEqual(result['old'],0,result)
        self.assertEqual(result['resident'],6000000,result)
        self.assertEqual(result['after'],12000000,result)
        self.assertEqual(result['oldState'],'idle',result)

    def test_pdf_pixel_budget_releases_prefetch_and_protects_selection(self):
        self.expose()
        self.serve('pixel budget fixture')
        self.open(self.reader_url('txt'))
        for width in (1100, 390):
            self.page.set_viewport_size(dict(width=width, height=800))
            result = self.page.evaluate('''() => {
              const root = document.querySelector('#content'); root.replaceChildren();
              __pdfTools.setPage(1);
              for (let page=1; page<=8; page++) {
                const shell=document.createElement('div'); shell.className='reader-page';
                shell.style.height='1200px';
                shell.dataset.page=page; shell.dataset.renderState='rendered';
                const canvas=document.createElement('canvas'); canvas.className='ready';
                canvas.width=2400; canvas.height=3400;
                const text=document.createElement('div'); text.className='reader-pdf-text'; text.textContent='page '+page;
                shell.append(canvas,text); root.append(shell);
                if (page >= 5) {
                  const image=new Image(); image.className='ready';
                  Object.defineProperties(image, {naturalWidth:{value:2400},naturalHeight:{value:3400}});
                  image.src='data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';
                  canvas.replaceWith(image);
                }
              }
              const selected=root.children[1]; const range=document.createRange();
              range.selectNodeContents(selected.querySelector('.reader-pdf-text'));
              getSelection().removeAllRanges(); getSelection().addRange(range);
              const prefetched=new Image();
              Object.defineProperties(prefetched, {naturalWidth:{value:2400},naturalHeight:{value:3400}});
              prefetched.src='data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';
              __pdfTools.prefetch.set('fixture', {image:prefetched, url:'fixture'});
              __pdfTools.trim(root.firstChild);
              const nearestRetained=!!root.children[2].querySelector('canvas.ready');
              const protectedSelection=selected.querySelector('canvas').width===2400 && getSelection().getRangeAt(0).toString()==='page 2';
              const prefetchedReleased=!prefetched.hasAttribute('src') && __pdfTools.prefetch.size===0;
              getSelection().removeAllRanges(); __pdfTools.trim(root.firstChild);
              return {protectedSelection,prefetchedReleased,nearestRetained,pixels:__pdfTools.pixels(),budget:__pdfTools.budget(),
                retained:root.firstChild.querySelector('canvas').width,
                released:[...root.children].filter(shell=>!shell.querySelector('canvas.ready, img')).length};
            }''')
            self.assertTrue(result['protectedSelection'] and result['prefetchedReleased'], result)
            self.assertLessEqual(result['pixels'], result['budget'])
            self.assertEqual(result['retained'], 2400)
            self.assertGreaterEqual(result['released'], 5)

    def test_mobile_large_page_pdf_keeps_nearby_canvases_at_display_resolution(self):
        self.context.close()
        self.context = self.browser.new_context(viewport=dict(width=390,height=844),device_scale_factor=3)
        self.page = self.context.new_page()
        self.page.add_init_script("Object.defineProperty(navigator,'deviceMemory',{value:2});window.__renderedPages=[];")
        engine = '''export const GlobalWorkerOptions={};export class PDFWorker {promise=Promise.resolve();destroy(){}}
          export function getDocument(){return {promise:Promise.resolve({numPages:40,getOutline:async()=>null,
            getPage:async number=>({getViewport:({scale})=>({width:1274*scale,height:1828*scale}),
              getTextContent:async()=>({items:[],styles:{}}),render:({canvasContext})=>{
                __renderedPages.push(number);canvasContext.fillStyle='white';canvasContext.fillRect(0,0,4000,6000);
                return {promise:Promise.resolve(),cancel(){}};}})}),destroy(){}};}'''
        self.page.route('**/static/vendor/pdf.min.*.mjs',lambda route:route.fulfill(content_type='text/javascript',body=engine))
        self.serve(b'pdf','application/pdf')
        self.open(self.reader_url('pdf'))
        self.page.wait_for_function('() => !!document.querySelector(".reader-page[data-page=\\"4\\"] canvas.ready")')
        self.page.wait_for_timeout(150)
        data = self.page.locator('.reader-page[data-page="1"]').evaluate('''shell=>{
          const canvas=shell.querySelector('canvas');return {css:shell.clientWidth,backing:canvas.width,
            dpr:devicePixelRatio,area:canvas.width*canvas.height,
            next:[2,3,4].map(page=>!!document.querySelector('.reader-page[data-page="'+page+'"] canvas.ready'))};}''')
        self.assertEqual(data['dpr'],3,data)
        self.assertLessEqual(abs(data['backing']-data['css']*data['dpr']),1,data)
        self.assertLessEqual(data['area'],4_000_000,data)
        self.assertTrue(all(data['next']),data)
        self.page.evaluate('''()=>{const shell=document.querySelector('.reader-page[data-page="3"]'),v=document.querySelector('#viewport');
          window.__thirdCount=__renderedPages.filter(page=>page===3).length;v.scrollTop+=shell.getBoundingClientRect().top-v.getBoundingClientRect().top;}''')
        self.page.wait_for_timeout(150)
        self.assertEqual(self.page.evaluate('__renderedPages.filter(page=>page===3).length'),self.page.evaluate('__thirdCount'))
        self.page.evaluate('''()=>{const shell=document.querySelector('.reader-page[data-page="4"]'),canvas=shell.querySelector('canvas');
          canvas.width=canvas.height=0;canvas.classList.remove('ready');shell.dataset.renderState='idle';
          document.querySelector('#viewport').scrollTop+=20;}''')
        self.page.wait_for_function('() => !!document.querySelector(".reader-page[data-page=\\"4\\"] canvas.ready")')

    def test_long_txt_blocks_preserve_exact_text_cross_block_hits_and_selection(self):
        self.expose()
        text=('ordinary line\n'*2400)+'needle\n'+('tail line\n'*6000)+'needle\n'
        self.serve(text)
        self.open(self.reader_url('txt'))
        self.assertEqual(self.page.locator('.reader-text').text_content(),text)
        self.assertGreater(self.page.locator('.reader-text-block').count(),2)
        self.assertEqual(self.page.evaluate('__query("needle")'),2)
        self.search('needle')
        self.page.locator('.full-search-result').last.click()
        self.assertEqual(self.page.locator('mark.full-search-highlight').text_content(),'needle')
        self.assertEqual(self.page.locator('.reader-text').text_content(),text)
        self.assertEqual(self.page.locator('.reader-text').evaluate('''root=>{const range=document.createRange();range.selectNodeContents(root);
          getSelection().removeAllRanges();getSelection().addRange(range);return range.toString();}'''),text)

    def test_pdf_parallel_search_reserves_demand_slot_and_cancels_stale_totals(self):
        self.expose()
        self.serve('search scheduling fixture')
        self.open(self.reader_url('txt'))
        self.page.evaluate('__startPdfProbe()')
        self.page.wait_for_function('() => __extraction.calls.length === 2')
        self.page.evaluate('__demandPdfProbe()')
        self.assertEqual(self.page.evaluate('__extraction.calls'), [1, 2, 100])
        self.assertEqual(self.page.evaluate('__extraction.peak'), 3)
        self.page.evaluate('__finishPdfProbe()')
        first = self.page.evaluate('__pdfProbeTask')
        self.assertEqual(self.page.evaluate('__pdfProbeTotal()'), 60)
        self.assertEqual([hit['location'] for hit in first], [f'第 {page} 页' for page in range(1, 26) for _ in range(2)])
        tail = self.page.evaluate('__pdfProbePage(50)')
        self.assertEqual(tail['total'], 60)
        self.assertEqual([hit['location'] for hit in tail['results']], [f'第 {page} 页' for page in range(26, 31) for _ in range(2)])
        self.assertLessEqual(self.page.evaluate('__extraction.peak'), 3)
        self.page.evaluate('__startPdfProbe()')
        self.page.wait_for_function('() => __extraction.calls.length === 2')
        self.page.evaluate('__cancelPdfProbe(); __finishPdfProbe()')
        self.assertEqual(self.page.evaluate('__pdfProbeTask'), [])
        self.assertEqual(self.page.evaluate('__pdfProbeTotal()'), 123)
        self.assertEqual(self.page.evaluate('__extraction.calls'), [1, 2])


    def test_native_pdf_deep_search_uses_bounded_checkpoints_and_safe_fallback(self):
        self.expose()
        self.serve('checkpoint fixture')
        self.open(self.reader_url('txt'))
        result = self.page.evaluate('''async () => {
          const {createReaderPdfSearch}=await import(new URL('reader/pdf/reader-pdf-search.mjs',location.href));
          const original=RegExp.prototype[Symbol.matchAll], query='needle';
          const pages=['😀Needle '.repeat(15000),'prefix needle suffix'];
          const scan={visits:0,reads:[],waits:0,current:true,groups:null};
          const context={pdfDocument:{numPages:pages.length},readerRuntime:{currentGeneration:()=>1},
            normalizePdfSearchText:s=>s,fullSearchEscape:s=>s,
            fullSearchPageOffset:(total,offset,size)=>Math.max(0,Math.min(Math.floor((total-1)/size),Math.floor(offset/size)))*size,
            loadPdfSearchText:async (_pdf,page)=>{scan.reads.push(page);return pages[page-1]},
            isReaderGenerationCurrent:()=>scan.current,waitForReader:async()=>{scan.waits++},
            fullSearchSnippet:(text,index,length)=>({text:text.slice(Math.max(0,index-72),index+length+88),
              matchStart:index-Math.max(0,index-72),matchLength:length}),
            goToPage:(page)=>page,highlightPdfText:()=>{},content:{querySelector:()=>null}};
          const api=createReaderPdfSearch(context);
          context.makePdfSearchPageLoader=api.makePdfSearchPageLoader;
          context.publishPdfSearchProgress=(generation,groups,total,pattern,first)=>{
            scan.groups=groups;context.loader=api.makePdfSearchPageLoader(groups,total,pattern,first);return true;
          };
          context.fullSearchSession={page:{results:[]}};
          await api.fullSearchPdfMatches(query,1);
          const currentLoader=context.loader;
          const sparse=[];
          for (let page=0;page<25;page++) pages.push('x'.repeat(59000)+'y'.repeat(41000));
          pages.push('x'.repeat(300000));
          const budgetContext={...context,pdfDocument:{numPages:26},
            loadPdfSearchText:async (_pdf,page)=>pages[page+1]};
          const budgetApi=createReaderPdfSearch(budgetContext);
          budgetContext.makePdfSearchPageLoader=budgetApi.makePdfSearchPageLoader;
          budgetContext.fullSearchSession={page:{results:[]}};
          budgetContext.publishPdfSearchProgress=(generation,groups,total,pattern,first)=>{
            sparse.push(groups.slice());budgetContext.loader=budgetApi.makePdfSearchPageLoader(groups,total,pattern,first);return true;
          };
          await budgetApi.fullSearchPdfMatches('x',1);
          const groups=sparse.at(-1), marked=groups.filter(group=>group.checkpoints?.length);
          const budget={bytes:marked.reduce((sum,group)=>sum+group.checkpointText.length*2,0),
            count:marked.reduce((sum,group)=>sum+group.checkpoints.length,0),marked:marked.length,
            lastIsFallback:!groups.at(-1).checkpoints};
          function track() {
            scan.visits=0;
            RegExp.prototype[Symbol.matchAll]=function(text) {
              const iterator=original.call(this,text);
              return {[Symbol.iterator](){return this},next(){scan.visits++;return iterator.next()}};
            };
          }
          try {
            track(); const deep=await currentLoader(10000);const accelerated=scan.visits;
            const expectedStart=10000*'😀Needle '.length+2;
            const snippet=deep.results[0].snippet;
            pages[0]='x '+pages[0];track();const changed=await currentLoader(10000);const fallback=scan.visits;
            const changedSnippet=changed.results[0].snippet;
            pages[0]=pages[0].slice(2);
            let waitStarted,releaseWait;
            const waiting=new Promise(resolve=>waitStarted=resolve);
            context.waitForReader=()=>new Promise(resolve=>{releaseWait=resolve;waitStarted()});
            const pending=currentLoader(10000).then(()=>'completed',error=>error.name);
            await waiting;scan.current=false;releaseWait();const cancelled=await pending;
            return {total:deep.total,offset:deep.offset,length:deep.results.length,accelerated,fallback,
              match:snippet.text.slice(snippet.matchStart,snippet.matchStart+snippet.matchLength),
              prefix:snippet.text.slice(0,snippet.matchStart),
              expectedPrefix:pages[0].slice(expectedStart-72,expectedStart),
              changedMatch:changedSnippet.text.slice(changedSnippet.matchStart,changedSnippet.matchStart+changedSnippet.matchLength),
              checkpoints:scan.groups[0].checkpoints.length,retainedBytes:scan.groups[0].checkpointText.length*2,cancelled,budget};
          } finally {RegExp.prototype[Symbol.matchAll]=original}
        }''')
        self.assertEqual((result['total'], result['offset'], result['length']), (15001, 10000, 50))
        self.assertLess(result['accelerated'], 2048)
        self.assertGreater(result['fallback'], 10000)
        self.assertEqual(result['match'], 'Needle')
        self.assertEqual(result['prefix'], result['expectedPrefix'])
        self.assertEqual(result['changedMatch'], 'Needle')
        self.assertGreater(result['checkpoints'], 0)
        self.assertLessEqual(result['retainedBytes'], 512 * 1024)
        self.assertEqual(result['cancelled'], 'AbortError')
        self.assertLessEqual(result['budget']['bytes'], 4 * 1024 * 1024)
        self.assertLessEqual(result['budget']['count'], 4096)
        self.assertLess(result['budget']['marked'], 25)
        self.assertTrue(result['budget']['lastIsFallback'])

    def test_native_pdf_deep_hit_scrolls_and_cross_page_drag_keeps_marked_text(self):
        self.expose()
        # Keep the selected hit far below the page top and past the initial
        # 100-hit paint budget. The following page starts with the same word.
        items = [dict(str='needle', transform=[12, 0, 0, 12, 40 + (i % 8) * 60, 950 - (i // 8) * 60],
                      width=36, height=12, fontName='f', hasEOL=True) for i in range(102)]
        module = fixtures.support.PDF_MODULE.replace('numPages: 30', 'numPages: 2').replace(
            'return { width: 600 * scale, height: 800 * scale };',
            'return { width: 600 * scale, height: 1000 * scale, scale, transform: [scale,0,0,-scale,0,1000*scale], '
            'convertToViewportPoint:(x,y)=>[x*scale,(1000-y)*scale] };').replace(
            "{ items: [{ str: 'Accessible PDF text', hasEOL: false }] }", json.dumps({'items': items}))
        self.page.route('**/static/vendor/pdf.min.*.mjs', lambda route: route.fulfill(
            content_type='text/javascript', body=module))
        self.open(self.reader_url('pdf'))
        self.search('needle')
        field = self.page.locator('#full-search-page')
        field.fill('3')
        field.dispatch_event('change')
        first = self.page.locator('.full-search-result').first
        self.page.wait_for_function("() => document.querySelector('.full-search-rank')?.textContent === '101.'")
        first.click()
        self.page.locator('#history-panel').wait_for(state='hidden')
        mark = self.page.locator('.reader-page[data-page="1"] mark.full-search-highlight')
        self.assertEqual(mark.count(), 1)
        self.assertEqual(mark.text_content(), 'needle')
        self.assertTrue(mark.evaluate('''mark => {
          const runs = [...mark.closest('.reader-pdf-text').querySelectorAll('.reader-pdf-text-run')];
          const viewport = document.querySelector('#viewport').getBoundingClientRect();
          const rect = mark.getBoundingClientRect();
          return runs[100].contains(mark) && rect.top >= viewport.top && rect.bottom <= viewport.bottom;
        }'''))
        self.page.locator('.reader-page[data-page="2"] .reader-pdf-text-run').first.wait_for(state='attached')
        drag = self.page.evaluate('''() => {
          const c = __pdfRenderContext, selection = document.getSelection();
          const layers = document.querySelectorAll('.reader-pdf-text');
          const anchor = layers[1].querySelector('.reader-pdf-text-run').firstChild;
          const target = layers[0].querySelector('mark').parentElement;
          const bounds = target.getBoundingClientRect();
          selection.setBaseAndExtent(anchor, 6, anchor, 5);
          c.correctPdfCrossPageSelection(bounds.left + 1, (bounds.top + bounds.bottom) / 2,
            {anchorNode: anchor, anchorOffset: 6});
          return {insideMark: target.querySelector('mark').contains(selection.focusNode),
            text: selection.toString(), original: layers[0].textContent};
        }''')
        self.assertTrue(drag['insideMark'])
        self.assertTrue(drag['text'].startswith('needle'))
        self.assertEqual(drag['text'].count('needle'), 3)
        self.assertEqual(drag['original'], 'needle\n' * 102)
        fixtures.support.open_reader_panel(self.page)
        self.page.locator('#full-search-input').fill('other')
        self.page.locator('#full-search-toggle').click()
        self.assertEqual(self.page.locator('.reader-pdf-text mark.full-search-highlight').count(), 0)

    def test_mobile_pdf_search_keeps_one_demand_slot_and_drops_queued_cancelled_work(self):
        self.expose()
        self.serve('mobile scheduling fixture')
        self.open(self.reader_url('txt'))
        self.page.set_viewport_size(dict(width=390, height=800))
        self.page.evaluate('__startPdfProbe()')
        self.page.wait_for_function('() => __extraction.calls.length === 1')
        self.page.evaluate('__demandPdfProbe()')
        self.assertEqual(self.page.evaluate('__extraction.calls'), [1, 100])
        self.assertEqual(self.page.evaluate('__extraction.peak'), 2)
        self.page.evaluate('__cancelPdfProbe(); window.__freshDemand = __retryCancelledPageProbe(); __finishPdfProbe()')
        self.assertEqual(self.page.evaluate('__freshDemand'), {'items': [{'str': 'fresh demand'}], 'styles': {}})
        self.assertEqual(self.page.evaluate('__pdfProbeTask'), [])
        self.assertEqual(self.page.evaluate('__pdfProbeTotal()'), 123)
        self.assertEqual(self.page.evaluate('__extraction.calls'), [1, 100])

    def chapter_book(self, hold=False):
        self.expose()
        root = 'chapters/ebook/chm/' + 'a' * 64 + '/1234567890abcdef/'
        base = 'https://voiceofml-search.hf.space/api/reader-bucket-resource?path=' + root
        chapters, texts, bodies = [], [], {}
        for index in range(1, 61):
            path = f'chapters/chapter-{index:04d}.xhtml'
            body = f'<h1 id="heading-{index}">Chapter {index}</h1><p style="height:1600px">needle unique-{index}</p>'
            bodies[base + root + path] = body
            chapters.append(dict(index=index, path=path, title=f'Chapter {index}', bytes=len(body)))
            texts.append(dict(index=index, path=path, title=f'Chapter {index}', text=f'Chapter {index} needle unique-{index}'))
        packed = gzip.compress(json.dumps(dict(version=1, kind='epub-search-index', chapters=texts)).encode(), mtime=0)
        manifest = dict(version=1, kind='epub-chapters', chapters=chapters,
                        search_index=dict(path='epub-search-index.json.gz', bytes=len(packed), sha256=hashlib.sha256(packed).hexdigest()))
        requested, held = [], []
        def resource(route):
            path = urllib.parse.parse_qs(urllib.parse.urlsplit(route.request.url).query)['path'][0]
            requested.append(path)
            if hold and path in (root + 'chapters/chapter-0002.xhtml', root + 'chapters/chapter-0003.xhtml'):
                held.append(route)
            elif path.endswith('chapter-manifest.json'):
                route.fulfill(json=manifest, headers={'Access-Control-Allow-Origin': '*'})
            elif path.endswith('epub-search-index.json.gz'):
                route.fulfill(body=packed, content_type='application/gzip', headers={'Access-Control-Allow-Origin': '*'})
            else:
                route.fulfill(body=bodies[base + path], content_type='text/html', headers={'Access-Control-Allow-Origin': '*'})
        self.context.route('**/api/reader-bucket-resource**', resource)
        self.open(self.reader_url('epub-chapters', url=base + 'chapter-manifest.json'))
        return requested, held

    def test_chapter_restore_icon_returns_to_original_chapter_after_progress_seek(self):
        self.chapter_book()
        self.page.set_viewport_size({'width': 390, 'height': 844})
        self.page.emulate_media(reduced_motion='reduce')
        self.assertTrue(self.page.evaluate('__goChapter(4)'))
        self.page.wait_for_function('''()=>{
          const node=document.querySelector('.reader-epub-chapter[data-chapter="4"]');
          return node && Math.abs(node.getBoundingClientRect().top-document.querySelector('#viewport').getBoundingClientRect().top)<3;
        }''')
        if self.page.locator('#history').get_attribute('aria-expanded') != 'true':
            self.page.locator('#history').click()
        self.page.wait_for_function("document.querySelector('#history').getAttribute('aria-expanded')==='true'")
        slider=self.page.get_by_role('slider',name='阅读进度')
        slider.dispatch_event('pointerdown')
        slider.fill('80')
        slider.dispatch_event('pointerup')
        self.page.wait_for_function('''()=>{
          const node=document.querySelector('.reader-epub-chapter[data-chapter="49"]');
          const rect=node?.getBoundingClientRect(),viewport=document.querySelector('#viewport').getBoundingClientRect();
          return rect && rect.top<=viewport.top+10 && rect.bottom>viewport.top+10;
        }''')
        button=self.page.get_by_role('button',name='撤销进度调整',exact=True)
        button.click()
        self.page.wait_for_function('''()=>{
          const node=document.querySelector('.reader-epub-chapter[data-chapter="4"]');
          return node && Math.abs(node.getBoundingClientRect().top-document.querySelector('#viewport').getBoundingClientRect().top)<3;
        }''')
        self.assertTrue(button.is_hidden())

    def test_chapter_demand_overtakes_stalled_prefetch_and_close_cancels_queue(self):
        requested, held = self.chapter_book(hold=True)
        self.page.expose_function('__heldCount', lambda: len(held))
        self.page.wait_for_function('async () => await __heldCount() === 2')
        self.assertEqual(self.page.evaluate('__chapterStats().active'), 2)
        self.assertEqual(len(held), 2)
        self.assertTrue(self.page.evaluate('__goChapter(40)'))
        self.assertTrue(any(url.endswith('chapter-0040.xhtml') for url in requested))
        self.assertEqual(self.page.locator('.reader-epub-chapter[data-chapter="2"]').count(), 0)
        self.page.evaluate('window.dispatchEvent(new Event("voice-reader-dispose"))')
        self.page.wait_for_function('() => __chapterStats().active === 0 && __chapterStats().pending === 0')
        for route in held:
            route.abort()
        self.assertEqual(self.page.locator('html').get_attribute('data-reader-phase'), 'disposed')
        self.assertEqual(self.page.evaluate('__chapterStats().bytes'), 0)

    def settle_chapters(self):
        for _ in range(2):
            self.page.evaluate('() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
            self.page.wait_for_function('() => __chapterStats().pending === 0')

    def test_chapter_window_preserves_geometry_selection_and_complete_search(self):
        requested, _held = self.chapter_book()
        for width in (1100, 390):
            with self.subTest(width=width):
                self.page.set_viewport_size(dict(width=width, height=800))
                for chapter in (*range(1, 61, 4), 60):
                    self.assertTrue(self.page.evaluate('__goChapter', chapter))
                    self.settle_chapters()
                    self.page.wait_for_function('() => document.querySelectorAll(".reader-epub-chapter").length <= 12 && __chapterStats().pending === 0')
                self.assertGreater(self.page.locator('.reader-chapter-placeholder').count(), 0)
                self.assertTrue(self.page.evaluate('__goChapter(1)'))
                self.settle_chapters()
                self.page.evaluate('async () => {await __goChapter(3); await __goChapter(2); await __goChapter(1);}')
                self.page.evaluate('''() => {
                  window.__pinned = document.querySelector('.reader-epub-chapter[data-chapter="1"]');
                  window.__pinnedMiddle = document.querySelector('.reader-epub-chapter[data-chapter="2"]');
                  const range = document.createRange();
                  range.setStart(__pinned.querySelector('p').firstChild, 0);
                  range.setEnd(document.querySelector('.reader-epub-chapter[data-chapter="3"] p').firstChild, 3);
                  getSelection().removeAllRanges(); getSelection().addRange(range);
                }''')
                self.assertTrue(self.page.evaluate('__goChapter(60)'))
                self.settle_chapters()
                self.assertTrue(self.page.evaluate('__pinned.isConnected'))
                self.assertTrue(self.page.evaluate('__pinnedMiddle.isConnected'))
                self.page.evaluate('getSelection().removeAllRanges(); document.querySelector("#viewport").dispatchEvent(new Event("scroll"))')
                for chapter in (30, 40, 50):
                    self.assertTrue(self.page.evaluate('__goChapter', chapter))
                    self.settle_chapters()
                self.page.wait_for_function('() => !__pinned.isConnected')
                marker = self.page.locator('.reader-chapter-placeholder[data-chapter="1"]')
                self.assertGreater(marker.evaluate('node => node.getBoundingClientRect().height'), 1600)
                before = self.page.locator('#viewport').evaluate('node => node.scrollHeight')
                before_rows = self.page.locator('.epub-frame > [data-chapter]').evaluate_all('nodes => nodes.map(node => [node.dataset.chapter, node.className, node.getBoundingClientRect().height, node.offsetTop])')
                if width == 1100:
                    self.page.route('**/*chapter-0001.xhtml', lambda route: route.fulfill(status=503, body='temporary fixture failure'))
                    self.assertTrue(self.page.evaluate('async () => {try {await __goChapter(1); return false;} catch (_) {return true;}}'))
                    self.assertGreater(marker.evaluate('node => node.getBoundingClientRect().height'), 1600)
                    self.page.unroute('**/*chapter-0001.xhtml')
                self.assertTrue(self.page.evaluate('__goChapter(1)'))
                self.settle_chapters()
                after = self.page.locator('#viewport').evaluate('node => node.scrollHeight')
                after_rows = self.page.locator('.epub-frame > [data-chapter]').evaluate_all('nodes => nodes.map(node => [node.dataset.chapter, node.className, node.getBoundingClientRect().height, node.offsetTop])')
                self.assertAlmostEqual(before, after, delta=3, msg=json.dumps(dict(before=before_rows, after=after_rows)))
        self.assertEqual(self.page.evaluate('__query("needle")'), 60)
        self.search('needle')
        self.page.locator('.full-search-result').first.click()
        self.page.wait_for_function('() => document.querySelector(".reader-epub-chapter[data-chapter=\\"1\\"] mark")')
        self.assertEqual(self.page.locator('mark.full-search-highlight').text_content(), 'needle')
        self.assertGreater(sum(url.endswith('chapter-0001.xhtml') for url in requested), 1)





    def test_dom_snapshot_reuses_text_after_highlights_and_invalidates_external_edits(self):
        self.expose()
        body = '<p><span>nee</span><b>dle</b> otherword</p>' + '<p>ordinary</p>' * 4000 + '<p>tail needle</p>'
        for extension in ('html', 'md', 'txt'):
            with self.subTest(extension=extension):
                self.serve('needle otherword\n' + 'ordinary\n' * 4000 + 'tail needle' if extension == 'txt' else body)
                self.open(self.reader_url(extension))
                self.assertEqual(self.page.evaluate('__query("needle")'), 2)
                self.page.evaluate('window.__originalSnapshot = __snapshot(); __walkProbe()')
                self.assertEqual(self.page.evaluate('__query("otherword")'), 1)
                self.assertTrue(self.page.evaluate('__snapshot() === __originalSnapshot'))
                self.assertLess(self.page.evaluate('__visits'), 10)
                self.assertEqual(self.page.evaluate('__query("needle")'), 2)
                self.assertEqual(self.page.evaluate('''() => {
                  const root = document.querySelector('.html-frame')?.contentDocument.body || document.querySelector('#content');
                  setTimeout(() => root.prepend(root.ownerDocument.createTextNode('prefix needle ')), 0);
                  return __query('needle');
                }'''), 3)
                self.page.evaluate('''() => {
                  const root = document.querySelector('.html-frame')?.contentDocument.body || document.querySelector('#content');
                  root.append(root.ownerDocument.createTextNode(' added needle'));
                }''')
                self.assertEqual(self.page.evaluate('__query("needle")'), 4)
                self.assertFalse(self.page.evaluate('__snapshot() === __originalSnapshot'))
                self.page.evaluate('window.dispatchEvent(new Event("voice-reader-dispose"))')
                self.assertTrue(self.page.evaluate('__snapshot() === null'))

    def test_oversized_dom_snapshot_is_uncached_without_losing_matches(self):
        self.expose()
        self.serve('a' * (4 * 1024 * 1024) + ' needle')
        self.open(self.reader_url('txt'))
        self.assertEqual(self.page.evaluate('__query("needle")'), 1)
        self.assertIsNone(self.page.evaluate('__snapshot().value'))
        self.assertEqual(self.page.evaluate('__query("needle")'), 1)

    def test_unbroken_txt_bounds_blocks_and_preserves_unicode_cross_block_search(self):
        self.expose()
        text = ('x' * 32765) + 'A\U0001f600B' + ('y' * 100000) + '\r\nend'
        self.serve(text)
        self.open(self.reader_url('txt'))
        self.assertEqual(self.page.locator('.reader-text').text_content(), text)
        lengths = self.page.locator('.reader-text-block').evaluate_all('nodes=>nodes.map(n=>n.textContent.length)')
        self.assertGreater(len(lengths), 3)
        self.assertLessEqual(max(lengths), 32768)
        self.assertEqual(self.page.evaluate('__query("A\U0001f600B")'), 1)
        self.search('A\U0001f600B')
        self.page.locator('.full-search-result').click()
        self.assertEqual(self.page.locator('mark.full-search-highlight').all_text_contents(), ['A\U0001f600', 'B'])
        self.assertEqual(self.page.locator('.reader-text').text_content(), text)

    def test_text_restoration_yields_and_obsolete_navigation_cannot_scroll(self):
        self.expose()
        self.serve('restoration fixture')
        self.open(self.reader_url('txt'))
        result = self.page.evaluate('''async()=>{
          const root=document.querySelector('.reader-text'),v=document.querySelector('#viewport');
          root.replaceChildren();window.__measurements=0;
          for(let i=0;i<80;i++){
            const block=document.createElement('pre');block.className='reader-text-block';block.textContent='line';
            block.style.height='40px';const native=block.getBoundingClientRect.bind(block);
            block.getBoundingClientRect=()=>{__measurements++;return native();};root.append(block);
          }
          v.scrollTop=10;const before=v.scrollTop;
          setTimeout(()=>__cancelNavigation(),0);
          const cancelled=await __restoreText(2000),reads=__measurements,after=v.scrollTop;
          let tick=false;setTimeout(()=>{tick=true;},0);
          const restored=await __restoreText(2000);
          return {cancelled,reads,before,after,restored,tick,top:v.scrollTop};
        }''')
        self.assertFalse(result['cancelled'], result)
        self.assertLessEqual(result['reads'], 8, result)
        self.assertEqual(result['after'], result['before'], result)
        self.assertTrue(result['restored'] and result['tick'], result)
        self.assertEqual(result['top'], 2000, result)

    def test_pdf_loading_placeholder_is_quiet_and_keeps_page_geometry(self):
        engine = '''export const GlobalWorkerOptions={};export class PDFWorker {promise=Promise.resolve();destroy(){}}
          export function getDocument(){return {promise:Promise.resolve({numPages:3,getOutline:async()=>null,
            getPage:async number=>({getViewport:({scale})=>({width:600*scale,height:800*scale}),
              getTextContent:async()=>({items:[],styles:{}}),render:({canvasContext})=>{
                canvasContext.fillStyle='white';canvasContext.fillRect(0,0,2400,3200);
                canvasContext.fillStyle='black';canvasContext.fillText('PDF page '+number,30,60);
                return {promise:number===2?new Promise(resolve=>{window.__releaseLoadingPage=resolve;}):Promise.resolve(),cancel(){}};
              }})}),destroy(){}};}'''
        self.page.route('**/static/vendor/pdf.min.*.mjs',lambda route:route.fulfill(content_type='text/javascript',body=engine))
        self.serve(b'pdf','application/pdf')
        for width in (1100,390):
            with self.subTest(width=width):
                self.page.set_viewport_size(dict(width=width,height=844))
                self.open(self.reader_url('pdf','loading-'+str(width)))
                if width <= 600:
                    self.page.locator('#history').evaluate("b => { if (b.getAttribute('aria-expanded') !== 'true') b.click(); }")
                    self.page.wait_for_function("() => !document.querySelector('#history-panel').hidden")
                self.page.locator('#page-number').evaluate("el => { el.value = '2'; el.dispatchEvent(new Event('input', {bubbles: true})); el.dispatchEvent(new Event('change', {bubbles: true})); }")
                self.page.wait_for_function('() => !!window.__releaseLoadingPage')
                shell=self.page.locator('.reader-page[data-page="2"]')
                state=shell.locator('.reader-page-state')
                self.assertEqual(state.text_content(),'')
                self.assertEqual(state.get_attribute('role'),'status')
                self.assertIn('2',state.get_attribute('aria-label'))
                self.assertEqual(shell.evaluate('e=>getComputedStyle(e).backgroundColor'),'rgb(255, 255, 255)')
                self.assertNotEqual(shell.evaluate('e=>getComputedStyle(e).boxShadow'),'none')
                delay=state.evaluate('''e=>{const a=e.getAnimations({subtree:true}).find(a=>a.animationName==='reader-page-loading-reveal');
                  a.pause();a.currentTime=0;const initial=getComputedStyle(e,'::before').opacity;
                  a.currentTime=500;return {initial,visible:getComputedStyle(e,'::before').opacity};}''')
                self.assertEqual(delay,dict(initial='0',visible='1'))
                before=shell.bounding_box()
                self.page.evaluate('window.__releaseLoadingPage()')
                shell.locator('canvas.ready').wait_for(state='attached')
                self.assertTrue(state.is_hidden())
                after=shell.bounding_box()
                self.assertAlmostEqual(before['height'],after['height'],delta=1)
                self.assertAlmostEqual(before['width'],after['width'],delta=1)
                self.assertEqual(shell.evaluate('e=>getComputedStyle(e).backgroundColor'),'rgb(255, 255, 255)')

    def test_failed_pdf_page_exposes_manual_retry_and_clears_loading_state(self):
        self.page.add_init_script('window.__pageAttempts={};')
        engine = '''export const GlobalWorkerOptions={};export class PDFWorker {promise=Promise.resolve();destroy(){}}
          export function getDocument(){return {promise:Promise.resolve({numPages:3,getOutline:async()=>null,
            getPage:async number=>({getViewport:({scale})=>({width:600*scale,height:800*scale}),
              getTextContent:async()=>({items:[],styles:{}}),render:({canvasContext})=>{
                const attempts=__pageAttempts[number]=(__pageAttempts[number]||0)+1;
                canvasContext.fillStyle='white';canvasContext.fillRect(0,0,2000,2000);
                return {promise:number===2&&attempts<=4?Promise.reject(Error('range fixture failure')):Promise.resolve(),cancel(){}};
              }})}),destroy(){}};}'''
        self.page.route('**/static/vendor/pdf.min.*.mjs',lambda route:route.fulfill(content_type='text/javascript',body=engine))
        self.serve(b'pdf','application/pdf')
        self.open(self.reader_url('pdf'))
        self.page.locator('#page-number').fill('2')
        self.page.locator('#page-number').press('Enter')
        retry = self.page.locator('.reader-page[data-page="2"] .reader-page-state button')
        retry.wait_for()
        self.assertEqual(self.page.evaluate('__pageAttempts[2]'),4)
        self.assertIn('页面加载失败',retry.locator('..').text_content())
        self.assertEqual(retry.locator('..').get_attribute('data-state'),'error')
        self.assertIsNone(retry.locator('..').get_attribute('aria-label'))
        retry.click()
        self.page.locator('.reader-page[data-page="2"] canvas.ready').wait_for(state='attached')
        self.assertTrue(self.page.locator('.reader-page[data-page="2"] .reader-page-state').evaluate('node=>node.hidden'))
        self.assertEqual(self.page.evaluate('__pageAttempts[2]'),5)

    def test_ocr_cancel_terminates_synchronous_parse_and_retry_uses_fresh_worker(self):
        self.serve('OCR cancellation fixture')
        self.open(self.reader_url('txt'))
        book = dict(version=2,kind='pdf-book-text',complete=True,offset_unit='unicode-codepoint',page_count=1,
                    pages=[dict(page=1,text='needle',layout=dict(offset_unit='unicode-codepoint'),text_spans=[])])
        packed=gzip.compress(json.dumps(book).encode(),mtime=0)
        path='objects/aa/'+'a'*64+'/bbbbbbbbbbbbbbbb/text/book-text.json.gz'
        configuration=dict(url=self.origin+'/api/reader-bucket-resource?'+urllib.parse.urlencode(dict(path=path)),
                           bytes=len(packed),sha256=hashlib.sha256(packed).hexdigest(),pageCount=1)
        self.page.route('**/api/reader-bucket-resource?**',lambda route:route.fulfill(body=packed))
        scripts=[]
        def worker(route):
            response=route.fetch();scripts.append(route.request.url)
            prefix='''const parse=JSON.parse;JSON.parse=(...args)=>{self.postMessage({parsing:true});
              const until=performance.now()+10000;while(performance.now()<until){}return parse(...args);};'''
            route.fulfill(response=response,body=(prefix if len(scripts)==1 else '')+response.text())
        self.page.route('**/static/reader/search/workers/reader-pdf-book-search-worker.mjs',worker)
        self.page.evaluate('''async configuration=>{
          const Native=Worker;window.__workers=[];
          window.Worker=class extends Native{constructor(...args){super(...args);__workers.push(this);
            this.addEventListener('message',event=>{if(event.data.parsing)window.__parsing=true;});}
            terminate(){this.wasTerminated=true;super.terminate();}};
          const {createPdfBookSearch}=await import('/static/reader/search/reader-pdf-book-search.mjs');
          window.__ocr=createPdfBookSearch(configuration);
          window.__firstSearch=__ocr.search('needle').catch(error=>error.name);
        }''',configuration)
        self.page.wait_for_function('()=>window.__parsing')
        result=self.page.evaluate('''async()=>{const start=performance.now();__ocr.cancel();
          const name=await __firstSearch,terminated=__workers[0].wasTerminated;
          const retry=await __ocr.search('needle');__ocr.dispose();
          return {name,terminated,total:retry.total,elapsed:performance.now()-start,workers:__workers.length};}''')
        self.assertEqual(result['name'],'AbortError',result)
        self.assertTrue(result['terminated'],result)
        self.assertEqual(result['total'],1,result)
        self.assertEqual(result['workers'],2,result)
        self.assertLess(result['elapsed'],4000,result)

    def test_heading_geometry_cache_only_exists_for_nonempty_directory(self):
        self.expose()
        self.serve('heading-free fixture')
        self.open(self.reader_url('txt'))
        result=self.page.evaluate('''()=>{
          const tools=__headingTools, v=document.querySelector('#viewport'), rect=v.getBoundingClientRect;
          let emptyReads=0;
          v.getBoundingClientRect=function(){emptyReads++;return rect.call(this)};
          const quiet=()=>{emptyReads=0; for(let i=0;i<10;i++)tools.sync();return [tools.hasCache(),emptyReads];};
          const before=quiet(), target=document.createElement('h2');target.textContent='Late heading';
          document.querySelector('#content').prepend(target);
          target.getBoundingClientRect = () => ({top:rect.call(v).top});
          const entries=[{target,label:'Late heading',activate:()=>true}];
          tools.set(entries);tools.sync();const late=tools.hasCache() && tools.index()===0;
          tools.set([]);const cleared=quiet();
          tools.set(entries);tools.sync();
          return {before,late,cleared,restored:tools.hasCache() && tools.index()===0};
        }''')
        self.assertEqual(result,dict(before=[False,0],late=True,cleared=[False,0],restored=True))

    def test_many_headings_reuse_geometry_and_refresh_after_content_changes(self):
        self.expose()
        self.serve('heading cache fixture')
        self.open(self.reader_url('txt'))
        self.page.evaluate('''()=>{const root=document.querySelector('#content');root.replaceChildren();
          window.__headingReads=0;const entries=[];
          for(let i=0;i<1000;i++){const target=document.createElement('h2');target.textContent='Heading '+i;
            target.style.margin='0';target.style.height='40px';root.append(target);
            const native=target.getBoundingClientRect.bind(target);target.getBoundingClientRect=()=>{__headingReads++;return native();};
            entries.push({target,label:'Heading '+i,activate:()=>{}});}
          __headingTools.set(entries);__headingTools.sync();}''')
        self.page.wait_for_timeout(100)
        data=self.page.evaluate('''()=>{const v=document.querySelector('#viewport');__headingTools.sync();__headingReads=0;
          for(let i=0;i<20;i++){v.scrollTop=1000+i*40;__headingTools.sync();}
          const reads=__headingReads,index=__headingTools.index();
          const headings=[...document.querySelectorAll('#content h2')];
          headings[0].style.height='800px';__headingTools.sync();
          const marker=v.getBoundingClientRect().top+8;
          const expected=headings.reduce((best,node,i)=>node.getBoundingClientRect().top<=marker?i:best,-1);
          return {reads,index,actual:__headingTools.index(),expected};}''')
        self.assertEqual(data['reads'],0,data)
        self.assertEqual(data['actual'],data['expected'],data)

    def test_pdf_scroll_window_matches_linear_lookup_with_logarithmic_reads(self):
        engine = '''export const GlobalWorkerOptions = {};
          export class PDFWorker { promise = Promise.resolve(); destroy() {} }
          export function getDocument() {
            return {promise: Promise.resolve({numPages: 17009, getPage: async number => ({
              getViewport: ({scale}) => ({width: 600 * scale, height: [740, 450, 610][number % 3] * scale}),
              getTextContent: async () => ({items: []}),
              render: () => ({promise: Promise.resolve(), cancel() {}})
            })})};
          }'''
        self.page.route('**/static/vendor/pdf.min.*.mjs', lambda route: route.fulfill(
            content_type='text/javascript', body=engine))
        self.serve(b'pdf', 'application/pdf')
        self.page.set_viewport_size(dict(width=390, height=800))
        self.open(self.reader_url('pdf', 'chunk-lookup'))
        self.page.locator('.reader-page[data-page="2"] canvas.ready').wait_for(state='attached')
        result = self.page.evaluate('''async () => {
          const viewport = document.querySelector('#viewport'), root = document.querySelector('#content');
          const chunks = [...root.querySelectorAll('.reader-pdf-chunk')];
          const edgeChunk = 190;
          const native = Object.fromEntries(['offsetTop', 'offsetHeight'].map(key =>
            [key, Object.getOwnPropertyDescriptor(HTMLElement.prototype, key).get]));
          const end = chunk => native.offsetTop.call(chunk) + native.offsetHeight.call(chunk);
          const settle = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          const mounted = () => chunks.flatMap((chunk, index) => chunk.firstElementChild ? [index] : []);
          let recordRead;
          for (const chunk of chunks) for (const [key, get] of Object.entries(native))
            Object.defineProperty(chunk, key, {configurable: true, get() {
              recordRead?.();
              return get.call(this);
            }});
          // Keep the center marker integral so it can land on an exact chunk end.
          viewport.style.flex = 'none';
          viewport.style.height = '600px';
          viewport.style.overflowX = 'hidden';
          viewport.style.overflowAnchor = 'none';
          const probe = async (label, scrollTop) => {
            await settle();
            const done = Promise.withResolvers();
            let reads = 0, first, delta;
            // Sample the live layout immediately before sync changes the mounted set.
            recordRead = () => {
              if (reads++) return;
              const marker = viewport.scrollTop + viewport.clientHeight / 2;
              const ends = chunks.map(end);
              first = ends.findIndex(bottom => bottom > marker);
              delta = marker - ends[edgeChunk];
              queueMicrotask(() => done.resolve(mounted()));
            };
            const timer = setTimeout(() => done.reject(Error(`No chunk lookup for ${label}`)), 2000);
            let actual;
            try {
              viewport.scrollTop = scrollTop();
              actual = await done.promise;
            } finally {
              clearTimeout(timer);
              recordRead = null;
            }
            const index = first < 0 ? chunks.length - 1 : first;
            const expected = chunks.flatMap((_, i) => Math.abs(i - index) <= 2 ? [i] : []);
            return {label, reads, first, actual, expected, delta};
          };
          const heights = new Set([...chunks[0].children].map(page => page.offsetHeight));
          const probes = [];
          for (const delta of [-1, 0, 1]) probes.push(await probe(`edge ${delta}`, () =>
            end(chunks[edgeChunk]) - viewport.clientHeight / 2 + delta));
          const beforeZoom = end(chunks[380]);
          const zoom = document.querySelector('#zoom');
          zoom.value = '150';
          zoom.dispatchEvent(new Event('change'));
          probes.push(await probe('after zoom', () => end(chunks[380]) - viewport.clientHeight / 2 - 5));
          const zoomed = end(chunks[380]) > beforeZoom;
          // A trailing spacer lets a real scroll put the marker past the final chunk.
          const tail = document.createElement('div');
          tail.style.height = '1200px';
          root.append(tail);
          probes.push(await probe('past end', () => viewport.scrollHeight));
          probes.push(await probe('back to top', () => 0));
          window.__probePdfChunkScroll = probe;
          return {count: chunks.length, mixedHeights: heights.size > 1, zoomed, probes};
        }''')
        self.assertEqual(result['count'], 532)
        self.assertTrue(result['mixedHeights'] and result['zoomed'], result)
        probes = result['probes']
        self.assertEqual([sample['first'] for sample in probes], [190, 191, 191, 380, -1, 0], probes)
        self.assertLess(probes[0]['delta'], 0, probes)
        self.assertEqual(probes[1]['delta'], 0, probes)
        self.assertGreater(probes[2]['delta'], 0, probes)
        for sample in probes:
            with self.subTest(probe=sample['label']):
                self.assertEqual(sample['actual'], sample['expected'])
                self.assertGreater(sample['reads'], 0)
                self.assertLessEqual(sample['reads'], 2 * result['count'].bit_length(), sample)

        # At desktop width and 400% zoom the estimated stack exceeds browser
        # layout limits. Keep the legacy scan on this geometry.
        self.page.set_viewport_size(dict(width=1100, height=800))
        self.page.locator('#zoom').evaluate('''zoom => {
          zoom.value = '400';
          zoom.dispatchEvent(new Event('change'));
        }''')
        sample = self.page.evaluate("""() => __probePdfChunkScroll('oversized stack',
          () => document.querySelector('#viewport').scrollHeight)""")
        self.assertEqual(sample['actual'], sample['expected'], sample)
        self.assertEqual(sample['reads'], 2 * (result['count'] if sample['first'] < 0 else sample['first'] + 1), sample)

    def test_pdf_chunk_layout_batches_reads_and_preserves_protected_pages(self):
        self.expose()
        self.serve('chunk layout fixture')
        self.open(self.reader_url('txt'))
        for width in (1100, 390):
            self.page.set_viewport_size(dict(width=width, height=800))
            result = self.page.evaluate('''() => {
              const root = document.querySelector('#content'); root.replaceChildren();
              const nativeStyle = window.getComputedStyle;
              let reads = 0, owner;
              window.getComputedStyle = (...args) => {
                if (args[0] === root) reads++;
                return nativeStyle(...args);
              };
              const create = page => {
                const shell = document.createElement('section'); shell.className='reader-page';
                shell.dataset.page=String(page); shell.tabIndex=0;
                shell.style.aspectRatio='1 / 1.414';
                const text=document.createElement('span');text.style.userSelect='text';text.textContent='page '+page;
                shell.append(text);
                return shell;
              };
              try {
                const first=create(1); root.append(first);
                owner=__chunkWindow(10000,first,create,()=>{},1.414);
                const initialReads=reads;
                const before=[...root.querySelectorAll('.reader-pdf-chunk')].map(n=>n.style.height);
                reads=0; owner.resize();
                const resizeReads=reads;
                const unchanged=before.every((height,i)=>height===root.querySelectorAll('.reader-pdf-chunk')[i].style.height);
                const selected=owner.ensure(10), range=document.createRange();
                range.selectNodeContents(selected.firstChild); getSelection().removeAllRanges();getSelection().addRange(range);
                reads=0; owner.ensure(9000);
                const jumpReads=reads, selectionKept=selected.isConnected && getSelection().toString()==='page 10';
                getSelection().removeAllRanges(); owner.ensure(10000);
                const released=!selected.isConnected;
                const focused=owner.ensure(9000);
                const measured=[...focused.parentElement.children].map(shell=>{
                  const bounds=shell.getBoundingClientRect();return bounds.height/bounds.width;
                });
                focused.focus({preventScroll:true});owner.ensure(1);
                const focusKept=focused.isConnected && document.activeElement===focused;
                focused.blur();owner.ensure(1);
                const focusReleased=!focused.isConnected;
                const chunk=root.querySelectorAll('.reader-pdf-chunk')[281];
                const style=nativeStyle(root), zoom=Number(document.querySelector('#zoom').value)/100;
                const pageWidth=(root.clientWidth-parseFloat(style.paddingLeft)-parseFloat(style.paddingRight))*zoom;
                const expected=measured.reduce((sum,ratio)=>sum+Math.max(160,pageWidth*ratio)+18,0);
                return {initialReads,resizeReads,jumpReads,unchanged,selectionKept,released,focusKept,focusReleased,
                  heightError:Math.abs(parseFloat(chunk.style.height)-expected)};
              } finally {
                owner?.dispose();getSelection().removeAllRanges();root.replaceChildren();window.getComputedStyle=nativeStyle;
              }
            }''')
            self.assertEqual(result['initialReads'], 1, result)
            self.assertEqual(result['resizeReads'], 1, result)
            self.assertLessEqual(result['jumpReads'], 1, result)
            for key in ('unchanged', 'selectionKept', 'released', 'focusKept', 'focusReleased'):
                self.assertTrue(result[key], result)
            self.assertLess(result['heightError'], 2, result)


if __name__ == '__main__':
    unittest.main()
