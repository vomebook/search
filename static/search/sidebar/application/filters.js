// Sidebar feature: owns its rendering lifecycle; the host supplies a bounded view and effects.
(function () {
  /** @param {VoiceOfMLFilterDependencies} deps */
  function create(deps) {
    let filterRenderToken = 0, filterRenderDone = 0;

/** @param {number} [routeId] */
function isCurrentRoute(routeId) {
  return !routeId || routeId === deps.readView().routeId;
}

/** @param {string | null} repo @param {string} full @param {number} [routeId] */
function isCurrentFolder(repo, full, routeId) {
  if (!isCurrentRoute(routeId)) return false;
  const view = deps.readView();
  return view.mode === "repo" && view.repo === repo && view.repoFull === full;
}

/** @param {VoiceOfMLFilterFolder[] | null} tree */
function hasFolders(tree) {
  return !!tree?.length;
}

/** @param {string | null} repo */
async function initialFolders(repo) {
  try {
    const initial = await deps.initial(repo);
    if (initial && Array.isArray(initial.folders)) {
      return initial.folders.map(folder => ({
        name: folder.name, path: folder.path || folder.name, count: folder.count || 0,
        children: [], hasChildren: false, hasDirectFiles: true,
      }));
    }
  } catch (e) {}
  return null;
}

/** @param {string | null} repo @param {string} full @param {VoiceOfMLFilterFolder[] | null} tree @param {number} [routeId] */
async function loadUncachedFolders(repo, full, tree, routeId) {
  const initial = await initialFolders(repo);
  if (deps.readView().apiAvailable) {
    try {
      const remote = await deps.fetchFolders(repo, full);
      if (!isCurrentFolder(repo, full, routeId)) return { abandoned: true, tree };
      if (remote) {
        deps.cache.set(full, remote);
        tree = remote;
      }
    } catch (e) {}
  }
  if (!hasFolders(tree) && deps.readView().dataLoaded) tree = await loadLocalFolders(full, tree);
  if (!hasFolders(tree) && hasFolders(initial)) tree = initial;
  return { abandoned: false, tree };
}

/** @param {string} full @param {VoiceOfMLFilterFolder[] | null} tree */
async function loadLocalFolders(full, tree) {
  try {
    const local = await deps.localFolders(full);
    tree = local?.tree || [];
    if (tree.length) deps.cache.set(full, tree);
  } catch (e) {}
  return tree;
}

/** @param {VoiceOfMLFilterFolder[] | null} tree */
function showFolderTree(tree) {
  deps.publishTree(tree);
  const published = deps.readView().tree;
  if (published?.length) deps.tree.initialize(published);
  deps.tree.render();
}

function startFolderFilter() {
  const {repo, repoFull} = deps.readView();
  const full = repoFull || "";
  deps.elements.folderSection.style.display = "";
  deps.tree.updateControls(true);
  deps.elements.folderTree.innerHTML = '<div style="font-size:12px;color:var(--on-surface-variant);opacity:0.6">加载中...</div>';
  return {repo, full, tree: deps.cache.get(full) || null};
}

/** @param {number} [routeId] */
async function renderFilters(routeId) {
  const token = ++filterRenderToken;
  const extensionPromise = renderExtensionFilter(routeId);
  if (deps.readView().mode === "global") {
    deps.elements.repoSection.style.display = "";
    await renderRepoFilter(routeId);
    // A suspended global render must not overwrite a newer folder view.
    if (token !== filterRenderToken || !isCurrentRoute(routeId) || deps.readView().mode !== "global") return;
  } else {
    deps.elements.repoSection.style.display = "none";
  }
  if (deps.readView().mode === "repo") {
    let {repo, full, tree} = startFolderFilter();
    if (!hasFolders(tree)) {
      const loaded = await loadUncachedFolders(repo, full, tree, routeId);
      if (loaded.abandoned) return;
      tree = loaded.tree;
    }
    if (!isCurrentFolder(repo, full, routeId)) return;
    showFolderTree(tree);
  } else {
    deps.elements.folderSection.style.display = "none";
    deps.tree.updateControls(true);
  }
  await extensionPromise;
  if (isCurrentRoute(routeId) && token === filterRenderToken) filterRenderDone = token;
}

/** @param {number} [routeId] */
function retainFilterRenderingForRoute(routeId) {
  deps.tree.retain(routeId ?? deps.readView().routeId);
  if (filterRenderDone !== filterRenderToken) renderFilters(routeId);
}

/** @param {number} [routeId] */
async function renderRepoFilter(routeId) {
  /** @type {VoiceOfMLFilterCount[] | null} */
  var repos = deps.readView().repos;
  if (!repos || repos.length === 0) {
    try {
      var initial = await deps.initial(null);
      if (initial && Array.isArray(initial.repos)) repos = initial.repos;
    } catch (e) {}
  }
  if (deps.readView().apiAvailable && (!repos || repos.length === 0)) {
    try {
      repos = await deps.fetchRepos();
    } catch (e) {}
  }
  if (isCurrentRoute(routeId)) showRepoFilter(repos);
}

/** @param {VoiceOfMLFilterCount[] | null} repos */
function showRepoFilter(repos) {
  const ordered = Array.isArray(repos) ? repos.slice() : [];
  ordered.sort((a, b) => (a.count || 0) - (b.count || 0) ||
    String(a.name || "").localeCompare(String(b.name || ""), "zh-CN"));
  const items = ordered.map(repo => ({key: repo.name, label: repo.name.split("/").pop() || "", count: repo.count}));
  deps.lists.renderCheckboxList(deps.elements.repoList, items, deps.readView().selectedRepos, vals => deps.selectRepos(vals));
}

let extensionFilterRenderId = 0;

/** @param {VoiceOfMLFilterView} view */
function localExtensionCounts(view) {
  if (!deps.hasExtensionCounts()) return null;
  const counts = deps.extensionCounts(view.mode === "repo" ? view.repoFull : null);
  const names = Object.keys(counts).sort();
  return names.length ? names.map(name => ({name, count: counts[name] || 0})) : null;
}

/** @param {number} renderId @param {VoiceOfMLFilterView} previous @param {number} [routeId] */
function isCurrentExtensionRender(renderId, previous, routeId) {
  if (renderId !== extensionFilterRenderId || !isCurrentRoute(routeId)) return false;
  const view = deps.readView();
  return view.mode === previous.mode && view.repo === previous.repo && view.repoFull === previous.repoFull;
}

/** @param {VoiceOfMLFilterCount[]} extData */
function includeSelectedExtensions(extData) {
  const extMap = /** @type {Record<string, boolean>} */ ({});
  for (const item of extData) {
    if (item && item.name) extMap[item.name] = true;
  }
  for (const selected of deps.readView().selectedExtensions) {
    if (selected && !extMap[selected]) {
      extData.push({name: selected, count: 0});
      extMap[selected] = true;
    }
  }
}

/** @param {VoiceOfMLFilterCount[]} extData */
function showExtensionFilter(extData) {
  deps.publishExtensions(extData.filter(item => item && typeof item.name === "string"));
  includeSelectedExtensions(extData);
  const ordered = [];
  const rest = [];
  for (const item of extData) {
    if (!item || typeof item.name !== "string") continue;
    const index = deps.orderedExtensions.indexOf(item.name);
    if (index < 0) rest.push(item);
    else ordered.push({name: item.name, index, count: item.count || 0});
  }
  ordered.sort((a, b) => a.index - b.index || a.name.localeCompare(b.name));
  const items = ordered.map(item => ({key: item.name, label: "." + item.name, count: item.count}));
  deps.lists.renderExtensionTree(deps.elements.extList, items, rest, deps.readView().selectedExtensions, vals => deps.selectExtensions(vals));
}

/** @param {number} [routeId] */
async function renderExtensionFilter(routeId) {
  const renderId = ++extensionFilterRenderId;
  const view = deps.readView();
  /** @type {VoiceOfMLFilterCount[] | null} */
  let extData = localExtensionCounts(view);
  if (extData === null && deps.readView().apiAvailable) {
    try {
      extData = await deps.fetchExtensions(view.repo);
    } catch (e) {}
  }
  if (isCurrentExtensionRender(renderId, view, routeId)) showExtensionFilter(Array.isArray(extData) ? extData : []);
}


    return { render: renderFilters, renderExtensions: renderExtensionFilter, renderRepos: renderRepoFilter, retain: retainFilterRenderingForRoute, status: () => ({token: filterRenderToken, done: filterRenderDone}) };
  }
  /** @param {string[]} available @param {string[]} selected @param {boolean} invert */
  function bulkExtensions(available, selected, invert) {
    const current = new Set(selected);
    if (invert) return available.filter(extension => !current.has(extension));
    return available.every(extension => current.has(extension)) ? [] : available.slice();
  }
  globalThis.VoiceOfMLSidebarFilters = { create, bulkExtensions };
})();
