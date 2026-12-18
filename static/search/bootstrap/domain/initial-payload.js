// Initial payloads describe the actual first page of the unfiltered default
// view or of one repository filter whose root subtree is the only folder scope.
(function () {
  /** @param {SearchBootstrapView} view @returns {string | null} */
  function singleRepoName(view) {
    const names = view.repoFilterNames;
    const paths = view.folderSubtreePaths;
    const invalid = [
      view.mode !== "global",
      view.repoFilters !== 1,
      view.folderSelfFilters !== 0,
      !Array.isArray(names),
      names?.length !== 1,
      !Array.isArray(paths),
    ].includes(true);
    if (invalid) return null;
    const repoNames = /** @type {string[]} */ (names);
    const match = /^VoiceOfML\/([^/]+)$/.exec(/** @type {string} */ (repoNames[0]));
    if (!match) return null;
    const short = /** @type {string} */ (match[1]);
    const repoPaths = /** @type {string[]} */ (paths);
    const expected = [[], ["@" + short]][view.folderSubtreeFilters];
    return expected && repoPaths.length === expected.length && repoPaths[0] === expected[0] ? short : null;
  }
  /** @param {SearchBootstrapView} view */
  function eligible(view) {
    const base = [
      (view.page || 1) === 1, !view.query, view.sort === "relevance",
      view.searchFolders, view.exact, view.extensionFilters === 0,
      view.folderSelfFilters === 0, view.minSize === null, view.maxSize === null,
    ].every(Boolean);
    if (!base) return false;
    if (view.repoFilters === 0) return view.folderSubtreeFilters === 0;
    return !!singleRepoName(view);
  }
  /** @param {SearchBootstrapView} view @param {string} base */
  function url(view, base) {
    const repo = view.mode === "repo" ? view.repo : singleRepoName(view);
    if (repo) return base + "/repos/" + encodeURIComponent(repo) + ".json";
    return base + "/global.json";
  }
  /** @param {SearchInitialPayload} data @param {SearchBootstrapView} view */
  function validSummary(data, view) {
    const total = /** @type {number} */ (data.total);
    return Array.isArray(data.results) && data.page === 1 && data.page_size === view.pageSize
      && Number.isSafeInteger(total) && total >= 0
      && data.results.length === Math.min(total, view.pageSize);
  }
  /** @param {SearchInitialPayload} data @param {SearchBootstrapView} view */
  function validScope(data, view) {
    if (view.mode === "repo") return data.repo === view.repoFull;
    if (view.mode !== "global") return false;
    const repo = singleRepoName(view);
    if (repo) return data.mode === "repo" && data.repo === /** @type {string[]} */ (view.repoFilterNames)[0];
    return data.mode === "global";
  }
  /** @param {SearchInitialPayload | null} data @param {SearchBootstrapView} view */
  function accepts(data, view) {
    return !!data && validSummary(data, view) && validScope(data, view);
  }
  globalThis.VoiceOfMLInitialPayload = { eligible, url, accepts };
})();
