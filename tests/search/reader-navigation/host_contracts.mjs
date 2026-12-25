import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import {APP_DEPENDENCIES, stripBundledScripts} from '../../../scripts/build/compose_app.mjs';
import {installSourcePrecachePaths} from '../../support/shell_assets.mjs';

const paths = ['search/reader-host/presentation/return-position.js', 'search/reader-host/application/host.js'];
function context(values = {}) {
  const c = vm.createContext({URL, URLSearchParams, ...values});
  for (const path of paths) vm.runInContext(fs.readFileSync('static/' + path, 'utf8'), c);
  return c;
}

test('reader host dependencies are composed, cached and loaded before the app', async () => {
  const precache = await installSourcePrecachePaths('/search/static/');
  const html = fs.readFileSync('static/index.html', 'utf8'), c = context();
  vm.runInContext(fs.readFileSync('static/reader-resources.js', 'utf8'), c);
  for (const path of paths) {
    assert.ok(APP_DEPENDENCIES.indexOf(path) > APP_DEPENDENCIES.indexOf('search/reader-host/application/navigation.js'));
    assert.ok(html.indexOf(path) > html.indexOf('search/reader-host/application/navigation.js'));
    assert.ok(html.indexOf(path) < html.indexOf('static/app.js'));
    assert.ok(!stripBundledScripts(html).includes(path));
    assert.equal(precache.filter(file => file === path).length, 1, path);
    for (const site of ['github', 'huggingface']) assert.ok(c.VoiceOfMLReaderResources.buildFiles(site).includes(path));
  }
});

test('return position owns scroll cancellation and retires queued route restores', () => {
  const frames = [], writes = [];
  const location = new URL('https://example.test/search/');
  const c = context({location, requestAnimationFrame: fn => frames.push(fn)});
  let view = {hasContainer:true, containerHeight:100, resultCount:5}, position, render;
  const deps = {readView:()=>view, getViewKey:()=> 'view', ensureHeights(){}, getOffset:i=>i*100,
    getTotalHeight:()=>500, setTop:top=>{writes.push(top);position.cancelOnScroll();}, getTop:()=>110,
    invalidateWindow(){}, renderVisible:()=>render?.(), updateTrack(){}};
  position = c.VoiceOfMLReaderReturn.create(deps);
  const saved = {route:location.href,viewKey:'view',index:1,offset:10,top:110,focus:null};
  position.setScroll(saved);
  position.restore();
  assert.deepEqual(writes,[110], 'synchronous scroll event cannot cancel the active restoration');
  view = {...view,resultCount:0};
  position.setScroll(saved);position.restore();
  position.invalidate();view.resultCount=5;
  while(frames.length) frames.shift()();
  assert.deepEqual(writes,[110], 'route invalidation retires callbacks already queued');
  position.cancelOnScroll();assert.equal(position.scroll,null);
  render=()=>writes.push('new renderer');
  position.setScroll(saved);position.restore();
  assert.equal(writes.at(-1),'new renderer','effects resolve the current host hook');
});

