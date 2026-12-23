import './test_sidebar_filters.js';
import './catalog_contracts.mjs';
import './test_sidebar_static_generator.mjs';
import './result_interactions_contracts.mjs';
import './test_shift_selection_range.mjs';
import './random_discovery_contracts.mjs';
import './history_quotation_contracts.mjs';
import './shell_contracts.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { readSearchAppSource } from '../../support/search_app_source.js';
import test from 'node:test';
import {APP_DEPENDENCIES} from '../../../scripts/build/compose_app.mjs';

const space = fs.existsSync('pyrightconfig.json');
const turn = () => new Promise(resolve => setImmediate(resolve));
function fixture(overrides = {}) {
  const timers = [], draws = [], requests = [], assets = [];
  const context = vm.createContext({setTimeout(fn, delay) { timers.push({fn, delay}); }});
  vm.runInContext(fs.readFileSync('static/search/sidebar/application/directory.js', 'utf8'), context);
  const view = {mode: 'repo', repo: 'A', repoFull: 'VoiceOfML/A', browserPath: '', routeId: 1,
    repos: [], apiAvailable: true, useLocalMode: false, dataLoaded: false};
  const lists = [];
  let cache;
  const ports = {
    cachedContents: key => cache?.get(key),
    readView: () => view, cache: new Map(), scroll: {activate() {}, keyFor: (repo, path) => `${repo}|${path}`, restore() {}},
    view: {
      begin(repo, path, readRepo) {
        for (const list of lists) list.isConnected = false;
        view.repo = repo;
        view.browserPath = path;
        const list = {isConnected: true, innerHTML: ''}; lists.push(list);
        return {list, currentRepo: readRepo()};
      },
      items: (list, data, repo, path) => draws.push({list, data, repo, path}), message() {},
    },
    initial: async () => null, fetchRepos: async () => [], renderRepos: repos => draws.push({repos}), updateHeader() {},
    fetchContents: (repo, path) => new Promise((resolve, reject) => requests.push({repo, path, resolve, reject})),
    localContents: async () => null, ensureLocal: async () => false,
    refreshAssets: (...args) => assets.push(args), ...overrides,
  };
  return {controller: context.VoiceOfMLSidebarDirectory.create(ports), view, lists, draws, requests, timers, assets, ports, setCache(value) { cache = value; }};
}

test('directory modules are composed before app and retain explicit site effects', () => {
  for (const module of ['infrastructure/scroll', 'presentation/directory', 'application/directory']) {
    assert.ok(APP_DEPENDENCIES.includes(`search/sidebar/${module}.js`));
  }
});

test('directory response retains captured repository identity across list reorder', async () => {
  const f = fixture();
  const pending = f.controller.browse('docs', 1);
  await turn();
  f.view.repos = [{name: 'VoiceOfML/B'}, {name: 'VoiceOfML/A'}];
  const data = {files: [{name: 'A-file', ext: 'txt'}]};
  f.requests[0].resolve(data);
  await pending;
  assert.equal(f.draws.length, 1);
  assert.equal(f.draws[0].repo, space ? 'A' : 'VoiceOfML/A');
  assert.equal(f.draws[0].data, data);
  assert.equal(f.assets[0][4](), data);
});

test('late directory API response cannot replace a newer repository route', async () => {
  const f = fixture();
  const older = f.controller.browse('docs', 1);
  await turn();
  Object.assign(f.view, {repo: 'B', repoFull: 'VoiceOfML/B', routeId: 2});
  const newer = f.controller.browse('docs', 2);
  await turn();
  const data = {files: [{name: 'new'}]};
  f.requests[1].resolve(data); await newer;
  f.requests[0].resolve({files: [{name: 'old'}]}); await older;
  assert.equal(f.draws.length, 1);
  assert.equal(f.draws[0].data, data);
});

test('browser payload renders a folder without another contents request', async () => {
  const data = {folders: [{name: 'docs', path: 'docs'}], files: [{name: 'book', ext: 'txt'}]};
  const f = fixture({browserContents: () => data});
  await f.controller.browse('docs', 1);
  assert.equal(f.requests.length, 0);
  assert.equal(f.draws.length, 1);
  assert.equal(f.draws[0].data, data);
});

