import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { readSearchAppSource } from '../../support/search_app_source.js';
import test from 'node:test';
import { APP_DEPENDENCIES, stripBundledScripts } from '../../../scripts/build/compose_app.mjs';
import {installSourcePrecachePaths} from '../../support/shell_assets.mjs';

const current = readSearchAppSource(process.cwd());
const pages = current.includes('appliedRouteHash');
const modules = ['search/routing/domain/route.js', 'search/routing/application/router.js'];
const plain = value => JSON.parse(JSON.stringify(value));
function fixture(route = '', overrides = {}) {
  const events = [];
  const location = new URL('https://example.test' + (pages ? '/search/#/' : '/') + route);
  const state = {mode:'global', repo:null, repoFull:null, browserRepo:null, browserRepoFull:null, browserPath:'', query:'hello +中', sort:'name',
    filterRepos:['VoiceOfML/A','VoiceOfML/B'], filterExtensions:['txt','epub'], filterFolderSelfs:[], filterFolderSubtrees:[],
    filterMinSize:1024, filterMaxSize:0, searchFolders:false, exact:false, useLocalMode:false, recordHistory:false, useMirrorLinks:false,
    leftSidebarOpen:false, rightSidebarOpen:true, isMobile:false, page:4, results:[{}], total:9, ...overrides};
  const classes = new Set(['expanded-wide']);
  const dom = {sortSelect:{value:'name'},leftSidebar:{classList:{contains:value=>classes.has(value),toggle(value,on){if(on) classes.add(value);else classes.delete(value);}}}};
  for (const name of ['filterMinSize','filterMinUnit','filterMaxSize','filterMaxUnit','searchFoldersToggle','exactSearchToggle','localModeToggle','historyToggle']) dom[name]={};
  const history = {state:{entry:7},replaceState(data,unused,url){events.push(['replace',data,url]);location.href=new URL(url,location).href;},
    pushState(data,unused,url){events.push(['push',data,url]);location.href=new URL(url,location).href;}};
  const c = vm.createContext({URLSearchParams,window:{location},location,history,STATE:state,DOM:dom,readerHost:{overlay:null},
    routeInitialized:false,appliedRouteHash:location.hash,appliedSearchPath:location.pathname,appliedSearchRoute:location.pathname+location.search,routeNavigation:undefined,
    searchComposing:false,initialSearchDraft:false,routeRenderId:2,browserRenderId:2,searchId:10,folderContentsCache:{clear(){}},sidebarFolderTree:undefined,API:{},
    fmtSizeUrl:value=>value===1024?'1KB':String(value),parseSizeStr:value=>value==='1KB'?1024:Number(value),bytesToDisplay:value=>({value:String(value),unit:'B'}),
    showToast:text=>events.push(['toast',text]),
    setSearchInputValue:value=>events.push(['input',value]),loadStoredExtensionFilters:()=>{events.push(['loadExt']);return ['pdf'];},
    saveStoredExtensionFilters:()=>events.push(['saveExt',plain(state)]),setExactSearchSectionVisible(){},
    updateSidebarVisibility(){},updateSidebarHeader(){},updateRandomTxtVisibility(){},
    setSidebarExpanded(value){dom.leftSidebar.classList.toggle('expanded-wide',value);},
    getSearchViewKey:()=>JSON.stringify([state.mode,state.repo,state.query,state.filterExtensions]),
    saveSearchViewSnapshot:()=>events.push(['snapshot',state.query]),prepareRouteTransitionResults(){},
    searchInputController:{invalidateVisit:()=>events.push(['intent']), cancelPending:()=>events.push(['controls']), syncSize(){}},
    readerReturnPosition:{invalidate:()=>events.push(['reader'])},cancelActiveSearch:()=>{events.push(['cancel']);return true;},
    cancelPositionRestore:()=>events.push(['position']),renderBrowser:(path,id)=>events.push(['browser',path,id]),
    retainFilterRenderingForRoute:id=>events.push(['retain',id]),searchWithInitialFallback:()=>events.push(['search']),
    renderSidebarAndFiltersDeferred:id=>events.push(['filters',id]),renderSidebar:id=>events.push(['sidebar',id]),renderFilters:id=>events.push(['filters',id]),
    persistSearchSession:()=>events.push(['persist']),
  });
  for (const file of modules) vm.runInContext(fs.readFileSync('static/'+file,'utf8'),c);
  for (const name of ['normalizeSearchSort','buildSearchURLParams','readRouteState','preserveReaderHistoryUrl','getRouteNavigation','syncStateToURL','syncURLToState',
    'folderSubtreesForRepos','applyBrowserState','navigateFileViewer','applyRouteScope','applyRouteToggles','applyRouteSearchParams','applyRouteSidebarVisibility',
    'syncAppliedRouteInput','reconcileAppliedRouteSearch']) {
    const match=sourceFn(name);
    if(match) vm.runInContext(match,c);
  }
  function sourceFn(name) {
    const line=current.match(new RegExp('^function '+name+'\\([^\\n]*\\}$','m'));
    if (line) return line[0];
    const block=current.match(new RegExp('^function '+name+'\\([^]*?^}', 'm'));
    return block?.[0];
  }
  const router=current.match(/^const ROUTER = \{[^]*?^};/m);
  assert.ok(router);vm.runInContext(router[0]+'\nglobalThis.router=ROUTER;',c);
  c.router.updateUI=()=>events.push(['ui']);c.router.onModeChanged=()=>events.push(['mode']);
  c.router.renderAppliedRoute=()=>events.push(['render']);
  return {c,state,dom,events,location,classes};
}