test('handoff requires the matching session token and yields to input ownership', () => {
  for (const mode of ['valid','missing-token','blocked-storage','input','new-route']) {
    const frames=[],listeners=new Map(),writes=[],focused=[];
    const location=new URL('https://example.test/search/');
    class Input { focus(options){focused.push(options);} setSelectionRange(...args){focused.push(args);} }
    const input=new Input(),body={};
    const saved={route:location.href,viewKey:'view',index:0,offset:3,top:3,
      focus:{id:'query',start:1,end:3,direction:'backward'}};
    const readerUrl='https://example.test/reader?nav=token';
    const stored=new Map([
      ['reader-navigation-restore',JSON.stringify({returnUrl:location.href,readerUrl})],
      ['reader-return:token',location.href]
    ]);
    if(mode==='missing-token') stored.delete('reader-return:token');
    const c=context({location,HTMLInputElement:Input,requestAnimationFrame:fn=>frames.push(fn),
      sessionStorage:{getItem(key){if(mode==='blocked-storage') throw Error('blocked');return stored.get(key);},removeItem:key=>stored.delete(key)},
      document:{body,activeElement:body,getElementById:()=>input,
        addEventListener:(type,fn)=>listeners.set(type,fn),removeEventListener:type=>listeners.delete(type)}});
    let revision=1;
    const position=c.VoiceOfMLReaderReturn.create({
      readView:()=>({hasContainer:true,containerHeight:100,resultCount:1,total:1,loading:false,loadedPage:1,
        positionRestore:{key:'view',preview:true},routeRevision:revision}),
      hasResult:()=>true,getViewKey:()=> 'view',ensureHeights(){},getOffset:()=>0,getTotalHeight:()=>500,
      setTop:top=>writes.push(top),getTop:()=>3,invalidateWindow(){},renderVisible(){},updateTrack(){},
      handoffReady:saved=>position.ready(saved),restoreScroll:(rendered,top)=>position.restore(rendered,top)
    });
    position.restoreHandoff({saved:()=>({readerUrl,returnScroll:saved}),parse:raw=>new URL(raw)});
    if(mode==='input') listeners.get('input')();
    if(mode==='new-route') revision++;
    while(frames.length) frames.shift()();
    assert.equal(listeners.size,0,'interaction listeners are released');
    if(mode==='valid') {
      assert.deepEqual(writes,[3]);
      assert.equal(focused[0].preventScroll,true);
      assert.deepEqual(focused[1],[1,3,'backward']);
    } else {assert.deepEqual(writes,[]);assert.deepEqual(focused,[]);}
  }
});

test('a stale close watchdog cannot recover a later close of the same parked frame', () => {
  const location = new URL('https://example.test/search/');
  const history = {state: {voiceReaderOverlay: true}, back() {}};
  const timers = [], recoveries = [];
  const c = context({location, history, setTimeout: callback => timers.push(callback)});
  const frame = {src: '', contentWindow: {}};
  const navigation = {
    mount(url) { frame.src = url.href; return frame; },
    unmount() {}, persistProgress() {}, dismiss() {},
    accepts: event => event.origin === location.origin && event.source === frame.contentWindow,
    showCloseRecovery: url => recoveries.push(url),
    isOwnedReaderState: state => !!state?.voiceReaderOverlay,
    defaultSearchUrl: () => location.origin + '/search/',
    stripReaderParam: raw => raw, readerParamUrl: () => null, pruneStaleSession() {}
  };
  const host = c.VoiceOfMLReaderHost.create({hashRoute:true, position:{}, createNavigation:() => navigation});
  const message = {origin: location.origin, source: frame.contentWindow, data: {type: 'voice-reader-close'}};
  const reader = new URL('/search/static/reader.html', location);
  const readerEntry = query => {
    reader.searchParams.set('return', '/search/?q=' + query);
    host.openReaderOverlay(reader, false);
    host.handleReaderMessage(message);
  };
  readerEntry('old');
  host.closeReaderOverlay(false, false);
  readerEntry('current');
  assert.equal(host.overlay, frame);
  assert.equal(host.closing, true);
  assert.equal(timers.length, 2);
  timers[0]();
  assert.deepEqual(recoveries, []);
  timers[1]();
  assert.deepEqual(recoveries, ['https://example.test/search/?q=current']);
});

