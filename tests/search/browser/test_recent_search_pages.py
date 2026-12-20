"""Persisted visited pages and lightweight position saves in real Chromium."""
import unittest
from tests.search.browser import test_position_window as windows


class RecentSearchPageTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        windows.PositionWindowTests.setUpClass()

    @classmethod
    def tearDownClass(cls):
        windows.PositionWindowTests.tearDownClass()

    def setUp(self):
        self.fixture = windows.PositionWindowTests()
        self.fixture.setUp()
        self.page = self.fixture.page
        self.fetcher = self.page.evaluate('fetchPositionPage.toString()')
        self.page.evaluate('''() => {
          const original=fetchPositionPage;
          fetchPositionPage=async(...args)=>{
            const data=await original(...args);
            const match=/paging-(\\d+)\\.txt$/.exec(args[3]||'');
            if(match && Number(match[1])!==49850) data.anchor_index=Number(match[1]);
            data.results.forEach(record=>record.SnapshotVersion=data.generation);
            return data;
          };
          STATE.results.forEach(record=>record.SnapshotVersion='one');
        }''')

    def tearDown(self):
        self.fixture.tearDown()

    def flush(self):
        self.page.evaluate('''() => new Promise(resolve=>{
          const tx=positionStorage.database.transaction(['positions','viewports','recent-pages']);tx.oncomplete=resolve;
        })''')

    def visit(self, index):
        self.fixture.jump(index)
        self.fixture.wait_anchor(index)
        self.page.evaluate('saveSearchPosition()')
        self.flush()

    def prepare_pages(self):
        self.visit(25050)
        self.visit(35050)
        self.visit(49850)

    def begin_restore(self):
        self.page.evaluate("STATE.query='paging-other';doSearch()")
        self.page.wait_for_function('!STATE.isLoading')
        self.page.evaluate("resultSnapshots.snapshots.clear();positionPersistence.viewports.clear();positionPersistence.recentPages.clear();windowCalls=[];windowStall=1;STATE.query='paging-original';doSearch(false,false,true)")
        self.page.wait_for_function('positionRestoration.current?.preview && !!window.releaseWindow')

    def wait_cached(self, index):
        self.page.wait_for_function('''index=>!!positionRestoration.current?.preview && !!STATE.results[index] &&
          findVirtualIndex(getResultScrollTop())===index &&
          Math.abs(getResultScrollTop()-getVirtualOffset(index)-11)<2''', arg=index)

    def test_position_only_updates_do_not_encode_or_write_content_again(self):
        self.fixture.persist_viewport()
        self.flush()
        result = self.page.evaluate('''async () => {
          const counts={positions:0,viewports:0,'recent-pages':0,encodes:0};
          const put=IDBObjectStore.prototype.put,encode=TextEncoder.prototype.encode;
          IDBObjectStore.prototype.put=function(...args){if(this.name in counts)counts[this.name]++;return put.apply(this,args)};
          TextEncoder.prototype.encode=function(...args){counts.encodes++;return encode.apply(this,args)};
          try {
            for(let offset=1;offset<=20;offset++) {setResultScrollTop(getVirtualOffset(49850)+offset);saveSearchPosition()}
            await new Promise(resolve=>{const tx=positionStorage.database.transaction(['positions','viewports','recent-pages']);tx.oncomplete=resolve});
            return {...counts,offset:positionPersistence.positions.get(originalWindowKey).offset};
          } finally {IDBObjectStore.prototype.put=put;TextEncoder.prototype.encode=encode}
        }''')
        self.assertAlmostEqual(result.pop('offset'), 20, delta=1)
        self.assertEqual(result, {'positions':20, 'viewports':0, 'recent-pages':0, 'encodes':0})

    def test_new_index_reuses_covering_viewport_and_restores_latest_offset(self):
        self.fixture.persist_viewport()
        self.page.evaluate('window.keptViewport=positionPersistence.viewports.get(originalWindowKey)')
        self.visit(49855)
        self.assertTrue(self.page.evaluate('keptViewport===positionPersistence.viewports.get(originalWindowKey)'))
        self.begin_restore()
        self.wait_cached(49855)
        self.page.evaluate('releaseWindow()')
        self.fixture.wait_anchor(49855)

    def test_cached_pages_remain_visible_when_scrolling_during_validation(self):
        self.prepare_pages()
        self.begin_restore()
        self.fixture.jump(25050)
        self.wait_cached(25050)
        self.assertEqual(self.page.evaluate('STATE.results[25050].ID'), '25050')
        self.page.evaluate('window.keptRow=DOM.resultsList.querySelector(\'[data-index="25050"]\');releaseWindow()')
        self.fixture.wait_anchor(25050)
        self.assertTrue(self.page.evaluate('keptRow.isConnected && resultWindows.current.count===STATE.results.filter(Boolean).length'))
        self.assertNotIn(251, self.page.evaluate('windowCalls'))
        self.fixture.jump(35050)
        self.fixture.wait_anchor(35050)
        self.assertNotIn(351, self.page.evaluate('windowCalls'))

    def test_validation_keeps_scroll_in_unloaded_hole_beyond_saved_span(self):
        self.page.evaluate("STATE.query='paging-other';doSearch()")
        self.page.wait_for_function('!STATE.isLoading')
        self.page.evaluate("resultSnapshots.snapshots.clear();windowTotal=100000;STATE.query='paging-original';doSearch(false,false,true)")
        self.fixture.wait_anchor(49850)
        self.fixture.persist_viewport()
        self.flush()
        self.begin_restore()

        index = 75050  # Page 751, beyond the materialized span of the preview.
        # Hold both the lookup and the demanded page so the handoff is checked
        # while the row is still a hole.
        self.page.evaluate('window.windowStalls=new Set([751])')
        self.fixture.jump(index)
        self.page.wait_for_function('windowCalls.includes(751)')
        self.assertEqual(self.page.evaluate('''index=>({
          index:findVirtualIndex(getResultScrollTop()),total:STATE.total,
          beyondSpan:index>=STATE.results.length,loaded:!!STATE.results[index],calls:[...windowCalls]
        })''', index), dict(index=index, total=100000, beyondSpan=True, loaded=False, calls=[1, 751]))

        self.page.evaluate('windowStall=0;window.windowStalls.clear();releaseStalls.get(1)()')
        self.page.wait_for_function('!positionRestoration.current')
        anchor = self.page.evaluate('''index=>({index:findVirtualIndex(getResultScrollTop()),
          offset:getResultScrollTop()-getVirtualOffset(index),loaded:!!STATE.results[index],
          generation:resultWindows.current.generation})''', index)
        self.assertEqual(anchor['index'], index, anchor)
        self.assertAlmostEqual(anchor['offset'], 11, delta=2)
        self.assertEqual(anchor['generation'], 'one')

        # Filling the demanded page must not move the anchor back into the
        # saved span, whether or not it was already settled above.
        self.fixture.wait_anchor(index)
        settled = self.page.evaluate('''index=>({index:findVirtualIndex(getResultScrollTop()),
          offset:getResultScrollTop()-getVirtualOffset(index)})''', index)
        self.assertEqual(settled['index'], index, settled)
        self.assertAlmostEqual(settled['offset'], 11, delta=2)
        self.assertEqual(self.page.evaluate('STATE.results[75050].ID'), '75050')
        calls = self.page.evaluate('windowCalls')
        self.assertEqual(calls.count(751), 2, calls)
        self.assertLessEqual(set(calls), {1, 498, 499, 500, *range(746, 757)})

    def test_corrupt_persisted_page_falls_back_to_api_after_preview_jump(self):
        self.prepare_pages()
        self.begin_restore()
        self.assertEqual(self.page.evaluate('''async () => {
          const tx=positionStorage.database.transaction('recent-pages','readwrite');
          const store=tx.objectStore('recent-pages'),request=store.get([originalWindowKey,251]);
          let id;
          request.onsuccess=()=>{
            const entry=request.result;id=entry.results[50].ID;
            entry.results[50].Folder='broken breadcrumb';store.put(entry);
          };
          await new Promise((resolve,reject)=>{tx.oncomplete=resolve;tx.onabort=reject});
          positionPersistence.recentPages.clear();return id;
        }'''), '25050')
        self.fixture.jump(25050)
        self.page.wait_for_function('resultWindows.current.pages.has(251) && !!STATE.results[25050]')
        self.assertEqual(self.page.evaluate('STATE.results[25050].Folder'), [],
                         'A corrupt disk record must not enter the preview; the API page replaces it')
        self.assertIn(251, self.page.evaluate('windowCalls'))
        self.page.evaluate('windowStall=0;releaseWindow()')
        self.page.wait_for_function('!positionRestoration.current')
        self.fixture.jump(25050)
        self.fixture.wait_anchor(25050)
        self.assertIn(251, self.page.evaluate('windowCalls'))
        self.assertEqual(self.page.evaluate('STATE.results[25050].Folder'), [])
        self.assertTrue(self.page.locator('.result-item[data-index="25050"]').is_visible())

    def test_new_generation_revalidates_the_current_cached_anchor(self):
        self.prepare_pages()
        self.begin_restore()
        self.fixture.jump(25050)
        self.wait_cached(25050)
        self.page.evaluate("windowGeneration='two';windowStall=0;releaseWindow()")
        self.fixture.wait_anchor(25050)
        self.assertEqual(self.page.evaluate('resultWindows.current.generation'), 'two')
        self.assertTrue(self.page.evaluate("STATE.results.filter(Boolean).every(record=>record.SnapshotVersion==='two')"))
        self.assertIn(251, self.page.evaluate('windowCalls'))

    def test_reload_then_reverse_scroll_uses_persisted_pages_before_lookup(self):
        self.prepare_pages()
        self.page.set_viewport_size({'width':390,'height':844})
        self.page.wait_for_timeout(100)
        self.page.evaluate('saveSearchPosition()')
        self.flush()
        self.page.add_init_script('''document.addEventListener('DOMContentLoaded',()=>{
          window.windowCalls=[];window.windowFailures=new Set();window.windowGeneration='one';
          window.windowAnchor=49850;window.windowTotal=50001;window.windowStall=1;
          prefetchNextPage=()=>{};maybeLoadNextPage=()=>{};
          const original=(''' + self.fetcher + ''');
          fetchPositionPage=async (...args)=>{
            const data=await original(...args);
            data.results.forEach(record=>record.SnapshotVersion='one');return data;
          };
        });''')
        self.page.reload(wait_until='domcontentloaded')
        self.page.wait_for_function('positionRestoration.current?.preview && !!window.releaseWindow')
        for index in [25050,35050,49850,35050,25050]:
            self.fixture.jump(index)
            self.wait_cached(index)
        self.assertEqual(self.page.evaluate('windowCalls'), [1])
        self.page.evaluate('releaseWindow()')
        self.fixture.wait_anchor(25050)
        self.assertNotIn(251, self.page.evaluate('windowCalls'))

    def test_regular_page_metadata_survives_snapshot_cloning(self):
        result = self.page.evaluate('''async () => {
          const data=cloneSearchData({results:STATE.results.slice(49800,49900),page:499,page_size:100,total:STATE.total,generation:'regular'});
          const results=STATE.results.map(cloneSearchResult),view={...resultSnapshots.displayed,results,window:null};
          positionPersistence.saveRecentPages(positionPersistence.positions.get(originalWindowKey),view,49850);
          positionPersistence.recentPages.clear();
          const entry=await readRecentSearchPage(originalWindowKey,499,{...resultWindows.current,generation:'regular'});
          return entry && {generation:entry.generation,id:entry.results[50].ID};
        }''')
        self.assertEqual(result, {'generation':'regular','id':'49850'})

    def test_late_disk_page_cannot_enter_another_query(self):
        self.prepare_pages()
        self.begin_restore()
        self.page.evaluate('''() => {
          const read=readRecentSearchPage;
          readRecentSearchPage=async (...args)=>{
            const data=await read(...args);
            if(args[1]===251)await new Promise(resolve=>window.releaseDisk=resolve);
            return data;
          };
        }''')
        self.fixture.jump(25050)
        self.page.wait_for_function('!!window.releaseDisk')
        self.page.evaluate("STATE.query='paging-latest';doSearch();releaseDisk();releaseWindow()")
        self.page.wait_for_function("!STATE.isLoading && STATE.query==='paging-latest'")
        self.assertTrue(self.page.evaluate('!resultWindows.current && STATE.results.length<1000'))

    def test_persistent_cache_rejects_expiry_other_queries_and_short_pages(self):
        self.prepare_pages()
        checks = self.page.evaluate('''async () => {
          const key=getSearchViewKey(),expected=resultWindows.current;
          positionPersistence.recentPages.clear();
          const entry=await readRecentSearchPage(key,251,expected);
          const good=entry?.results[50].ID==='25050';
          const other=await readRecentSearchPage(key+'other',251,expected);
          entry.savedAt=Date.now()-VoiceOfMLPositionPolicy.RECENT_PAGE_TTL-1;
          const expired=await readRecentSearchPage(key,251,expected);
          entry.savedAt=Date.now();entry.results.pop();
          const partial=await readRecentSearchPage(key,251,expected);
          return {good,other:other===null,expired:expired===null,partial:partial===null};
        }''')
        self.assertEqual(checks, {'good':True, 'other':True, 'expired':True, 'partial':True})

    def test_cached_page_validates_metadata_and_rendering_fields(self):
        self.prepare_pages()
        result = self.page.evaluate('''async () => {
          const key=originalWindowKey,id=JSON.stringify([key,251]),expected=resultWindows.current;
          positionPersistence.recentPages.clear();
          const original=await readRecentSearchPage(key,251,expected),rejected=[];
          const mutations=[
            entry=>delete entry.savedAt,
            ...[NaN,Infinity,'today',null].map(value=>entry=>entry.savedAt=value),
            ...[undefined,'bad',[key],[key,252],['other',251],[key,251,0]].map(value=>entry=>entry.id=value),
            ...[{File:7},{Repo:[]},{Extension:{}},{Folder:'bad'},{Folder:[1]},
              {Size:-1},{Size:NaN},{Size:{}}].map(fields=>entry=>Object.assign(entry.results[50],fields))
          ];
          for(const mutate of mutations) {
            const entry=structuredClone(original);mutate(entry);positionPersistence.recentPages.set(id,entry);
            rejected.push(await readRecentSearchPage(key,251,expected)===null);
          }
          const accepted=[];
          for(const Size of ['','123','1 KB',0,1,null]) {
            const entry=structuredClone(original);entry.results[50].Size=Size;positionPersistence.recentPages.set(id,entry);
            accepted.push(!!await readRecentSearchPage(key,251,expected));
          }
          return {rejected,accepted};
        }''')
        self.assertEqual(result, {'rejected':[True]*19, 'accepted':[True]*6})

    def test_page_cache_is_bounded_and_oversized_pages_keep_all_live_results(self):
        self.fixture.persist_viewport()
        result = self.page.evaluate('''async () => {
          const position=positionPersistence.positions.get(originalWindowKey), view=resultSnapshots.displayed;
          for(let i=0;i<35;i++)positionPersistence.saveRecentPages(position,{...view,key:JSON.stringify({...JSON.parse(view.key),query:'bounded-'+i})},position.index);
          await new Promise(resolve=>{const tx=positionStorage.database.transaction('recent-pages');tx.oncomplete=resolve});
          const count=await new Promise(resolve=>{const request=positionStorage.database.transaction('recent-pages').objectStore('recent-pages').count();request.onsuccess=()=>resolve(request.result)});
          const oversizedKey=JSON.stringify({...JSON.parse(view.key),query:'oversized'});
          for(let i=49800;i<49900;i++)STATE.results[i]={...STATE.results[i],Metadata:'x'.repeat(4000)};
          positionPersistence.saveRecentPages(position,{...view,key:oversizedKey},position.index);
          return {count,memory:positionPersistence.recentPages.size,oversized:positionPersistence.recentPages.has(JSON.stringify([oversizedKey,499])),live:STATE.results.slice(49800,49900).length};
        }''')
        self.assertEqual(result, {'count':32, 'memory':32, 'oversized':False, 'live':100})

    def test_indexed_pruning_preserves_newest_ties_and_ttl_boundary(self):
        result = self.page.evaluate('''async () => {
          const now=Date.now(),clock=Date.now;Date.now=()=>now;
          const name='recent-pages';
          try {
            const ttl=VoiceOfMLPositionPolicy.RECENT_PAGE_TTL;
            const expired={id:['expired',0],savedAt:now-ttl-1};
            const clear=()=>{positionStorage.database.transaction(name,'readwrite').objectStore(name).clear()};
            const read=()=>new Promise((resolve,reject)=>{
              const request=positionStorage.database.transaction(name).objectStore(name).getAll();
              request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);
            });
            clear();
            positionStorage.writeContent(name,[...Array.from({length:40},(_,i)=>({id:['prune',i],savedAt:now})),expired],32,ttl);
            const entries=await read();
            clear();
            positionStorage.writeContent(name,[{id:['boundary',0],savedAt:now-ttl},expired],32,ttl);
            const boundary=(await read()).map(entry=>entry.id[0]);
            return {ids:entries.map(entry=>entry.id[1]),boundary};
          } finally {Date.now=clock;}
        }''')
        self.assertEqual(result, {'ids':list(range(8,40)), 'boundary':['boundary']})

    def test_visible_pages_share_one_write_transaction(self):
        result = self.page.evaluate('''async () => {
          const transaction=IDBDatabase.prototype.transaction;let writes=0;
          IDBDatabase.prototype.transaction=function(names,mode,...args){
            if(names==='recent-pages' && mode==='readwrite')writes++;
            return transaction.call(this,names,mode,...args);
          };
          try {
            const view=resultSnapshots.displayed,key=JSON.stringify({...JSON.parse(view.key),query:'batch-write'});
            positionPersistence.saveRecentPages({index:49895},{...view,key},49905);
            await new Promise(resolve=>{const tx=positionStorage.database.transaction('recent-pages');tx.oncomplete=resolve});
            return {writes,pages:[499,500].map(page=>positionPersistence.recentPages.get(JSON.stringify([key,page]))?.results.length)};
          } finally {IDBDatabase.prototype.transaction=transaction;}
        }''')
        self.assertEqual(result, {'writes':1,'pages':[100,100]})