test('routing modules are in HTML, composition, resources, service worker and strict projects',async ()=>{
  const precache = await installSourcePrecachePaths('/search/static/');
  const html=fs.readFileSync('static/index.html','utf8'),c=vm.createContext({});
  vm.runInContext(fs.readFileSync('static/reader-resources.js','utf8'),c);
  for(const path of modules){
    assert.ok(APP_DEPENDENCIES.includes(path));assert.ok(html.indexOf(path)<html.indexOf('static/app.js'));
    assert.ok(html.includes(path));assert.ok(!stripBundledScripts(html).includes(path));
    assert.equal(precache.filter(file => file === path).length, 1, path);
    for(const site of ['github','huggingface']) assert.ok(c.VoiceOfMLReaderResources.buildFiles(site).includes(path));
    for(const config of ['check','strict','search-exact']) assert.ok(fs.readFileSync('config/types/jsconfig.'+config+'.json','utf8').includes(path));
  }
});

test('default drawer state respects mobile without overriding an explicit URL',()=>{
  const f=fixture();
  const route=f.c.VoiceOfMLRoute;
  const params=query=>Object.fromEntries(new URLSearchParams(query));
  assert.equal(route.project(params(''),'global',true,false).leftSidebarOpen,true);
  assert.equal(route.project(params(''),'global',true,true).leftSidebarOpen,false);
  assert.equal(route.project(params('sidebar=1'),'global',true,true).leftSidebarOpen,true);
  assert.equal(route.project(params('sidebar=0'),'global',true,false).leftSidebarOpen,false);
});

test('global URL serialization preserves site ordering, encoding, size and filter repositories',()=>{
  const f=fixture();
  const flags='search_folders=false&exact=0&local=0&history=0&mirror=0&sidebar=0&filters=1&wide=1';
  const params='q=hello+%2B%E4%B8%AD&ext=txt%2Cepub&sort=name&min_size=1024&max_size=0&'+flags;
  assert.equal(f.c.buildSearchURLParams().toString(),params);
  f.events.length=0;
  f.c.syncStateToURL();
  const expected='#/?'+params+'&repo=A&repo=B';
  assert.equal(f.location.hash,expected);
  assert.equal(f.events[0][0],'replace');
  assert.equal(new URLSearchParams(f.location.hash.split('?')[1]).get('path'),null);
  assert.equal(new URLSearchParams(f.location.hash.split('?')[1]).has('folder_self'),false);
});

test('global URL serialization preserves repositories outside the default owner',()=>{
  const f=fixture('?repo=Org%2FB');
  f.c.router.apply();
  assert.deepEqual(plain(f.state.filterRepos),['Org/B']);
  f.c.syncStateToURL();
  assert.deepEqual(new URLSearchParams(f.location.hash.split('?')[1]).getAll('repo'),['Org/B']);
  f.c.router.apply();
  assert.deepEqual(plain(f.state.filterRepos),['Org/B']);
});