test('static directory payloads render without API or local worker fallback', async () => {
  const data = {folders: [{name: 'static', path: 'static'}], files: [{name: 'book', ext: 'txt'}]};
  let staticCalls = 0, localCalls = 0;
  const f = fixture({
    staticContents: async (repo, path) => {
      staticCalls++;
      assert.equal(repo, space ? 'VoiceOfML/A' : 'VoiceOfML/A');
      assert.equal(path, 'docs');
      return data;
    },
    localContents: async () => { localCalls++; return {files: [{name: 'local'}]}; },
  });
  Object.assign(f.view, {useLocalMode: true, dataLoaded: false});
  await f.controller.browse('docs', 1);
  assert.equal(staticCalls, 1);
  assert.equal(localCalls, 0);
  assert.equal(f.requests.length, 0);
  assert.deepEqual(f.draws.map(draw => draw.data), [data]);
});

test('browser payload takes priority over local worker data', async () => {
  if (space) return;
  const data = {folders: [{name: 'docs', path: 'docs'}], files: []};
  let localCalls = 0;
  const f = fixture({browserContents: () => data,
    localContents: async () => { localCalls++; return {files: [{name: 'local'}]}; }});
  Object.assign(f.view, {useLocalMode: true, dataLoaded: true});
  await f.controller.browse('docs', 1);
  assert.equal(localCalls, 0);
  assert.equal(f.requests.length, 0);
  assert.deepEqual(f.draws.map(draw => draw.data), [data]);
});

test('folder navigation renders API contents after a static directory miss', async () => {
  let staticCalls = 0;
  const f = fixture({staticContents: async () => { staticCalls++; return null; }});
  const pending = f.controller.browse('docs', 1);
  await turn();
  const data = {folders: [], files: [{name: 'direct'}]};
  f.requests[0].resolve(data);
  await pending;
  assert.equal(staticCalls, 1);
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.draws.map(draw => draw.data), [data]);
});

test('Pages root navigation races loading local contents instead of waiting only for the static payload', async () => {
  if (space) return;
  const local = {folders: [{name: 'local-root', path: 'local-root'}], files: []};
  let initialCalls = 0;
  const f = fixture({
    initial: async () => { initialCalls++; return null; },
    ensureLocal: async () => true,
    localContents: async (repo, path) => {
      assert.equal(repo, 'VoiceOfML/A'); assert.equal(path, ''); return local;
    },
  });
  Object.assign(f.view, {useLocalMode: true, dataLoaded: false});
  const pending = f.controller.browse('', 1);
  await turn();
  f.requests[0].resolve(null);
  await pending;
  assert.deepEqual(f.draws.map(draw => draw.data), [local]);
  assert.equal(initialCalls, 0);
});

test('Pages root listing prefers small API contents in API mode', async () => {
  if (space) return;
  const direct = {folders: [{name: 'docs', path: 'docs'}], files: []};
  let initialCalls = 0;
  const f = fixture({
    initial: async () => { initialCalls++; return null; },
    fetchContents: async (repo, path) => { assert.equal(repo, 'A'); assert.equal(path, ''); return direct; },
  });
  await f.controller.browse('', 1);
  assert.equal(initialCalls, 0);
  assert.deepEqual(f.draws.map(draw => draw.data), [direct]);
  assert.equal(f.timers.length, 0);
});

test('Pages renders an accepted initial repository root exactly once', async () => {
  if (space) return; // Space legitimately follows its initial snapshot with API data.
  const initial = {folders: [{name: 'docs', path: 'docs'}], files: [{name: 'book', ext: 'txt'}]};
  const f = fixture({fetchContents: async () => { throw Error('offline'); }, initial: async () => initial});
  await f.controller.browse('', 1);
  assert.equal(f.requests.length, 0);
  assert.equal(f.timers.length, 0);
  assert.equal(f.draws.length, 1);
  assert.equal(f.draws[0].data, initial);
  assert.equal(f.assets[0][4](), initial, 'late metadata refresh sees the mounted snapshot');
});

test('late root initial payload cannot draw over a changed route', async () => {
  let resolveInitial;
  const f = fixture({
    fetchContents: async () => { throw Error('offline'); },
    initial: () => new Promise(resolve => { resolveInitial = resolve; }),
  });
  const pending = f.controller.browse('', 1);
  await turn();
  Object.assign(f.view, {repo: 'B', repoFull: 'VoiceOfML/B', routeId: 2});
  resolveInitial({folders: [{name: 'old', path: 'old'}]});
  await pending;
  assert.equal(f.draws.length, 0);
});

