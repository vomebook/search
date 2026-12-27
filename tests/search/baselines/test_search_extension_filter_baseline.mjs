// Pin the original Pages extension-filter behavior before extraction.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { readSearchAppSource } from '../../support/search_app_source.js';

const source = readSearchAppSource(process.cwd());
const local = value => JSON.parse(JSON.stringify(value));

function fixture(data, selected = []) {
  const changes = [];
  const state = {mode: 'global', repo: '', repoFull: '', filterExtensions: selected.slice(),
    extensionList: data};
  const container = {innerHTML: ''};
  const c = vm.createContext({STATE: state, DOM: {filterExtList: container}, extensionFilterRenderId: 0,
    routeRenderId: 7, extensionList: [], extensionCounts: {}, repoExtensionCounts: {}, apiAvailable: true,
    fetchExtensions: async () => data, saveStoredExtensionFilters: () => changes.push('save'),
    updateFilterCancelButtons: () => changes.push('buttons'), scheduleFilterSearch: () => changes.push('search'),
    renderExtensionTree(_container, items, rest, selection, callback) {
      c.capture = {items: local(items), rest: local(rest), selected: local(selection), callback};
    }});
  const filename = path.join(process.cwd(), 'static/search/catalog/domain/file-types.js');
  vm.runInContext(fs.readFileSync(filename, 'utf8'), c, {filename});
  const controllerFile = path.join(process.cwd(), 'static/search/sidebar/application/filters.js');
  vm.runInContext(fs.readFileSync(controllerFile, 'utf8'), c, {filename: controllerFile});
  const controller = c.VoiceOfMLSidebarFilters.create({
    readView: () => ({mode: state.mode, repo: state.repo, repoFull: state.repoFull,
      routeId: c.routeRenderId, selectedExtensions: state.filterExtensions,
      apiAvailable: c.apiAvailable}),
    elements: {extList: container}, lists: {renderExtensionTree: c.renderExtensionTree},
    orderedExtensions: c.VoiceOfMLSearchFileTypes.orderedExtensions,
    hasExtensionCounts: () => false, fetchExtensions: () => c.fetchExtensions(),
    publishExtensions: values => { state.extensionList = values.map(item => item.name); },
    selectExtensions(values) {
      state.filterExtensions = values;
      c.saveStoredExtensionFilters(); c.updateFilterCancelButtons(); c.scheduleFilterSearch();
    },
  });
  return {c, state, container, changes, run: () => controller.renderExtensions(c.routeRenderId)};
}

test('known order, unknown grouping, selected-only entries and change callbacks', async () => {
  const data = [{name: 'z', count: 3}, {name: 'pdf', count: 4}, {name: 'aac', count: 2},
    {name: 'PDF', count: 5}, {name: 'txt', count: 1}, null, {name: 0}];
  const f = fixture(data, ['md', 'z9']);
  await f.run();
  assert.deepEqual(f.c.capture.items, [{key: 'pdf', label: '.pdf', count: 4},
    {key: 'txt', label: '.txt', count: 1}, {key: 'md', label: '.md', count: 0},
    {key: 'aac', label: '.aac', count: 2}]);
  assert.deepEqual(f.c.capture.rest, [{name: 'z', count: 3}, {name: 'PDF', count: 5}, {name: 'z9', count: 0}]);
  assert.deepEqual(f.c.capture.selected, ['md', 'z9']);
  assert.equal(data.length, 9);
  assert.deepEqual(local(f.state.extensionList), ['z', 'pdf', 'aac', 'PDF', 'txt']);
  f.c.capture.callback(['pdf', 'z']);
  assert.deepEqual(local(f.state.filterExtensions), ['pdf', 'z']);
  assert.deepEqual(f.changes, ['save', 'buttons', 'search']);
});

test('m4v is ordered with video formats instead of the other group', async () => {
  const f = fixture([{name: 'other-format', count: 1}, {name: 'm4v', count: 4},
    {name: 'mov', count: 3}, {name: 'mp4', count: 5}]);
  await f.run();
  assert.deepEqual(f.c.capture.items.map(item => item.key), ['mp4', 'm4v', 'mov']);
  assert.deepEqual(f.c.capture.rest.map(item => item.name), ['other-format']);
});

test('empty input follows each original rendering path', async () => {
  const f = fixture([]);
  await f.run();
  assert.deepEqual(f.c.capture.items, []);
  assert.deepEqual(f.c.capture.rest, []);
});

test('bulk controls preserve inventory order, selection semantics and side-effect order', () => {
  const f = fixture([]);
  const inventory = ['txt', 'pdf', 'txt'];
  f.state.extensionList = inventory;
  f.state.filterExtensions = ['pdf', 'selected-only'];
  const click = {};
  for (const key of ['extSelectAll', 'extDeselectAll']) {
    f.c.DOM[key] = {addEventListener(_name, handler) { click[key] = handler; }};
  }
  f.c.renderExtensionFilter = route => { assert.equal(route, 7); f.changes.push('render'); };
  const setup = source.match(/^function setupExtensionBulkSelection\(\) \{[^]*?^}/m);
  assert.ok(setup);
  vm.runInContext(setup[0] + '\nsetupExtensionBulkSelection();', f.c);
  click.extDeselectAll();
  assert.deepEqual(local(f.state.filterExtensions), ['txt', 'txt']);
  click.extSelectAll();
  assert.deepEqual(local(f.state.filterExtensions), inventory);
  assert.notEqual(f.state.filterExtensions, inventory);
  click.extSelectAll();
  assert.deepEqual(local(f.state.filterExtensions), []);
  assert.deepEqual(f.changes, ['save', 'render', 'search', 'save', 'render', 'search', 'save', 'render', 'search']);
});

test('duplicate known items and zero counts retain original ordering', async () => {
  const f = fixture([{name: 'txt', count: 5}, {name: 'pdf'}, {name: 'pdf', count: 0}]);
  await f.run();
  assert.deepEqual(f.c.capture.items, [{key: 'pdf', label: '.pdf', count: 0},
    {key: 'pdf', label: '.pdf', count: 0}, {key: 'txt', label: '.txt', count: 5}]);
});

test('stale asynchronous render does not publish an old route', async () => {
  const f = fixture([]);
  let resolve;
  f.c.fetchExtensions = () => new Promise(done => { resolve = done; });
  const pending = f.run();
  f.c.routeRenderId = 8;
  resolve([{name: 'pdf', count: 1}]);
  await pending;
  assert.equal(f.c.capture, undefined);
});

test('a newer same-route render supersedes an older pending result', async () => {
  const f = fixture([]);
  const releases = [];
  f.c.fetchExtensions = () => new Promise(done => { releases.push(done); });
  const older = f.run();
  const newer = f.run();
  releases[1]([{name: 'txt', count: 2}]);
  await newer;
  assert.deepEqual(f.c.capture.items, [{key: 'txt', label: '.txt', count: 2}]);
  releases[0]([{name: 'pdf', count: 1}]);
  await older;
  assert.deepEqual(f.c.capture.items, [{key: 'txt', label: '.txt', count: 2}]);
});