test('viewer navigation persists its location in the global URL without entering a repository route',()=>{

  const f=fixture();
  f.c.navigateFileViewer('A%2FB','docs/sub');
  assert.equal(f.state.browserRepo,'A%2FB');
  assert.equal(f.state.browserRepoFull,'VoiceOfML/A%2FB');
  assert.equal(f.state.browserPath,'docs/sub');
  assert.equal(f.state.mode,'global');
  assert.equal(f.location.hash.startsWith('#/?'),true);
  const params=new URLSearchParams(f.location.hash.split('?')[1]);
  assert.equal(params.get('view'),'A%2FB');
  assert.equal(params.get('view_path'),'docs/sub');
  assert.equal(f.events.some(e=>e[0]==='replace'),true);
  f.c.navigateFileViewer(null,'ignored');
  assert.equal(f.state.browserRepo,null);
  assert.equal(f.state.browserPath,'');
  assert.equal(new URLSearchParams(f.location.hash.split('?')[1]).has('view'),false);
  f.state.leftSidebarOpen=false;f.c.navigateFileViewer('Test','',true);
  assert.equal(f.state.leftSidebarOpen,true);
  assert.equal(f.state.mode,'global');
  assert.equal(new URLSearchParams(f.location.hash.split('?')[1]).get('view'),'Test');
  assert.equal(f.location.hash.startsWith('#/Test'),false);
});

test('parse and projection preserve repository path selection and ignore unknown folder params',()=>{
  const query='?q=first&repo=A&repo=Org%2FB&repo=&ext=pdf&ext=&sort=size&folder=old&folder_self=&folder_self=x&folder_subtree=&folder_subtree=y&exact=0&exact=&local=0&history=0&mirror=0&search_folders=false&sidebar=0&filters=1&wide=1';
  const f=fixture('Test'+query);
  const parsed=plain(f.c.router.parse());
  assert.equal(parsed.mode,'global');assert.equal(parsed.repo,null);
  f.c.router.apply();
  assert.equal(f.state.mode,'global');assert.equal(f.state.repo,null);
  assert.equal(f.state.browserRepo,'Test');
  assert.equal(new URLSearchParams(f.location.hash.split('?')[1]).get('view'),'Test');
  assert.equal(f.state.query,'first');
  assert.deepEqual(plain(f.state.filterRepos),['VoiceOfML/Test','VoiceOfML/A','Org/B','VoiceOfML/']);
  assert.deepEqual(plain(f.state.filterExtensions),[]);
  assert.equal(f.state.sort,'size');
  assert.deepEqual(plain(f.state.filterFolderSelfs),[]);
  assert.deepEqual(plain(f.state.filterFolderSubtrees),['@Test','@A','@B']);
  assert.equal(f.state.exact,true);assert.equal(f.state.searchFolders,false);
  assert.equal(f.state.recordHistory,false);assert.equal(f.state.useMirrorLinks,false);
  assert.equal(f.state.leftSidebarOpen,false);assert.equal(f.state.rightSidebarOpen,true);
  assert.equal(f.state.useLocalMode,false);
  assert.equal(f.state.browserPath,'');
  assert.equal(f.location.hash.startsWith('#/?'),true);
  assert.equal(new URLSearchParams(f.location.hash.split('?')[1]).has('path'),false);
});

test('initial-only saved extensions, Unicode limit, IME draft and default flags survive host commits',()=>{
  const f=fixture('?q='+encodeURIComponent('😀'.repeat(257)));
  f.c.searchComposing=true;f.c.router.apply();
  assert.equal(Array.from(f.state.query).length,256);assert.equal(f.state.query,'😀'.repeat(256));
  assert.deepEqual(plain(f.state.filterExtensions),['pdf']);
  assert.equal(f.events.some(e=>e[0]==='input'),false);assert.equal(f.events.filter(e=>e[0]==='loadExt').length,1);
  assert.equal(f.events.filter(e=>e[0]==='saveExt').length,0);
  for(const key of ['searchFolders','exact','recordHistory','useMirrorLinks','leftSidebarOpen']) assert.equal(f.state[key],true);
  assert.equal(f.state.rightSidebarOpen,false);
  f.c.router.apply();assert.deepEqual(plain(f.state.filterExtensions),[]);
  assert.equal(f.events.filter(e=>e[0]==='saveExt').length,1);
  const saved=f.events.find(e=>e[0]==='saveExt')[1];assert.equal(saved.query,'😀'.repeat(256));
});

test('viewer state survives route application and changed search views cancel active work',()=>{
  const f=fixture('?q=hello&ext=txt');
  f.c.router.apply();
  f.state.browserRepo='A';f.state.browserRepoFull='VoiceOfML/A';f.state.browserPath='docs';f.events.length=0;
  f.location.hash=f.location.hash.replace('ext=txt','ext=txt&path=legacy&view=A&view_path=docs');
  f.c.router.apply();
  assert.equal(f.state.browserRepo,'A');assert.equal(f.state.browserPath,'docs');
  for(const forbidden of ['intent','controls','reader','cancel']) assert.equal(f.events.some(e=>e[0]===forbidden),false,forbidden);
  for(const edge of ['cancel','position']){
    f.events.length=0;f.location.hash='#/?q=changed';
    f.c.cancelActiveSearch=()=>{f.events.push(['cancel']);return edge!=='cancel';};
    f.c.cancelPositionRestore=()=>{f.events.push(['position']);f.c.searchId++;};
    f.c.router.apply();assert.equal(f.events.some(e=>e[0]==='persist'),false);assert.equal(f.events.some(e=>e[0]==='ui'),false);
  }
});

