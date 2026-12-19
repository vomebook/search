// Classic search host scripts are loaded in index.html before app.js.
// Tests that inspect host function text or run the host in a VM must read all
// of those scripts in the same order instead of treating app.js as monolithic.
const fs = require("fs");
const path = require("path");

const SEARCH_APP_MODULES = Object.freeze([
  "static/search/app/core.js",
  "static/search/app/state.js",
  "static/search/app/routing.js",
  "static/search/app/reader.js",
  "static/search/app/corpus.js",
  "static/search/app/query.js",
  "static/search/app/execution.js",
  "static/search/app/snapshots.js",
  "static/search/app/positions.js",
  "static/search/app/results.js",
  "static/search/app/virtual-results.js",
  "static/search/app/status.js",
  "static/search/app/sidebar.js",
  "static/search/app/paging.js",
  "static/search/app/shell.js",
  "static/search/app/interactions.js",
  "static/app.js"
]);

const HF_APP_MODULES = Object.freeze([
  "static/search/app/snapshots.js",
  "static/search/app/state.js",
  "static/search/app/positions.js",
  "static/search/app/requests.js",
  "static/search/app/dom.js",
  "static/search/app/status.js",
  "static/search/app/reader.js",
  "static/search/app/links.js",
  "static/search/app/catalog.js",
  "static/search/app/routing.js",
  "static/search/app/sidebar.js",
  "static/search/app/results-render.js",
  "static/search/app/virtual-results.js",
  "static/search/app/paging.js",
  "static/search/app/filters.js",
  "static/search/app/discovery.js",
  "static/search/app/scroll-paging.js",
  "static/search/app/shell.js",
  "static/search/app/keyboard.js",
  "static/search/app/result-interactions.js",
  "static/app.js"
]);

/** @param {string} root */
function appModules(root) {
  return fs.existsSync(path.join(root, "static/search/app/core.js")) ? SEARCH_APP_MODULES : HF_APP_MODULES;
}

/** @param {string} [root] @param {{includeEntry?: boolean}} [options] */
function readSearchAppSource(root = process.cwd(), options = {}) {
  const modules = appModules(root);
  const files = options.includeEntry === false
    ? modules.filter(file => file !== "static/app.js")
    : modules;
  return files.map(file => fs.readFileSync(path.join(root, file), "utf8")).join("\n");
}

module.exports = { SEARCH_APP_MODULES, HF_APP_MODULES, appModules, readSearchAppSource };
