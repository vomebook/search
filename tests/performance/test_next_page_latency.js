const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");
const {test, run} = require("../support/test_harness");
const {searchTestProjects} = require("../support/search_test_projects");
const {installClassicSearchModules} = require("../support/classic_search_modules");
const {readSearchAppSource} = require("../support/search_app_source");

function install(source, context, names) {
  for (const name of names) {
    const match = source.match(new RegExp("^(?:async )?function " + name + "\\([^\\n]*\\} *$", "m"))
      || source.match(new RegExp("^(?:async )?function " + name + "\\([^]*?^}", "m"));
    assert(match, "Missing function: " + name);
    vm.runInContext(match[0], context);
  }
}

function createFixture(source, root, pages) {
  let clock = 0, timerId = 0, scrollTop = 0;
  const timers = new Map(), calls = [], reads = [], appended = [], frames = [];
  const first = {File:"first"};
  const context = {
    STATE:{results:[first],total:801,pageSize:100,_loadedPage:1,_pageCache:{},hasMore:true,
      _resultBackend:"api",filterFolderSelfs:[],filterFolderSubtrees:[],useLocalMode:false},
    VSCROLL:{renderFrame:0,renderAfterScroll:false,isDraggingThumb:false},
    document:{hidden:false}, DOM:{resultsContainer:{clientHeight:600,
      get scrollTop(){return scrollTop;},set scrollTop(value){scrollTop=value;}}}, navigator:{onLine:true}, AbortController, DOMException,
    searchPrefetchAbortController:null, searchPagePrefetch:undefined, searchRequestId:1,
    positionRestoration:{current:null}, readerHost:{overlay:null}, resultSnapshots:{cloneTask:null},
    window:{location:{pathname:'/search/',hash:'#/'}}, appliedSearchPath:'/search/', appliedRouteHash:'#/',
    APPEND_REQUEST_TIMEOUT:5000, RECENT_SEARCH_PAGE_TTL:604800000,
    searchPageMetadata:new WeakMap([[first,{generation:"stable",total:801}]]),
    recentSearchPages:new Map(), SEARCH_CACHE_TTL:60000,
    searchPositionDB:{close(){}, objectStoreNames:{contains:()=>true}, transaction(name){
      const tx = {objectStore:()=>({
        getAll:()=>({result:[]}),
        get(){
          const request = {};
          Object.defineProperty(request, 'onsuccess', {set(callback){
            this.complete = () => {callback(); tx.oncomplete?.();};
          }, get(){return this.complete;}});
          reads.push(request); return request;
        }
      })};
      if (name === 'positions') queueMicrotask(()=>tx.oncomplete?.());
      return tx;
    }},
    setTimeout(fn, delay){const id = ++timerId; timers.set(id,{fn,at:clock + delay}); return id;},
    clearTimeout(id){timers.delete(id);},
    requestAnimationFrame(fn){frames.push(fn); return frames.length;},
    cancelAnimationFrame(id){frames[id-1]=()=>{};},
    getSearchViewKey:()=>context.queryKey || "query",
    stableSearchStringify:JSON.stringify,
    canUseInitialSearchPayload:()=>false,
    getCachedSearchResponse:()=>null,
    setCachedSearchResponse(){}, cacheRecentSearchPage(){},
    rememberSearchPageMetadata(data){context.searchPageMetadata.set(data.results[0],data);},
    validatePositionWindowPage(data, page, size, expected){
      assert.strictEqual(data.page,page); assert.strictEqual(data.page_size,size);
      if (expected) {assert.strictEqual(data.generation,expected.generation); assert.strictEqual(data.total,expected.total);}
    },
    fetchSearchPage(key, base, body, signal){
      return new Promise((resolve,reject)=>calls.push({page:body.page,at:clock,resolve,reject,signal}));
    },
    noteApiSuccess(){}, noteSearchApiFailure(){}, expireSearchRequests(){},
    getResultScrollTop:()=>scrollTop, getVirtualTotalHeight:()=>6000,
    doSearch(){appended.push(context.STATE.page); context.STATE._loadedPage=context.STATE.page;},
    renderVisible(){clock += 8; return true;}, updateScrollTrack(){}, updateScrollThumb(){},
  };
  let displayed = {key: context.getSearchViewKey(), results: context.STATE.results};
  context.resultSnapshots.owns = (key, results) => displayed.key === key && displayed.results === results;
  context.setDisplayed = view => { displayed = view; };
  vm.createContext(context);
  installClassicSearchModules(root, context);
  context.searchResponseStore = context.VoiceOfMLSearchResponseStore.create({
    limit:100, ttl:context.SEARCH_CACHE_TTL,
    getSearchViewKey:context.getSearchViewKey,
    rememberSearchPageMetadata:context.rememberSearchPageMetadata,
  });
  context.searchResponseCache = context.searchResponseStore.cache;
  context.VSCROLL = context.VoiceOfMLVirtualHeights.createState();
  let virtual;
  context.getVirtualResults = () => virtual ||= context.VoiceOfMLVirtualResults.create(context.VSCROLL, {
    elements:{get resultsContainer(){return context.DOM.resultsContainer;},
      get resultsList(){return context.DOM.resultsList;},multiSelectToggle:null},
    results:()=>context.STATE.results,total:()=>context.STATE.total,
    hasWindow:()=>!!context.resultWindows?.current,windowTotal:()=>context.resultWindows?.current.total,
    cloning:()=>!!context.resultSnapshots.cloneTask,restoring:()=>!!context.positionRestoration.current,
    loadedPage:()=>context.STATE._loadedPage,pendingEntrance:()=>false,consumeEntrance(){},recordMeasurement(){},
    recordForRow:()=>undefined,resetKeyboardIndex(){},ensureResultTemplateCache(){},
    createResultRow(){throw Error('This latency fixture must not render populated rows');},
    getHeightMeasurementKey:()=>'',getResultStableId:record=>record?.File || '',
    updateCurrentResultPosition(){},maybeLoadNextPage:()=>context.maybeLoadNextPage(),
    updateScrollThumb:()=>context.updateScrollThumb(),updateScrollTrack:()=>context.updateScrollTrack(),
    ensureResultWindowPages:(start,end)=>context.ensureResultWindowPages?.(start,end),updateVisibleSelection(){},animateVisibleResultRows(){},
    rememberDisplayedSearchView(){},cancelQuickScroll(){},activateSearchView(){},clearResultTemplateCache(){}
  });
  context.indexedDB = {open(){
    const request = {result:context.searchPositionDB};
    Object.defineProperty(request, 'onsuccess', {set(callback){callback();}});
    return request;
  }};
  const storage = context.positionStorage = context.VoiceOfMLPositionStorage.create();
  context.positionPersistence = context.VoiceOfMLSearchPositions.create({
    storage, cloneResult:record=>record, metadata:record=>context.searchPageMetadata.get(record)
  });
  context.positionPersistence.init();
  context.recentSearchPages = context.positionPersistence.recentPages;
  for (const file of ["domain/paging-policy.js", "application/paging-controller.js"]) {
    vm.runInContext(fs.readFileSync(path.join(root, "static/search/results", file), "utf8"), context);
  }
  if (pages) install(source,context,["ownsAppliedSearchRoute"]);
  install(source,context,["getSearchPageMetadata","ownsDisplayedSearchResults","readPagingView"]);
  context.pagingController = context.VoiceOfMLPagingController.create({
    policy: context.VoiceOfMLPagingPolicy,
    clock: {now:()=>clock, setTimeout:context.setTimeout, clearTimeout:context.clearTimeout},
    readView:context.readPagingView, expireRequests:()=>context.expireSearchRequests(),
    append(page, top){context.STATE.page=page; context.STATE._pagingAppendScrollTop=top; context.doSearch(true);},
    onState(){}
  });
  install(source,context,["readRecentSearchPage","prefetchSearchPages","scheduleBottomLoad",
    "maybeLoadNextPage","scheduleVirtualRender","cloneSearchData","getCachedSearchResponse",
    "setCachedSearchResponse","cancelPendingSearchCacheWrites","cancelSearchPrefetch"]);
  const flush = async () => {for (let i=0;i<16;i++) await Promise.resolve();};
  async function advance(to) {
    await flush();
    while (true) {
      const next = [...timers.entries()].filter(([,t])=>t.at<=to).sort((a,b)=>a[1].at-b[1].at)[0];
      if (!next) break;
      clock=next[1].at; timers.delete(next[0]); next[1].fn(); await flush();
    }
    clock=to; await flush();
  }
  function data(page) {return {id:["query",page],page,page_size:100,total:801,generation:"stable",
    results:Array.from({length:100},(_,i)=>({File:String((page-1)*100+i)}))};}
  return {context,calls,reads,appended,frames,advance,flush,data,
    setScroll(value){scrollTop=value;}, get clock(){return clock;},
    start(){context.prefetchSearchPages("/api/search",{q:"query",page:1,page_size:100});}};
}

