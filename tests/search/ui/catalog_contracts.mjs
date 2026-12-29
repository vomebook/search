import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { readSearchAppSource } from '../../support/search_app_source.js';
import test from 'node:test';
import {APP_DEPENDENCIES} from '../../../scripts/build/compose_app.mjs';

const space = fs.existsSync('pyrightconfig.json');
const app = readSearchAppSource(process.cwd());
const turn = () => new Promise(resolve => setImmediate(resolve));
const plain = value => JSON.parse(JSON.stringify(value));
const slice = (source, start, end) => source.slice(source.indexOf(start), source.indexOf(end));
function fixture(baseline = false) {
  const calls = [], workers = [], timers = new Map();
  let nextTimer = 0;
  const c = vm.createContext({AbortController, Map, console, clock: 0,
    apiAvailable: true, API_BASE: 'https://metadata.test', WORKER_REQUEST_TIMEOUT: 60000,
    noteApiSuccess() { c.successes++; }, noteApiFailure() { c.failures++; }, successes: 0, failures: 0,
    setTimeout(fn, delay) { const id = ++nextTimer; timers.set(id, {fn, delay}); return id; },
    clearTimeout(id) { timers.delete(id); },
    fetch(url, options) { return new Promise((resolve, reject) => calls.push({url, options, resolve, reject})); },
    corpusWorkerRequest(type, payload, timeout) {
      return new Promise(resolve => workers.push({type, payload, timeout, resolve}));
    },
  });
  vm.runInContext(fs.readFileSync('static/search/requests/infrastructure/response-cache.js', 'utf8'), c);
  vm.runInContext('Date.now = () => clock', c);
  const old = baseline && fs.readFileSync(process.env.CATALOG_BASELINE_ROOT + '/static/app.js', 'utf8');
  const source = old || app;
  if (space) {
    vm.runInContext(`function abortSignalWithTimeout(_, timeout) {
      const controller = new AbortController(); const id = setTimeout(() => controller.abort(), timeout);
      return {signal:controller.signal, cleanup:()=>clearTimeout(id)};
    }`, c);
    vm.runInContext(slice(source, 'async function fetchJsonWithTimeout(', old ? 'function readInitialSearchView()' : 'function readInitialSearchView()'), c);
  } else {
    vm.runInContext(slice(source, 'async function fetchJsonWithTimeout(', 'async function fetchWithTimeout('), c);
  }
  if (old) {
    if (space) {
      vm.runInContext('const sidebarInitialCache = new Map(), sidebarInitialPending = new Map();\n' +
        'const API = {\n' + slice(old, '  async getRepos()', 'function sidebarInitialUrlForRepo(') +
        slice(old, 'function sidebarInitialUrlForRepo(', '/** @param {unknown} value */') +
        '\nglobalThis.owner = API; globalThis.catalog = {sidebarInitialCache, sidebarInitialPending};', c);
    } else {
      vm.runInContext('const folderTreeCache = new Map();\n' + slice(old, 'let repoApiCache = null;', 'let sidebarScroll;') +
        slice(old, 'function normalizeSidebarPayload(', 'function getCurrentExtensionCounts()') +
        slice(old, 'const folderContentsCache = new BoundedResponseCache', 'const STATE = {') +
        '\nglobalThis.catalog = {folderTreeCache, folderContentsCache, browserApiCache, browserApiPending, sidebarInitialCache, sidebarInitialPending, extensionApiCache, extensionApiPending};', c);
    }
  } else {
    for (const file of ['domain/sidebar-payload', 'application/client']) {
      vm.runInContext(fs.readFileSync(`static/search/catalog/${file}.js`, 'utf8'), c);
    }
    if (space) {
      vm.runInContext(slice(app, 'const catalog = VoiceOfMLCatalogClient.create(', 'const API = {') +
        'const API = {\n' + slice(app, '  getRepos()', 'function loadSidebarInitial(') +
        app.match(/^function loadSidebarInitial\([^\n]+$/m)[0] + '\nglobalThis.owner = API; globalThis.catalog = catalog;', c);
    } else {
      vm.runInContext(slice(app, 'const catalog = VoiceOfMLCatalogClient.create(', 'function warmConnection(force)') +
        '\nglobalThis.catalog = catalog;', c);
      c.fetchFolderTree = (...args) => c.catalog.fetchFolderTree(...args);
    }
  }
  const invoke = (name, ...args) => space && name !== 'loadSidebarInitial'
    ? c.owner[name](...args) : c[name](...args);
  return {c, calls, workers, timers, invoke,
    repos: () => invoke(space ? 'getRepos' : 'fetchRepos'),
    extensions: repo => invoke(space ? 'getExtensions' : 'fetchExtensions', repo),
    folders: repo => invoke(space ? 'getFolders' : 'fetchFolderTree', repo),
    contents: (repo, path = '') => invoke(space ? 'getContents' : 'fetchFolderContents', repo, path),
    reply(index, value, status = 200) { calls[index].resolve({ok:status === 200, status, json:async () => value}); },
    settleBootstrap(value = null) { if (space) c.owner.getBootstrap = async () => value; },
  };
}

for (const baseline of process.env.CATALOG_BASELINE_ROOT ? [false, true] : [false]) {
const label = `catalog ${space ? 'Space' : 'Pages'} ${baseline ? 'baseline' : 'current'}`;
test(label + ' repo/body waiters share requests and failures release retry', async () => {
  const f = fixture(baseline); f.settleBootstrap();
  const a = f.repos(), b = f.repos(); await turn();
  assert.equal(f.calls.length, 1); assert.match(f.calls[0].url, /\/api\/repos$/);
  let body; f.calls[0].resolve({ok:true, json:() => new Promise(resolve => { body = resolve; })});
  await turn(); const d = f.repos(); assert.equal(f.calls.length, 1);
  body({error:'malformed'});
  const failed = await Promise.allSettled([a, b, d]);
  assert.equal(failed.every(result => space ? result.status === 'rejected' : result.value === null), true);
  const retry = f.repos(); await turn(); f.reply(1, []); assert.deepEqual(plain(await retry), []);
  assert.deepEqual(plain(await f.repos()), []); assert.equal(f.calls.length, 2);
  assert.equal(f.timers.size, 0);
  if (!space) assert.equal(f.c.failures, 1);
});
test(label + ' contents waiters preserve URL, retry, cache TTL and lazy receiver ownership', async () => {
  const f = fixture(baseline);
  if (space) assert.equal(f.c.owner._browserCache, undefined);
  const a = f.contents('owner/repo', 'a b/#'), b = f.contents('owner/repo', 'a b/#');
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].url, space ? '/api/folders/owner/repo/contents?path=a%20b%2F%23' : 'https://metadata.test/api/folders/owner%2Frepo/contents?path=a%20b%2F%23');
  f.reply(0, null, 503);
  const failed = await Promise.allSettled([a,b]);
  assert.equal(failed.every(result => space ? result.status === 'rejected' : result.value === null), true);
  const retry = f.contents('owner/repo', 'a b/#'); const data = {folders:[], files:[]}; f.reply(1, data);
  assert.equal(await retry, data); assert.equal(await f.contents('owner/repo', 'a b/#'), data);
  async function miss(path) {
    const index = f.calls.length;
    const pending = f.contents('owner/repo', path);
    assert.equal(f.calls.length, index + 1, `expected request for ${path}`);
    f.reply(index, data);
    assert.equal(await pending, data);
  }
  for (let i = 0; i < 200; i++) await miss('key' + i);
  await miss('a b/#'); // The 201st entry evicted the original request.
  const before = f.calls.length;
  assert.equal(await f.contents('owner/repo', 'key199'), data);
  assert.equal(f.calls.length, before);
  f.c.clock = 300000;
  await miss('key199');
  await miss('');
  assert.ok(f.calls.at(-1).url.endsWith('/contents')); assert.equal(f.timers.size, 0);
  if (space) {
    const receiver = {getBootstrap:async () => null};
    const pending = f.c.owner.getContents.call(receiver, 'other', ''); f.reply(f.calls.length - 1, data); await pending;
    assert.equal(receiver._browserCache.get('other|'), data);
    assert.equal(f.c.owner._browserCache.has('other|'), false);
  } else {
    f.c.apiAvailable = false;
    assert.equal(await f.contents('owner/repo'), null);
  }
});
test(label + ' sidebar directory payloads load one subtree bundle and feed browser cache', async () => {
  if (baseline) return;
  const f = fixture(false);
  const base = space ? '/static/sidebar-static/A/' : '/search/static/sidebar-static/A/';
  const start = path => space ? f.c.owner.loadStaticContents('VoiceOfML/A', path) : f.c.catalog.loadStaticContents('VoiceOfML/A', path);
  const read = path => space ? f.c.owner.browserContents('VoiceOfML/A', path) : f.c.catalog.browserContents('VoiceOfML/A', path);
  const tree = path => space ? f.c.owner.loadStaticTree('VoiceOfML/A', path) : f.c.catalog.loadStaticTree('VoiceOfML/A', path);
  assert.equal(await (space ? f.c.owner.loadStaticContents('', '') : f.c.catalog.loadStaticContents('', '')), null);
  assert.equal(f.calls.length, 0);
  const first = start('docs');
  const duplicate = start('docs');
  await turn();
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].url, base + 'p646f6373.bundle.json');
  f.reply(0, {repo: 'VoiceOfML/A', path: 'docs', generation: 'g1', entries: {
    docs: {folders: [{n: 'sub', c: 2}], files: [{n: 'readme', e: 'txt', s: 10, o: 5}],
      node: {name: 'docs', path: 'docs', count: 5, hasDirectFiles: true, hasChildren: true,
        showSelfToggle: true, children: [{name: 'sub', path: 'docs/sub', count: 2, hasDirectFiles: false,
          hasChildren: true, showSelfToggle: true}]}},
    'docs/sub': {folders: [], files: [{n: 'book', e: 'pdf', s: 20}],
      node: {name: 'sub', path: 'docs/sub', count: 1, hasDirectFiles: true, hasChildren: false,
        showSelfToggle: true, children: []}},
  }});
  await first;
  await duplicate;
  const preview = read('docs');
  assert.deepEqual(plain(preview), {repo: 'VoiceOfML/A', path: 'docs', folders: [{name: 'sub', path: 'docs/sub', count: 2}],
    files: [{name: 'readme', ext: 'txt', size: 10, link: ''}]});
  assert.deepEqual(plain(read('docs/sub')), {repo: 'VoiceOfML/A', path: 'docs/sub', folders: [],
    files: [{name: 'book', ext: 'pdf', size: 20, link: ''}]});
  assert.equal(f.calls.length, 1);
  const shallow = await tree('docs');
  assert.deepEqual(plain(shallow), {name: 'docs', path: 'docs', count: 5, hasDirectFiles: true, hasChildren: true,
    showSelfToggle: true, children: [{name: 'sub', path: 'docs/sub', count: 2, hasDirectFiles: false,
      hasChildren: true, showSelfToggle: true, children: []}]});
  const second = start('docs/sub');
  assert.equal(await second !== null, true);
  assert.equal(f.calls.length, 1);
  const decoded = start('decoded'); await turn();
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1].url, base + 'p6465636f646564.bundle.json');
  f.reply(1, {repo: 'VoiceOfML/A', path: 'decoded', generation: 'g1', entries: {
    decoded: {folders: [{n: 'sub', c: 2}], files: [{n: 'book', e: 'pdf', s: 20, p: '0/7/book.pdf'}],
      node: {name: 'decoded', path: 'decoded', count: 2, hasDirectFiles: true, hasChildren: true,
        showSelfToggle: true, children: []}},
  }});
  await decoded;
  assert.deepEqual(plain(read('decoded')), {repo: 'VoiceOfML/A', path: 'decoded',
    folders: [{name: 'sub', path: 'decoded/sub', count: 2}],
    files: [{name: 'book', ext: 'pdf', size: 20, link: '', storage: '0/7/book.pdf'}]});
  const before = f.calls.length;
  assert.deepEqual(plain(await f.contents('VoiceOfML/A', 'docs')), plain(preview));
  assert.equal(f.calls.length, before);
  assert.equal(read('missing'), null);
  const missing = start('missing'); await turn();
  assert.equal(f.calls.length, before + 1);
  assert.equal(f.calls[before].url, base + 'p6d697373696e67.bundle.json');
  f.reply(before, null);
  await turn();
  assert.equal(f.calls.length, before + 2);
  assert.equal(f.calls[before + 1].url, base + 'p6d697373696e67.json');
  f.reply(before + 1, null);
  assert.equal(await missing, null);
  assert.equal(read('missing'), null);
});
test(label + ' extension empty inventory, copy and concurrent behavior remain site-specific', async () => {
  const f = fixture(baseline); f.settleBootstrap({extensions:[]});
  if (space) { assert.deepEqual(plain(await f.extensions(null)), []); assert.equal(f.calls.length, 0); }
  const a = f.extensions('owner/repo'), b = f.extensions('owner/repo'); await turn();
  assert.equal(f.calls.length, space ? 2 : 1);
  assert.equal(f.calls[0].url, space ? '/api/extensions?repo=owner/repo' : 'https://metadata.test/api/extensions?repo=owner%2Frepo');
  f.reply(0, []); if (space) f.reply(1, []);
  assert.deepEqual(plain(await a), []); const value = await b; assert.deepEqual(plain(value), []);
  value.push({name:'selected-only'});
  const cached = await f.extensions('owner/repo');
  assert.equal(cached.length, space ? 1 : 0);
  cached.push({name:'mutated-cache-read'});
  assert.equal((await f.extensions('owner/repo')).length, space ? 2 : 0);
});
test(label + ' sidebar bootstrap/static fallback coalesces and projects file metadata', async () => {
  const f = fixture(baseline); f.settleBootstrap();
  const a = f.invoke('loadSidebarInitial', 'owner/repo'), b = f.invoke('loadSidebarInitial', 'owner/repo');
  await turn(); assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].url, (space ? '' : '/search') + '/data/sidebar/repos/owner%2Frepo.json');
  const raw = {repo:'owner/repo', path:'root', folders:[{n:'child',c:2}], files:[{n:'a',e:'txt',t:1,s:0},{}]};
  f.reply(0, raw); const result = await a;
  assert.equal(await b, result); assert.equal(await f.invoke('loadSidebarInitial', 'owner/repo'), result);
  assert.deepEqual(plain(result), {repo:'owner/repo',path:'root',folders:[{name:'child',path:'child',count:2}],files:[
    {name:'a',ext:'txt',...(baseline ? {hasTxt:true} : {}),size:0,link:''},
    {name:'',ext:'',...(baseline ? {hasTxt:false} : {}),size:'',link:''}]});
  const global = {repos:[]}; f.settleBootstrap({sidebar:global});
  const pending = f.invoke('loadSidebarInitial', null); await turn();
  if (!space) f.reply(1, global);
  assert.equal(await pending, global); assert.equal(f.calls.length, space ? 1 : 2);
});
test(label + ' storage paths and lazy trees survive static directory payloads', async () => {
  if (baseline) return;
  const f = fixture(false); f.settleBootstrap();
  const pending = f.invoke('loadSidebarInitial', 'owner/repo'); await turn();
  f.reply(0, {repo:'owner/repo', path:'', folders:[{n:'中文目录',c:1}],
    files:[{n:'第一篇文章',e:'txt',t:0,s:5,p:'0/7/000000.txt'}]});
  const normalized = plain(await pending);
  assert.equal(normalized.files[0].storage, '0/7/000000.txt');
  const start = path => space ? f.c.owner.loadStaticContents('VoiceOfML/A', path) : f.c.catalog.loadStaticContents('VoiceOfML/A', path);
  const read = path => space ? f.c.owner.browserContents('VoiceOfML/A', path) : f.c.catalog.browserContents('VoiceOfML/A', path);
  const base = space ? '/static/sidebar-static/A/' : '/search/static/sidebar-static/A/';
  const docs = start('docs'); await turn();
  assert.equal(f.calls[1].url, base + 'p646f6373.bundle.json');
  f.reply(1, {repo:'VoiceOfML/A', path:'docs', generation:'g1', entries:{
    docs: {folders:[], files:[{n:'第一篇文章',e:'txt',s:5,p:'0/7/000000.txt'}],
      node:{name:'docs', path:'docs', count:1, hasDirectFiles:true, hasChildren:false, showSelfToggle:true, children:[]}},
  }});
  await docs;
  assert.equal(plain(read('docs')).files[0].storage, '0/7/000000.txt');
  const encodedRestart = start('docs');
  assert.equal(f.calls.length, 2);
  assert.equal(await encodedRestart !== null, true);
  const nested = start('中文目录/第一篇文章'); await turn();
  assert.equal(f.calls.length, 3);
  assert.equal(f.calls[2].url, base + 'pe4b8ade69687e79baee5bd95.bundle.json');
  f.reply(2, {repo:'VoiceOfML/A', path:'中文目录', generation:'g1', entries:{
    '中文目录/第一篇文章': {folders:[], files:[],
      node:{name:'第一篇文章', path:'中文目录/第一篇文章', count:0, hasDirectFiles:false, hasChildren:false,
        showSelfToggle:true, children:[]}},
  }});
  assert.deepEqual(plain(await nested), {repo:'VoiceOfML/A', path:'中文目录/第一篇文章', folders:[], files:[]});
});
test(label + ' malformed metadata is never cached and normalization failures permit retry', async () => {
  const f = fixture(baseline); f.settleBootstrap();
  const folder = f.folders('owner/repo'); f.reply(0, {error:'invalid'});
  if (space) await assert.rejects(folder, /Invalid metadata/); else assert.equal(await folder, null);
  const retry = f.folders('owner/repo'); f.reply(1, []); assert.deepEqual(plain(await retry), []);
  const sidebar = f.invoke('loadSidebarInitial', 'bad'); await turn(); f.reply(2, {folders:{}});
  assert.equal(await sidebar, null);
  const again = f.invoke('loadSidebarInitial', 'bad'); await turn(); f.reply(3, {folders:[],files:[]});
  assert.deepEqual(plain(await again), {repo:'',path:'',folders:[],files:[]});
  if (space) {
    const invalid = f.contents('bad'); f.reply(4, {folders:[]}); await assert.rejects(invalid, /Invalid folder contents/);
    assert.equal(f.c.owner._browserCache.has('bad|'), false); assert.equal(f.c.owner._browserPending.size, 0);
  } else {
    const local = f.invoke('getFolderContents', 'owner/repo', '');
    assert.deepEqual(plain(f.workers[0].payload), {repo:'owner/repo',path:''});
    assert.equal(f.workers[0].type, 'folder-contents'); assert.equal(f.workers[0].timeout, 60000);
    const data = {folders:[],files:[]}; f.workers[0].resolve(data); assert.equal(await local, data);
    assert.equal(await f.invoke('getFolderContents','owner/repo',''),data);
    const cache = f.c.catalog.folderContentsCache;
    for (let i=0;i<101;i++) cache.set('local'+i,data);
    assert.equal(cache.size,100); assert.equal(cache.has('local0'),false);
    f.c.clock=300000; assert.equal(cache.has('local100'),false);
  }
});
test(label + ' offline navigation still requests Service Worker cached static sidebar payload', async () => {
  if (baseline) return;
  const f = fixture(false);
  f.c.navigator = {onLine: false};
  const start = path => space ? f.c.owner.loadStaticContents('VoiceOfML/A', path) : f.c.catalog.loadStaticContents('VoiceOfML/A', path);
  const pending = start('docs');
  const base = space ? '/static/sidebar-static/A/' : '/search/static/sidebar-static/A/';
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].url, base + 'p646f6373.bundle.json');
  f.reply(0, {repo: 'VoiceOfML/A', path: 'docs', generation: 'g1', entries: {
    docs: {folders: [], files: [{n: 'cached', e: 'txt', s: 3}], node: {name: 'docs', path: 'docs', count: 1,
      hasDirectFiles: true, hasChildren: false, showSelfToggle: true, children: []}}}});
  const result = await pending;
  assert.deepEqual(plain(result).files.map(file => file.name), ['cached']);
});
test(label + ' sidebar bundle cache keeps a bounded LRU of recent subtrees', async () => {
  if (baseline) return;
  const f = fixture(false);
  const load = path => space ? f.c.owner.loadStaticContents('VoiceOfML/A', path) : f.c.catalog.loadStaticContents('VoiceOfML/A', path);
  const read = path => space ? f.c.owner.browserContents('VoiceOfML/A', path) : f.c.catalog.browserContents('VoiceOfML/A', path);
  const bundleFor = top => ({repo: 'VoiceOfML/A', path: top, generation: 'g1', entries: {
    [top]: {folders: [], files: [{n: 'book', e: 'pdf', s: 1}],
      node: {name: top, path: top, count: 1, hasDirectFiles: true, hasChildren: false, showSelfToggle: true, children: []}},
    [top + '/sub']: {folders: [], files: [{n: 'subbook', e: 'txt', s: 2}],
      node: {name: 'sub', path: top + '/sub', count: 1, hasDirectFiles: true, hasChildren: false, showSelfToggle: true, children: []}},
    [top + '/other']: {folders: [], files: [{n: 'otherbook', e: 'txt', s: 3}],
      node: {name: 'other', path: top + '/other', count: 1, hasDirectFiles: true, hasChildren: false, showSelfToggle: true, children: []}},
  }});
  for (let i = 0; i < 24; i++) {
    const pending = load('top' + i);
    await turn();
    f.reply(f.calls.length - 1, bundleFor('top' + i));
    assert.notEqual(await pending, null, 'top' + i);
  }
  assert.equal(f.calls.length, 24);
  assert.notEqual(read('top0/sub'), null);
  const added = load('top24');
  await turn();
  f.reply(f.calls.length - 1, bundleFor('top24'));
  assert.notEqual(await added, null);
  assert.equal(f.calls.length, 25);
  assert.notEqual(read('top0/other'), null, 'recently used bundle is retained');
  assert.equal(read('top1/other'), null, 'least recently used bundle is evicted');
  const before = f.calls.length;
  const reloaded = load('top1/other');
  await turn();
  assert.equal(f.calls.length, before + 1, 'evicted bundle reloads on demand');
  f.reply(f.calls.length - 1, bundleFor('top1'));
  assert.notEqual(await reloaded, null);
  assert.equal(f.calls.length, before + 1);
});
}

