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

/** @param {string} [root] @param {{includeEntry?: boolean}} [options] */
function readSearchAppSource(root = process.cwd(), options = {}) {
  const files = options.includeEntry === false
    ? SEARCH_APP_MODULES.filter(file => file !== "static/app.js")
    : SEARCH_APP_MODULES;
  return files.map(file => fs.readFileSync(path.join(root, file), "utf8")).join("\n");
}

module.exports = { SEARCH_APP_MODULES, readSearchAppSource };