for (const {name:project,root} of searchTestProjects()) {
  const source = readSearchAppSource(root);
  const fixture = source => createFixture(source, root, project === "github-Search");
  function sparseFixture() {
    const f=fixture(source), c=f.context;
    c.requestResultWindowPage=(window,page,prefetch)=>c.VoiceOfMLResultWindowLoader.requestPage({
      readRecent:c.readRecentSearchPage, isCurrent:owner=>!owner.controller.signal.aborted,
      fetchPage:(query,page,signal)=>c.fetchSearchPage('', '', {page}, signal),
      validate:c.validatePositionWindowPage, scheduleRender:()=>{},
    },window,page,prefetch);
    const window={key:'query',query:{pageSize:100},total:801,generation:'stable',
      controller:new AbortController(),pending:new Map(),failures:new Map()};
    return {...f,window};
  }
  test(project+' sparse demand starts after 25 ms and rejects late disk completion',async()=>{
    const f=sparseFixture(), task=f.context.requestResultWindowPage(f.window,2,false);
    await f.advance(24);assert.strictEqual(f.calls.length,0);
    await f.advance(25);assert.strictEqual(f.calls[0].at,25);
    const data=f.data(2);f.calls[0].resolve(data);assert.strictEqual(await task,data);
    f.reads[0].result={...f.data(2),key:'query',savedAt:Date.now()};f.reads[0].onsuccess();
    assert.strictEqual(f.window.pending.size,0);
  });
  test(project+' sparse promoted demand releases disk immediately and retains one promise',async()=>{
    const f=sparseFixture(), task=f.context.requestResultWindowPage(f.window,2,true);
    await f.advance(10);
    assert.strictEqual(f.context.requestResultWindowPage(f.window,2,false),task);
    await f.flush();assert.strictEqual(f.calls[0].at,10);
    for(let i=0;i<10;i++) assert.strictEqual(f.context.requestResultWindowPage(f.window,2,false),task);
    assert.strictEqual(f.calls.length,1);f.calls[0].resolve(f.data(2));await task;
  });
  test(project+' sparse cancellation clears disk waits without starting transport',async()=>{
    const f=sparseFixture(), task=f.context.requestResultWindowPage(f.window,2,true);
    await f.advance(10);f.window.controller.abort();assert.strictEqual(await task,null);
    await f.advance(150);assert.strictEqual(f.calls.length,0);assert.strictEqual(f.window.pending.size,0);
  });
  test(project+' repeated sparse demand preserves a fast disk hit',async()=>{
    const f=sparseFixture(),task=f.context.requestResultWindowPage(f.window,2,false);
    for(let i=0;i<10;i++) assert.strictEqual(f.context.requestResultWindowPage(f.window,2,false),task);
    assert.strictEqual(task.diskWait.signal.aborted,false);
    await f.advance(10);f.reads[0].result={...f.data(2),key:'query',savedAt:Date.now()};f.reads[0].onsuccess();
    await task;assert.strictEqual(f.calls.length,0);
  });
  test(project+' sparse fast disk reuse and three pending slots remain bounded',async()=>{
    const f=sparseFixture(), tasks=[];
    for(let page=2;page<=4;page++) tasks.push(f.context.requestResultWindowPage(f.window,page,true));
    assert.strictEqual(await f.context.requestResultWindowPage(f.window,5,false),null);
    for(let i=0;i<3;i++) {
      const data={...f.data(i+2),key:'query',savedAt:Date.now()};
      f.reads[i].result=data;f.reads[i].onsuccess();
    }
    await Promise.all(tasks);assert.strictEqual(f.calls.length,0);
  });
  test(project + " next page waits for the displayed search to own the results",()=>{
    const f=fixture(source), c=f.context;
    f.setScroll(400);
    c.STATE._pageCache[2]=f.data(2).results;
    c.queryKey='new-query';
    c.maybeLoadNextPage();
    assert.deepStrictEqual(f.appended,[]);
    c.setDisplayed({key:c.queryKey,results:c.STATE.results});
    c.maybeLoadNextPage();
    assert.deepStrictEqual(f.appended,[2]);
  });
  test(project + " first paint reserves the synchronous POST for page 2 and then restores two-slot lookahead",async()=>{
    const f=fixture(source), c=f.context;
    c.searchPageMetadata.delete(c.STATE.results[0]);
    f.start(); f.start();
    assert.deepStrictEqual(f.calls.map(call=>call.page),[2]);
    assert.strictEqual(f.frames.length,1);
    f.frames[0]();
    assert.deepStrictEqual(f.calls.map(call=>call.page),[2]);
    await f.advance(0);
    assert.deepStrictEqual(f.calls.map(call=>call.page),[2,3]);
    f.calls[1].resolve({...f.data(3),generation:undefined}); await f.flush();
    assert.deepStrictEqual(f.calls.map(call=>call.page),[2,3,4]);
    assert.deepStrictEqual([...c.searchPrefetchAbortController.active.keys()],[2,4]);
  });
  test(project + " first-paint gate does not hold page 3 after page 2 is displayed",async()=>{
    const f=fixture(source), c=f.context;
    c.searchPageMetadata.delete(c.STATE.results[0]);
    f.start(); f.calls[0].resolve(f.data(2)); await f.advance(0);
    assert.deepStrictEqual(f.calls.map(call=>call.page),[2]);
    assert(f.context.STATE._pageCache[2]);
    f.setScroll(400); c.maybeLoadNextPage(); f.start();
    assert.deepStrictEqual(f.appended,[2]);
    assert.deepStrictEqual(f.calls.map(call=>call.page),[2,3,4]);
    f.frames[0](); await f.advance(0);
    assert.deepStrictEqual(f.calls.map(call=>call.page),[2,3,4]);
  });
  test(project + " cancelled first-paint lookahead cannot start later pages",async()=>{
    const f=fixture(source), c=f.context;
    c.searchPageMetadata.delete(c.STATE.results[0]);
    f.start(); f.frames[0](); c.cancelSearchPrefetch();
    await f.advance(0);
    assert.deepStrictEqual(f.calls.map(call=>call.page),[2]);
    assert.strictEqual(f.calls[0].signal.aborted,true);
  });
  test(project + " next-page disk wait stays bounded and farther pages keep their cache budget after paint",async()=>{
    const f=fixture(source); f.start(); await f.advance(16); f.frames[0]();
    await f.advance(24); assert.strictEqual(f.calls.length,0);
    await f.advance(25); assert.deepStrictEqual(f.calls.map(c=>[c.page,c.at]),[[2,25]]);
    await f.advance(165); assert.strictEqual(f.calls.length,1);
    await f.advance(166); assert.deepStrictEqual(f.calls.map(c=>[c.page,c.at]),[[2,25],[3,166]]);
  });
  test(project + " memory-cached pages avoid transport",async()=>{
    const f=fixture(source);
    for (let page=2;page<=4;page++) f.context.recentSearchPages.set(JSON.stringify(["query",page]),{
      ...f.data(page),key:"query",...(project === "github-Search" ? {resultBackend:"api"} : {}),savedAt:Date.now()});
    f.start(); await f.flush();
    assert.deepStrictEqual(Object.keys(f.context.STATE._pageCache),["2"]);
    f.frames[0](); await f.advance(0); assert.strictEqual(f.calls.length,0);
    assert.deepStrictEqual(Object.keys(f.context.STATE._pageCache),["2","3","4"]);
  });
  test(project + " later page promotion ends disk wait and late disk data cannot replace transport",async()=>{
    const f=fixture(source); f.start(); f.frames[0](); await f.advance(25);
    f.context.STATE._loadedPage=2;
    f.context.prefetchSearchPages("/api/search",{q:"query",page:1,page_size:100});
    await f.flush();
    assert.strictEqual(f.calls.find(c=>c.page===3).at,25);
    assert.strictEqual(f.calls.filter(c=>c.page===3).length,1);
    const network=f.data(3); f.calls.find(c=>c.page===3).resolve(network); await f.flush();
    f.reads[1].result={...f.data(3),key:"query",savedAt:Date.now()}; f.reads[1].onsuccess();
    await f.advance(150);
    assert.strictEqual(f.context.STATE._pageCache[3],network.results);
    assert(f.context.searchPrefetchAbortController.active.size<=2);
  });
  test(project + " shared page caches only once after a frame and stays readable before maintenance",async()=>{
    const f=fixture(source), c=f.context, data=f.data(2), original=c.searchResponseCache.set;
    let writes=0;
    c.searchResponseCache.set=function(...args){writes++;return original.apply(this,args);};
    c.setCachedSearchResponse("page",data,true);
    c.setCachedSearchResponse("page",c.cloneSearchData(data),true);
    assert.strictEqual(writes,0);
    assert.strictEqual(c.getCachedSearchResponse("page").results[0],data.results[0]);
    const length=data.results.length;
    data.results.push({File:"appended-live-only"});
    assert.strictEqual(c.getCachedSearchResponse("page").results.length,length);
    assert.strictEqual(f.frames.length,1);
    f.frames[0](); assert.strictEqual(writes,0);
    await f.advance(0); assert.strictEqual(writes,1);
    c.setCachedSearchResponse("page",c.getCachedSearchResponse("page"),true);
    assert.strictEqual(writes,1); assert.strictEqual(f.frames.length,1);
    const changed={...f.data(2),results:[data.results[0],...f.data(2).results.slice(1)],anchor_index:77};
    c.setCachedSearchResponse("page",changed,true);
    f.frames[1]();await f.advance(0);
    assert.strictEqual(writes,2);assert.strictEqual(c.getCachedSearchResponse("page").anchor_index,77);
  });
  test(project + " deferred cache writes are bounded and cancelled before and after the frame",async()=>{
    for (const afterFrame of [false,true]) {
      const f=fixture(source),c=f.context;
      for(let page=2;page<=6;page++) c.setCachedSearchResponse(String(page),f.data(page),true);
      for(let page=2;page<=6;page++) assert.strictEqual(c.getCachedSearchResponse(String(page))?.page ?? null,page<4?null:page);
      if(afterFrame) f.frames[0]();
      c.cancelSearchPrefetch();
      f.frames[0](); await f.advance(0);
      for(let page=2;page<=6;page++) assert.strictEqual(c.getCachedSearchResponse(String(page)),null);
    }
  });
  test(project + " stale deferred cache writes cannot cross query boundaries",async()=>{
    const f=fixture(source),c=f.context;
    c.setCachedSearchResponse("page",f.data(2),true);
    c.queryKey="different";assert.strictEqual(c.getCachedSearchResponse("page"),null);
    f.frames[0]();await f.advance(0);assert.strictEqual(c.searchResponseCache.size,0);
  });
  test(project + " offscreen appends preserve window but near-boundary appends render",()=>{
    for(const near of [false,true]) {
      const f=fixture(source),c=f.context;
      Object.assign(c,{resultWindows:{current:null},rememberDisplayedSearchView(){},
        DOM:{resultsContainer:{clientHeight:600,scrollTop:near?11400:0},resultsList:{querySelector:()=>({style:{}})}},
        ensureVirtualHeights(len){c.VSCROLL.heights.length=len;},ensureHeightTree(){},
        getVirtualOffset:n=>n*60,
        layoutResultScrollSegment(){},resultScrollOrigin:0});
      c.STATE.results.length=300;c.VSCROLL.heights=new Array(200);c.VSCROLL.heightTree=[];
      c.VSCROLL.estimatedHeight=60;c.VSCROLL.renderStart=near?180:0;c.VSCROLL.renderEnd=near?200:30;
      f.setScroll(near?11400:0);
      install(source,c,["refreshVirtualAfterAppend"]);
      c.refreshVirtualAfterAppend();
      assert.strictEqual(f.frames.length,near?1:0);
      assert.strictEqual(c.VSCROLL.renderEnd,near?-1:30);
      assert.strictEqual(c.VSCROLL.heights.length,300);
    }
  });
  test(project + " ready next page honors 5 percent without draining the buffer",async()=>{
    const f=fixture(source); f.context.positionStorage.close(); f.start(); f.frames[0](); await f.advance(0);
    f.setScroll(299); f.calls[0].resolve(f.data(2)); await f.advance(0);
    assert.deepStrictEqual(f.appended,[]);
    f.setScroll(400); f.context.scheduleBottomLoad(0,2); await f.advance(0);
    assert.deepStrictEqual(f.appended,[2]);
    f.calls.find(c=>c.page===3).resolve(f.data(3)); await f.advance(0);
    assert.deepStrictEqual(f.appended,[2]);
    f.setScroll(450); f.context.scheduleBottomLoad(0,3); await f.advance(0);
    assert.deepStrictEqual(f.appended,[2,3]);
  });
  test(project + " later completion cannot replace the next-page timer",async()=>{
    const f=fixture(source); f.setScroll(400);
    f.context.scheduleBottomLoad(0,2); f.context.scheduleBottomLoad(0,3);
    await f.advance(0); assert.deepStrictEqual(f.appended,[2]);
  });
  test(project + " cancelled query ignores late disk and transport bodies",async()=>{
    const f=fixture(source); f.start(); f.frames[0](); await f.advance(150);
    f.context.searchPrefetchAbortController.abort(); f.context.queryKey="new-query";
    f.calls.forEach(c=>c.resolve(f.data(c.page)));
    f.reads.forEach((request,i)=>{request.result={...f.data(i+2),key:"query",savedAt:Date.now()};request.onsuccess();});
    await f.advance(151); assert.deepStrictEqual(Object.keys(f.context.STATE._pageCache),[]);
  });
  test(project + " scroll starts pagination before paint and coalesces events",()=>{
    const f=fixture(source); f.setScroll(400);
    f.context.scheduleVirtualRender(true); f.context.scheduleVirtualRender(true);
    assert.deepStrictEqual(f.appended,[2]); assert.strictEqual(f.frames.length,1);
    // Exercise the real controller's empty-window paint; populated DOM behavior
    // is covered by virtual_results_contracts and browser render-count checks.
    f.context.STATE.results=[];
    f.frames[0](); assert.deepStrictEqual(f.appended,[2]);
    f.context.VSCROLL.isDraggingThumb=true;
    f.context.scheduleVirtualRender(true); assert.deepStrictEqual(f.appended,[2]);
  });
  test(project + " short unchanged windows skip row work while pagination starts before paint",()=>{
    const f=fixture(source), c=f.context, demanded=[];
    Object.assign(c,{resultWindows:{current:null},pendingResultEntrance:false,resultScrollOrigin:0,resultScrollTarget:null,
      RESULT_SCROLL_SEGMENT_HEIGHT:1000000,performance:{now:()=>16},
      DOM:{resultsContainer:{clientHeight:600,scrollTop:400}},ensureVirtualHeights(){},ensureHeightTree(){},
      getVirtualOffset:index=>index*60,findVirtualIndex:top=>Math.min(99,Math.floor(top/60)),
      ensureResultWindowPages:(start,end)=>demanded.push([start,end]),updateCurrentResultPosition(){},
      reconcileVirtualRows(){assert.fail('unchanged window reconciled');},
      measureHeights(){assert.fail('unchanged window measured');}});
    c.STATE.results.length=100;
    Object.assign(c.VSCROLL,{heights:new Array(100).fill(60),heightBase:60,heightsDirty:true,
      estimatedHeight:60,lastScrollTop:400,lastScrollTime:0,
      scrollVelocity:0,renderStart:0,renderEnd:40});
    install(source,c,["renderVisible"]);
    f.setScroll(400);
    c.scheduleVirtualRender(true);c.scheduleVirtualRender(true);
    assert.deepStrictEqual(f.appended,[2]);assert.strictEqual(f.frames.length,1);
    f.frames[0]();
    assert.deepStrictEqual(demanded,[[3,21]]);
    assert.strictEqual(c.VSCROLL.renderEnd,40);
    assert.strictEqual(c.renderVisible(),false);
    assert.strictEqual(demanded.length,2);
  });
  test(project + " snapshot range reuses a measurement key only within the current batch",()=>{
    const results=new Array(4), records=Array.from({length:4},(_,i)=>({Id:String(i)}));
    let layout='wide',reads=0;
    const c=vm.createContext({STATE:{results},VSCROLL:{templateCache:new Map(),measuredRowKeys:[],
      renderStart:-1,renderEnd:-1,heights:new Array(4),heightsDirty:true,heightBase:60,
      heightCache:new Map(records.map(r=>[r.Id,{height:80,measurementKey:'wide'}]))},
      getHeightMeasurementKey:()=>{reads++;return layout;},getResultStableId:r=>r.Id,
      cloneSearchResult:r=>({...r}),getResultScrollTop:()=>0,findVirtualIndex:()=>0,getVirtualOffset:()=>0});
    installClassicSearchModules(root,c);
    // The host builds the snapshot geometry instance before its wrappers; build
    // the same instance here so an extracted host wrapper can delegate to it.
    const geometryAlias=source.match(/^const snapshotGeometry = globalThis\.VoiceOfMLSearchSnapshotGeometry\.create\([^]*?^\}\);$/m);
    if(geometryAlias) vm.runInContext(geometryAlias[0],c);
    c.resultSnapshots=c.VoiceOfMLResultSnapshots.create({
      cloneResult:c.cloneSearchResult, measurementKey:c.getHeightMeasurementKey,
      materialized:(task,index,key)=>c.materializedSnapshotRow(task,index,key),
      applyHeights(){},isCurrent:()=>true,completed(){}
    });
    install(source,c,['materializeSnapshotRange','materializedSnapshotRow']);
    const task={results,snapshot:{results:records}};
    c.materializeSnapshotRange(task,0,2,true);
    assert.strictEqual(reads,1);assert.strictEqual(c.VSCROLL.heights[0],80);
    assert.strictEqual(c.VSCROLL.heights[1],80);
    layout='narrow';
    c.VSCROLL.heightCache.set('3',{height:120,measurementKey:'narrow'});
    c.materializeSnapshotRange(task,2,4,true);
    assert.strictEqual(reads,2);assert.strictEqual(c.VSCROLL.heights[2],undefined);
    assert.strictEqual(c.VSCROLL.heights[3],120);
  });
  test(project + " segment origins clamp at both ends and recenter in either direction",()=>{
    const c=vm.createContext({});
    installClassicSearchModules(root,c);
    const scroll={origin:0,target:null};
    c.getResultScrollOrigin=c.VoiceOfMLVirtualRows.create({},scroll,{elements:{}}).getResultScrollOrigin;
    assert.strictEqual(c.getResultScrollOrigin(16000,100,600),0);
    assert.strictEqual(c.getResultScrollOrigin(16000000,760000,600),260000);
    scroll.origin=260000;
    assert.strictEqual(c.getResultScrollOrigin(16000000,500000,600),0);
    scroll.origin=15000000;
    assert.strictEqual(c.getResultScrollOrigin(16000000,15999400,600),15000000);
    assert.strictEqual(c.getResultScrollOrigin(16000,100,600),0);
  });
  if (project === "github-Search") {
    for (const outcome of ["success","cancel","changed-generation","failure"]) {
      test("local lookahead joins demand and handles " + outcome,async()=>{
        const f=fixture(source), c=f.context;
        Object.assign(c,{resultWindows:{current:null},apiAvailable:false,STATE:{...c.STATE,_resultBackend:"local",dataLoaded:true},
          getSearchApiBase:()=>"/api/search",buildCurrentSearchBody:()=>({}),buildLocalSearchParams:page=>({page,pageSize:100}),
          searchStaticFolderResults:()=>null,
          doSearchLocal:params=>new Promise((resolve,reject)=>f.calls.push({page:params.page,resolve,reject,signal:params.signal})),
          searchId:1,renderSearchPage(){},syncStateToURL(){},updateStatusBar(){},updatePagingStatus(){},
          finishPagingAttempt(){},console:{error(){}},
          applySearchPage(data){c.applied=data; c.STATE._loadedPage=data.page; c.STATE.hasMore=false; return true;}});
        Object.assign(c, {searchExecution:undefined, searchIntentId:1});
        install(source,c,["prefetchNextPage","prefetchLocalSearchPage","getSearchExecution"]);
        const task=c.prefetchNextPage(); c.prefetchNextPage(); assert.strictEqual(f.calls.length,1);
        c.getSearchExecution().local({page:2},true,1); assert.strictEqual(f.calls.length,1);
        if (outcome === "cancel") {c.searchId++; c.searchPrefetchAbortController.abort();}
        if (outcome === "failure") f.calls[0].reject(Error("held-worker-failure"));
        else f.calls[0].resolve({...f.data(2),generation:outcome === "changed-generation" ? "changed" : "stable"});
        await task.catch(()=>{}); await f.flush();
        if (outcome === "cancel" || outcome === "failure") assert.strictEqual(c.applied,undefined);
        else assert.strictEqual(c.applied.generation,outcome === "changed-generation" ? "changed" : "stable");
        if (outcome === "failure") {
          c.searchId=2; c.getSearchExecution().local({page:2},true,2);
          assert.strictEqual(f.calls.length,2);
          f.calls[1].resolve(f.data(2)); await f.flush();
          assert.strictEqual(c.applied.generation,"stable");
        }
        assert.strictEqual(c.STATE._resultBackend,"local");
      });
    }
  }
}

run("next-page-latency");