test('directory retry timers stop after two and stop on route change', async () => {
  const f = fixture({fetchContents: async () => { if (space) throw Error('offline'); return null; }});
  await f.controller.browse('docs', 1);
  assert.equal(f.timers.length, 1); assert.equal(f.timers[0].delay, 1200);
  f.timers[0].fn(); await turn();
  assert.equal(f.timers.length, 2); assert.equal(f.timers[1].delay, 1200);
  f.timers[1].fn(); await turn();
  assert.equal(f.timers.length, 2);
  assert.match(f.lists.at(-1).innerHTML, /加载失败/);
  f.controller.resetRetries();
  await f.controller.browse('docs', 1);
  assert.equal(f.timers.length, 3);
  f.view.routeId = 2;
  const count = f.lists.length;
  f.timers[2].fn(); await turn();
  assert.equal(f.lists.length, count);
});

test('initial repository payload survives API failure or empty fallback', async () => {
  const repos = [{name: 'VoiceOfML/Initial', count: 3}];
  const f = fixture({initial: async () => ({repos}), fetchRepos: async () => { if (space) throw Error('offline'); return null; }});
  f.view.mode = 'global';
  f.view.repo = '';
  f.view.repoFull = '';
  await f.controller.repos(1);
  assert.equal(f.draws.at(-1).repos, repos);
});

test('site directory fallback preserves cached HF and mixed Pages behavior', async () => {
  const f = fixture();
  const data = {files: [{name: 'cached'}]};
  if (space) {
    f.setCache(new Map([['A|docs', data]]));
    await f.controller.browse('docs', 1);
    assert.equal(f.requests.length, 0);
  } else {
    f.view.useLocalMode = true;
    f.ports.ensureLocal = async () => true;
    f.ports.localContents = async () => data;
    await f.controller.browse('docs', 1);
    assert.equal(f.requests.length, 1);
    assert.equal(f.requests[0].repo, 'A');
  }
  assert.equal(f.draws[0].data, data);
});

test('Pages reads the local cache once after a held initial listing misses', async () => {
  let releaseInitial;
  const entries = new Map();
  const lookups = [];
  const f = fixture({
    fetchContents: async () => null,
    initial: () => new Promise(resolve => { releaseInitial = resolve; }),
    cache: {
      get(key) { lookups.push(key); return entries.get(key); },
      has(key) { return this.get(key) !== undefined; }, // BoundedResponseCache.has delegates to get.
    },
  });
  const pending = f.controller.browse('', 1);
  await turn();
  assert.deepEqual(lookups, []);
  const data = {files: [{name: 'cached root'}]};
  entries.set('VoiceOfML/A|', data);
  releaseInitial(null);
  await pending;
  assert.deepEqual(lookups, ['VoiceOfML/A|']);
  assert.equal(f.requests.length, 0);
  assert.equal(f.draws.length, 1);
  assert.equal(f.draws[0].data, data);
});

test('Pages waits for the local race result after an API miss and drops it on departure', async () => {
  for (const depart of [false, true]) {
    let releaseLocal;
    const f = fixture({ensureLocal: () => new Promise(resolve => { releaseLocal = resolve; })});
    f.view.useLocalMode = true;
    const data = {files: [{name: 'local folder'}]};
    f.ports.localContents = async (repo, path) => {
      assert.equal(repo, 'VoiceOfML/A');
      assert.equal(path, 'docs');
      return data;
    };
    const pending = f.controller.browse('docs', 1);
    f.requests[0].resolve(null);
    await turn();
    assert.equal(f.draws.length, 0);
    assert.equal(f.timers.length, 0);
    if (depart) Object.assign(f.view, {repo: 'B', repoFull: 'VoiceOfML/B', routeId: 2});
    releaseLocal(true);
    await pending;
    assert.deepEqual(f.draws.map(draw => draw.data), depart ? [] : [data]);
    assert.equal(f.requests.length, 1);
    assert.equal(f.timers.length, 0);
  }
});

test('Pages uses local data that becomes ready during a failed API request', async () => {
  const f = fixture();
  const data = {files: [{name: 'local fallback'}]};
  const localRequests = [];
  f.ports.localContents = async (repo, path) => { localRequests.push([repo, path]); return data; };
  const pending = f.controller.browse('docs', 1);
  assert.deepEqual(localRequests, []);
  f.view.dataLoaded = true;
  f.requests[0].reject(Error('offline'));
  await pending;
  assert.deepEqual(localRequests, [['VoiceOfML/A', 'docs']]);
  assert.deepEqual(f.draws.map(draw => draw.data), [data]);
  assert.equal(f.timers.length, 0);
});