test('size controls preserve the exact restored minimum when editing only the maximum', () => {
  const f = fixture('?ext=txt&min_size=1500B&max_size=1MB');
  vm.runInContext(fs.readFileSync('static/search/results/presentation/size-format.js', 'utf8'), f.c);
  for (const path of ['domain/ownership.js', 'application/controller.js'])
    vm.runInContext(fs.readFileSync('static/search/input/' + path, 'utf8'), f.c);
  const timers = new Map();
  let next = 0, controlState, filterRuns = 0;
  for (const name of ['searchInput', 'filterMinSize', 'filterMaxSize', 'filterMinUnit', 'filterMaxUnit'])
    f.dom[name] = Object.assign(new EventTarget(), {value: ''});
  const controller = f.c.VoiceOfMLSearchInput.create({input: f.dom.searchInput, navigation: new EventTarget(),
    ownership: f.c.VoiceOfMLSearchInputOwnership,
    clock: {setTimeout(fn, ms) {timers.set(++next, {fn, ms}); return next;}, clearTimeout(id) {timers.delete(id);}},
    canSubmit: () => !f.c.readerHost.overlay, onState: state => {controlState = state;},
    filterSearch: () => {filterRuns++; f.c.syncStateToURL();},
    size: {min: f.dom.filterMinSize, max: f.dom.filterMaxSize, minUnit: f.dom.filterMinUnit, maxUnit: f.dom.filterMaxUnit,
      read: () => [f.state.filterMinSize, f.state.filterMaxSize], format: f.c.bytesToDisplay,
      commit: (min, max) => {f.state.filterMinSize = min; f.state.filterMaxSize = max;}}
  });
  f.c.searchInputController = controller;
  controller.mount();
  f.c.router.apply();
  assert.equal(f.state.filterMinSize, 1500);
  assert.deepEqual([f.dom.filterMinSize.value, f.dom.filterMinUnit.value], ['1500', 'B']);
  assert.deepEqual([f.dom.filterMaxSize.value, f.dom.filterMaxUnit.value], ['1', 'MB']);
  f.dom.filterMaxSize.value = '2'; f.dom.filterMaxSize.dispatchEvent(new Event('input'));
  const pendingSize = controlState.sizeTimer;
  controller.scheduleFilter();
  const pendingFilter = controlState.filterTimer;
  f.c.router.apply(true);
  assert.equal(f.dom.filterMaxSize.value, '2');
  assert.equal(controlState.sizeTimer, pendingSize);
  assert.equal(controlState.filterTimer, pendingFilter);
  assert.equal(timers.get(pendingSize).ms, 500);
  assert.equal(timers.get(pendingFilter).ms, 0);
  f.c.readerHost.overlay = {};
  timers.get(pendingFilter).fn();
  assert.equal(controlState.filterTimer, null);
  assert.equal(filterRuns, 1, 'Reader blocks query input but not a committed filter search');
  f.c.readerHost.overlay = null;
  timers.get(pendingSize).fn();
  assert.deepEqual([f.state.filterMinSize, f.state.filterMaxSize], [1500, 2097152]);
  const params = new URLSearchParams(f.location.hash.split('?')[1]);
  assert.equal(f.c.parseSizeStr(params.get('min_size')), 1500);
  assert.equal(f.c.parseSizeStr(params.get('max_size')), 2097152);
  assert.equal(f.c.formatSize(1500), '1.5 KB');
});

test('URL sync guards Reader and commits URL before persistence, including unchanged URLs',()=>{
  const f=fixture();f.c.readerHost.overlay={};f.c.syncStateToURL();assert.deepEqual(f.events,[]);
  f.c.readerHost.overlay=null;f.c.syncStateToURL();
  assert.equal(f.events[0][0],'replace');assert.deepEqual(f.events[0][1],{entry:7});assert.equal(f.events.at(-1)[0],'persist');
  assert.equal(f.c.appliedRouteHash,f.location.hash);
  f.events.length=0;f.c.syncStateToURL();assert.deepEqual(f.events.map(e=>e[0]),['persist']);
});
