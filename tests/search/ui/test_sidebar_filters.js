const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const test = require('node:test');

function fixture(initial = async () => ({repos: [{name: 'VoiceOfML/B', count: 4}, {name: 'VoiceOfML/A', count: 1}]}), loadRootTree = null) {
  const context = vm.createContext({});
  vm.runInContext(fs.readFileSync('static/search/sidebar/application/filters.js', 'utf8'), context);
  const view = {routeId: 1, repos: [], selectedExtensions: [], apiAvailable: true, dataLoaded: true};
  const elements = {extList: {}};
  const pendingRepos = [], pendingExtensions = [], revoked = [];
  let publishedTree = null, renderedExtensions = null, publishedExtensions = [];
  const tree = {initialized: 0, rendered: 0, refreshed: 0, retained: 0, updated: [],
    initialize() { this.initialized++; }, render() { this.rendered++; }, refresh() { this.refreshed++; },
    updateNode(node) { this.updated.push(node); },
    retain() { this.retained++; }};
  const controller = context.VoiceOfMLSidebarFilters.create({
    readView: () => view,
    elements,
    tree,
    lists: {
      renderExtensionTree(container, items, rest, selected) { renderedExtensions = {container, items, rest, selected}; },
    },
    orderedExtensions: ['txt', 'pdf'],
    initial,
    ...(loadRootTree ? { loadRootTree } : {}),
    fetchRepos: () => new Promise(resolve => pendingRepos.push(resolve)),
    fetchExtensions: repo => new Promise(resolve => pendingExtensions.push({repo, resolve})),
    hasExtensionCounts: () => false,
    extensionCounts: () => ({}),
    publishTree: tree => { publishedTree = tree; },
    publishExtensions: extensions => { publishedExtensions = extensions; },
    selectExtensions(values) { revoked.push(['extensions', values]); },
  });
  return {controller, view, elements, tree, rendered: () => ({publishedTree, renderedExtensions}), publishedExtensions: () => publishedExtensions,
    pendingRepos, pendingExtensions, revoked};
}
const turn = () => new Promise(resolve => setImmediate(resolve));

test('repository and extension filters render ordered global metadata without folder requests', async () => {
  const f = fixture();
  f.view.selectedExtensions = ['zip'];
  const render = f.controller.render(1);
  await turn();
  assert.equal(f.pendingExtensions[0].repo, null);
  f.pendingExtensions[0].resolve([{name: 'pdf', count: 2}, {name: 'txt', count: 3}]);
  await render;
  const {publishedTree, renderedExtensions} = f.rendered();
  assert.deepEqual(Array.from(publishedTree, item => item.repoFull), ['VoiceOfML/A', 'VoiceOfML/B']);
  assert.deepEqual(Array.from(publishedTree, item => item.path), ['@A', '@B']);
  assert.deepEqual(Array.from(publishedTree, item => item.isRepoNode), [true, true]);
  assert.deepEqual(Array.from(renderedExtensions.items, item => item.key), ['txt', 'pdf']);
  assert.deepEqual(Array.from(renderedExtensions.items, item => item.count), [3, 2]);
  assert.deepEqual(Array.from(renderedExtensions.items, item => item.key), ['txt', 'pdf']);
  assert.equal(renderedExtensions.selected.includes('zip'), true);
  assert.equal(f.pendingRepos.length, 0);
  assert.equal(f.controller.status().done, f.controller.status().token);
});


test('retain starts filter rendering when called before the first batch', async () => {
  const f = fixture();
  f.controller.retain(1);
  await turn();
  assert.equal(f.pendingExtensions.length, 1);
  f.pendingExtensions[0].resolve([{name: 'txt', count: 1}]);
  await turn();
  assert.equal(f.tree.rendered, 1);
  assert.equal(f.controller.status().done, f.controller.status().token);
});

test('retain forwards the active route to the path tree', async () => {
  const f = fixture();
  const render = f.controller.render(1);
  await turn();
  f.pendingExtensions[0].resolve([{name: 'txt', count: 1}]);
  await render;
  f.controller.retain(3);
  assert.equal(f.tree.retained, 1);
  assert.equal(f.pendingExtensions.length, 1);
});