test('HF observes cache created after controller construction before a held root initial fetch', async () => {
  if (!space) return;
  let initialCalls = 0;
  const f = fixture({initial: () => { initialCalls++; return new Promise(() => {}); }});
  const first = f.controller.browse('docs', 1);
  await turn();
  const data = {files: [{name: 'root-cache'}]};
  // API.getContents creates its cache lazily during the first request.
  f.setCache(new Map([['A|', data]]));
  f.requests[0].resolve({files: []});
  await first;
  const revisit = f.controller.browse('', 1);
  assert.equal(f.draws.at(-1).data, data);
  assert.equal(initialCalls, 0);
  assert.equal(f.requests.length, 1);
  await revisit;
});

test('sidebar scroll bounds storage, restores after layout and flushes lifecycle', () => {
  const frames = new Map(), timers = new Map(), events = new Map(), writes = [];
  let serial = 0;
  const content = {scrollTop: 0, scrollHeight: 500, clientHeight: 100, addEventListener: (name, fn, options) => events.set(name, {fn, options})};
  const context = vm.createContext({sessionStorage: {getItem: () => null, setItem: (key, value) => writes.push({key, value})},
    requestAnimationFrame: fn => { frames.set(++serial, fn); return serial; }, cancelAnimationFrame: id => frames.delete(id),
    setTimeout: fn => { timers.set(++serial, fn); return serial; }, clearTimeout: id => timers.delete(id),
    window: {addEventListener: (name, fn) => events.set(name, {fn})},
    document: {visibilityState: 'visible', addEventListener: (name, fn) => events.set(name, {fn})},
  });
  vm.runInContext(fs.readFileSync('static/search/sidebar/infrastructure/scroll.js', 'utf8'), context);
  const scroll = context.VoiceOfMLSidebarScroll.create({content: () => content, storageKey: 'sidebar-test'});
  scroll.install();
  assert.equal(events.get('scroll').options.passive, true);
  for (let i = 0; i < 90; i++) { scroll.activate(`repo:${i}`); content.scrollTop = i + 1; scroll.remember(); }
  assert.equal(scroll.positions.size, 80);
  assert.equal(scroll.positions.has('repo:0'), false);
  scroll.activate('repo:85'); scroll.restore();
  assert.equal(content.scrollTop, 86); assert.equal(scroll.restoring, true);
  content.scrollTop = 0; scroll.remember();
  assert.equal(scroll.positions.get('repo:85'), 86);
  for (const fn of frames.values()) fn(); frames.clear();
  assert.equal(scroll.restoring, false);
  content.scrollTop = 123;
  events.get('pagehide').fn();
  assert.equal(timers.size, 0);
  assert.equal(JSON.parse(writes.at(-1).value)['repo:85'], 123);
  context.document.visibilityState = 'hidden'; content.scrollTop = 124;
  events.get('visibilitychange').fn();
  assert.equal(JSON.parse(writes.at(-1).value)['repo:85'], 124);
});

test('sidebar does not link unconverted TIFF originals to the Reader but keeps converted assets', () => {
  const app = readSearchAppSource(process.cwd());
  const c = vm.createContext({URL, location: {origin: 'https://site.test', href: 'https://site.test/search/'},
    HF_DATASET_BASE: 'https://huggingface.co/datasets', encodeURIComponent,
    rememberBrowserReaderMetadata() {}, isReadableRecord: () => true, converted: false,
    applyReaderAsset(record) {
      return c.converted ? Object.assign({}, record, {ReaderLink: 'https://site.test/objects/aa/document.webp',
        ReaderExtension: 'image'}) : record;
    },
    VoiceOfMLReader: {readerUrl: record => 'reader:' + (record.ReaderExtension || record.Extension)},
  });
  for (const name of ['getBrowserFileName', 'getBrowserFileLink', 'getBrowserReaderUrl']) {
    const match = app.match(new RegExp('^function ' + name + '\\([^]*?^}', 'm'));
    assert.ok(match, name);
    vm.runInContext(match[0], c);
  }
  for (const extension of ['tif', 'tiff']) {
    for (const converted of [false, true]) {
      c.converted = converted;
      const file = {name: 'scan', ext: extension, size: 10};
      const url = c.getBrowserReaderUrl(file, 'VoiceOfML/A', 'docs');
      assert.equal(url, converted ? 'reader:image' : '', `${extension} converted=${converted}`);
    }
    c.converted = false;
    assert.equal(c.getBrowserReaderUrl({name: 'book', ext: 'pdf', size: 10}, 'VoiceOfML/A', 'docs'), 'reader:pdf');
  }
});