test('production sidebar directory payloads require the exact data generation', async () => {
  const f = fixture(false);
  f.c.document = {querySelector: selector =>
    selector === 'meta[name="search-data-generation"]' ? {getAttribute: () => 'g1'} : null};
  const start = path => space ? f.c.owner.loadStaticContents('VoiceOfML/A', path) : f.c.catalog.loadStaticContents('VoiceOfML/A', path);
  const node = path => ({name: path, path, count: 0, hasDirectFiles: false, hasChildren: false,
    showSelfToggle: true, children: []});
  const entry = path => ({folders: [], files: [], node: node(path)});
  const payload = (path, generation) => ({repo: 'VoiceOfML/A', path,
    ...(generation === undefined ? {} : {generation}), entries: {[path]: entry(path)}});
  const missing = start('docs'); await turn();
  assert.equal(f.calls[0].url, (space ? '/static' : '/search/static') + '/sidebar-static/A/p646f6373.bundle.json?v=g1');
  f.reply(0, payload('docs')); await turn();
  assert.equal(f.calls[1].url, (space ? '/static' : '/search/static') + '/sidebar-static/A/p646f6373.json?v=g1');
  f.reply(1, null);
  assert.equal(await missing, null);
  const wrong = start('docs'); await turn();
  f.reply(2, payload('docs', 'g2')); await turn();
  f.reply(3, null);
  assert.equal(await wrong, null);
  const exact = start('docs'); await turn();
  f.reply(4, payload('docs', 'g1'));
  assert.notEqual(await exact, null);
  f.c.document = {querySelector: () => ({getAttribute: () => 'development'})};
  const development = start('other'); await turn();
  assert.equal(f.calls[5].url, (space ? '/static' : '/search/static') + '/sidebar-static/A/p6f74686572.bundle.json?v=development');
  f.reply(5, payload('other'));
  assert.notEqual(await development, null);
});

test('catalog modules are composed before host without search or route ownership', () => {
  const html = fs.readFileSync('static/index.html','utf8');
  for (const name of ['search/catalog/domain/sidebar-payload.js','search/catalog/application/client.js']) {
    assert.ok(APP_DEPENDENCIES.includes(name)); assert.equal(html.split(name).length-1,1);
    assert.ok(html.indexOf(name)<html.indexOf('static/app.js'));
  }
});