test('late extension metadata cannot publish over a newer route', async () => {
  const f = fixture();
  const older = f.controller.render(1);
  await turn();
  f.view.routeId = 2;
  const current = f.controller.render(2);
  await turn();
  f.pendingExtensions[0].resolve([{name: 'old', count: 1}]);
  await older;
  f.pendingExtensions[1].resolve([{name: 'txt', count: 1}]);
  await current;
  assert.deepEqual(Array.from(f.publishedExtensions(), item => item.name), ['txt']);
  assert.equal(f.rendered().renderedExtensions.items[0].key, 'txt');
  assert.equal(f.controller.status().done, f.controller.status().token);
});

test('retain only restarts filter rendering while the current batch is incomplete', async () => {
  const f = fixture();
  const render = f.controller.render(1);
  await turn();
  f.controller.retain(1);
  assert.equal(f.pendingExtensions.length, 2);
  f.pendingExtensions[0].resolve([{name: 'old', count: 1}]);
  f.pendingExtensions[1].resolve([{name: 'txt', count: 1}]);
  await render;
  await turn();
  f.controller.retain(1);
  assert.equal(f.pendingExtensions.length, 2);
  assert.equal(f.controller.status().done, f.controller.status().token);
});


test('unchanged repository metadata refreshes the rendered path tree selection', async () => {
  const f = fixture();
  f.view.apiAvailable = false;
  f.view.repos = [{name: 'VoiceOfML/A', count: 1}];
  await f.controller.render(1);
  assert.equal(f.tree.rendered, 1);
  f.view.subtrees = ['@A'];
  await f.controller.render(1);
  assert.equal(f.tree.rendered, 1);
  assert.equal(f.tree.refreshed, 1);
});

test('repository count changes rebuild the path tree', async () => {
  const f = fixture();
  f.view.apiAvailable = false;
  f.view.repos = [{name: 'VoiceOfML/A', count: 1}];
  await f.controller.render(1);
  assert.equal(f.tree.rendered, 1);
  f.view.repos = [{name: 'VoiceOfML/A', count: 2}];
  await f.controller.render(1);
  assert.equal(f.tree.rendered, 2);
});

test('opening the path filter leaves lazy repository rows without eager tree fetches', async () => {
  let initialCalls = 0;
  const f = fixture(async () => {
    initialCalls++;
    return {tree: [{hasDirectFiles: true, children: [{path: 'docs'}]}]};
  });
  f.view.repos = [{name: 'VoiceOfML/A', count: 3}, {name: 'VoiceOfML/B', count: 2}];
  f.view.apiAvailable = false;
  f.view.rightSidebarOpen = true;
  await f.controller.renderRepos(1);
  await turn();
  await turn();
  const nodes = Array.from(f.rendered().publishedTree);
  assert.equal(initialCalls, 0);
  assert.equal(nodes.every(node => node.lazy && !node.hasDirectFiles && !node.showSelfToggle), true);
  assert.equal(f.tree.updated.length, 0);
});

test('prefetched static root metadata reveals repository direct-file toggles without expanding', async () => {
  let initialCalls = 0;
  const rootCalls = [];
  const f = fixture(async () => { initialCalls++; return null; }, async repoFull => {
    rootCalls.push(repoFull);
    if (repoFull === 'VoiceOfML/A') return {name: 'A', path: '', count: 1, hasDirectFiles: true,
      hasChildren: true, showSelfToggle: false, children: [{name: 'docs'}]};
    return {name: 'B', path: '', count: 2, hasDirectFiles: false,
      hasChildren: true, showSelfToggle: false, children: [{name: 'docs'}]};
  });
  f.view.repos = [{name: 'VoiceOfML/A', count: 1}, {name: 'VoiceOfML/B', count: 2}];
  f.view.apiAvailable = false;
  await f.controller.renderRepos(1);
  for (let i = 0; i < 6; i++) await turn();
  const nodes = Array.from(f.rendered().publishedTree);
  const a = nodes.find(node => node.repoShort === 'A');
  assert.equal(initialCalls, 0);
  assert.deepEqual(rootCalls, ['VoiceOfML/A', 'VoiceOfML/B']);
  assert.equal(a.hasDirectFiles, true);
  assert.equal(a.showSelfToggle, true);
  assert.equal(f.tree.updated.length, 1);
  assert.equal(f.tree.updated[0], a);
  await f.controller.renderRepos(1);
  for (let i = 0; i < 4; i++) await turn();
  assert.deepEqual(rootCalls, ['VoiceOfML/A', 'VoiceOfML/B']);
  assert.equal(f.tree.updated.length, 1);
});