test('host release is synchronous and disposal reentry keeps the newer reader', () => {
  for (const hashRoute of [false,true]) {
    const location = new URL('https://example.test' + (hashRoute ? '/search/' : '/'));
    const history = {state:null,replaceState(state, unused, url){this.state=state;location.href=url;}};
    const c = context({location,history});
    let scroll=null,host,onUnmount,focuses=0,restores=0;
    const position = {get scroll(){return scroll;},setScroll:value=>{scroll=value;}};
    const navigation = {parse:raw=>new URL(raw,location),mount:url=>({src:url.href,contentWindow:{}}),
      unmount(){onUnmount?.();return {isConnected:true,focus(){focuses++;}};},remember(){},
      accepts:event=>!!host.overlay && event.origin===location.origin && event.source===host.overlay.contentWindow,
      isOwnedReaderState:state=>!!state?.voiceReaderOverlay,
      defaultSearchUrl:()=>location.origin+'/search/',stripReaderParam:raw=>raw,
      readerParamUrl:()=>null,pruneStaleSession(){}};
    const deps = {hashRoute,position,createNavigation:()=>navigation,getViewKey:()=> 'view',
      currentParams:()=>new URLSearchParams('q=opening'),
      captureScroll:()=>null,saveSnapshot:()=>null,restoreScroll:()=>restores++,
      openOverlay:(...args)=>host.openReaderOverlay(...args),closeOverlay:(...args)=>host.closeReaderOverlay(...args),
      reconcile:()=>host.reconcileSearchDestination(),routeChanged:()=>false,applyTheme(){throw Error('unexpected theme');}};
    host=c.VoiceOfMLReaderHost.create(deps);
    host.openReaderOverlay(new URL('/reader?id=old',location));
    const first=host.overlay;
    host.handleReaderMessage({origin:'https://other.test',source:first.contentWindow,data:{type:'voice-reader-theme',theme:'dark'}});
    host.handleReaderMessage({origin:location.origin,source:{},data:{type:'voice-reader-theme',theme:'dark'}});
    assert.equal(host.overlay,first);
    onUnmount=()=>{assert.equal(host.overlay,null);host.openReaderOverlay(new URL('/reader?id=new',location),false);};
    host.restoreReaderOverlay({voiceReaderOverlay:true,readerUrl:'/reader?id=stale'});
    assert.equal(new URL(host.overlay.src).searchParams.get('id'),'new');
    assert.equal(restores,0);assert.equal(focuses,0);
    onUnmount=null;host.closeReaderOverlay();
    assert.equal(host.overlay,null);assert.equal(restores,1);assert.equal(focuses,1);
  }
});

test('reader return state preserves viewer url parameters and repository paths', () => {
  const location = new URL('https://example.test/search/');
  const c = context({location});
  const host = c.VoiceOfMLReaderHost.create({hashRoute: true, position: {},
    createNavigation: () => ({})});
  assert.ok(host.keys.includes('view'));
  assert.ok(host.keys.includes('view_path'));
  assert.equal(host.normalizeReaderReturnUrl('/search/index.html#/Repo?view=Repo&view_path=docs'),
    'https://example.test/search/index.html#/Repo?view=Repo&view_path=docs');
});

test('shared reader location opens standalone while stale overlay state stays rejected', () => {
  const location = {origin: 'https://example.test', href: 'https://example.test/search/?q=1&reader=x', replace(url) { replaced.push(url); }};
  const state = {value: null}, replaced = [], historyWrites = [];
  let pruned = 0;
  const history = {
    get state() { return state.value; },
    replaceState(value, unused, url) { historyWrites.push({value, url}); state.value = value; }
  };
  const navigation = {
    readerParamUrl: () => new URL('/static/reader.html?url=book&ext=txt&nav=old', location.origin),
    stripReaderParam: () => 'https://example.test/search/?q=1',
    isOwnedReaderState: () => false,
    pruneStaleSession: () => { pruned++; }
  };
  const c = context({location, history});
  const host = c.VoiceOfMLReaderHost.create({
    position: {}, createNavigation: () => navigation, getViewKey: () => 'view',
    currentParams: () => new URLSearchParams(), captureScroll: () => null, saveSnapshot: () => null,
    restoreScroll() {}, openOverlay() {}, closeOverlay() {}, reconcile() {},
    routeChanged: () => false, applyTheme() {}
  });
  const standalone = 'https://example.test/static/reader.html?url=book&ext=txt&return=https%3A%2F%2Fexample.test%2Fsearch%2F%3Fq%3D1';
  for (const shared of [null, {foreign: true}, undefined]) {
    state.value = shared;
    assert.equal(host.restoreReaderFromLocation(), true);
    assert.deepEqual(replaced, [standalone]);
    replaced.length = 0;
  }
  assert.equal(pruned, 0);
  state.value = {voiceReaderOverlay: true};
  assert.equal(host.restoreReaderFromLocation(), false);
  assert.deepEqual(replaced, []);
  assert.deepEqual(historyWrites, [{value: null, url: 'https://example.test/search/?q=1'}]);
  assert.equal(pruned, 1);
});
