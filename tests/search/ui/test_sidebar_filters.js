const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const test = require('node:test');

function fixture() {
  const context = vm.createContext({});
  vm.runInContext(fs.readFileSync('static/search/sidebar/application/filters.js', 'utf8'), context);
  const view = {routeId: 1, repos: [], selectedRepos: [], selectedExtensions: [], apiAvailable: true, dataLoaded: true};
  const elements = {repoSection: {style: {}}, repoList: {}, extList: {}};
  const pendingRepos = [], pendingExtensions = [], revoked = [];
  let renderedRepos = null, renderedExtensions = null, publishedExtensions = [];
  const controller = context.VoiceOfMLSidebarFilters.create({
    readView: () => view,
    elements,
    lists: {
      renderCheckboxList(container, items, selected, onChange) { renderedRepos = {container, items, selected, onChange}; },
      renderExtensionTree(container, items, rest, selected) { renderedExtensions = {container, items, rest, selected}; },
    },
    orderedExtensions: ['txt', 'pdf'],
    initial: async () => ({repos: [{name: 'VoiceOfML/B', count: 4}, {name: 'VoiceOfML/A', count: 1}]}),
    fetchRepos: () => new Promise(resolve => pendingRepos.push(resolve)),
    fetchExtensions: repo => new Promise(resolve => pendingExtensions.push({repo, resolve})),
    hasExtensionCounts: () => false,
    extensionCounts: () => ({}),
    publishExtensions: extensions => { publishedExtensions = extensions; },
    selectRepos(values) { revoked.push(['repos', values]); },
    selectExtensions(values) { revoked.push(['extensions', values]); },
  });
  return {controller, view, elements, rendered: () => ({renderedRepos, renderedExtensions}), publishedExtensions: () => publishedExtensions,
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
  const {renderedRepos, renderedExtensions} = f.rendered();
  assert.equal(renderedRepos.container, f.elements.repoList);
  assert.deepEqual(Array.from(renderedRepos.items, item => item.key), ['VoiceOfML/A', 'VoiceOfML/B']);
  assert.equal(renderedRepos.items[1].label, 'B');
  assert.deepEqual(Array.from(renderedExtensions.items, item => item.key), ['txt', 'pdf']);
  assert.deepEqual(Array.from(renderedExtensions.items, item => item.count), [3, 2]);
  assert.deepEqual(Array.from(renderedExtensions.items, item => item.key), ['txt', 'pdf']);
  assert.equal(renderedExtensions.selected.includes('zip'), true);
  assert.equal(f.pendingRepos.length, 0);
  assert.equal(f.controller.status().done, f.controller.status().token);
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
