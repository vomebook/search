// Directory browsing: explicit view and effect ports, owned lifecycle.
(function () {
  /** @param {VoiceOfMLSidebarDirectoryDependencies} deps */
  function create(deps) {
/** @type {Map<string, number>} */
const sidebarRetryCounts = new Map();

/** @param {number | undefined} routeId @param {number} activeRouteId */
function matchesRoute(routeId, activeRouteId) {
  return !routeId || routeId === activeRouteId;
}

/** @param {string} path @param {number | undefined} routeId */
function readBrowserRoute(path, routeId) {
  const view = deps.readView();
  return matchesRoute(routeId, view.routeId) && view.repo && view.browserPath === path ? view : null;
}

/** @param {string | null} repo @param {string} path */
function browserKey(repo, path) {
  return repo + "|" + (path || "");
}

/** @param {unknown} value */
function isBrowserListing(value) {
  if (!value || typeof value !== "object") return false;
  const listing = /** @type {{folders?: unknown, files?: unknown}} */ (value);
  return Array.isArray(listing.folders) || Array.isArray(listing.files);
}

/** @param {number} [routeId] */
function renderSidebar(routeId) {
  const view = deps.readView();
  return !view.repo ? renderRepoList(routeId) : renderBrowser(view.browserPath || "", routeId);
}

/** @param {number} [routeId] */
async function renderRepoList(routeId) {
  let {repos} = deps.readView();
  if (!repos?.length) {
    const initial = await deps.initial(null);
    if (initial && Array.isArray(initial.repos) && initial.repos.length) {
      if (!matchesRoute(routeId, deps.readView().routeId)) return;
      deps.renderRepos(initial.repos);
      deps.prefetchRepoRoots?.(initial.repos);
      repos = initial.repos;
    }
    if (deps.readView().apiAvailable) {
      const freshRepos = await deps.fetchRepos();
      if (Array.isArray(freshRepos) && freshRepos.length) repos = freshRepos;
    }
  }
  if (matchesRoute(routeId, deps.readView().routeId)) showRepoListing(repos);
}

/** @param {ReturnType<typeof deps.readView>["repos"]} repos */
function showRepoListing(repos) {
  if (!Array.isArray(repos) || repos.length === 0) {
    deps.scroll.activate("global");
    deps.view.message('<div class="sidebar-loading">暂无仓库</div>');
    deps.scroll.restore();
    deps.updateHeader();
    return;
  }
  deps.renderRepos(repos);
  deps.prefetchRepoRoots?.(repos);
}

/** @param {HTMLElement} list @param {string} path @param {number | undefined} routeId */
function retryBrowser(list, path, routeId) {
  const view = readBrowserRoute(path, routeId);
  if (!view) return;
  const key = browserKey(view.repoFull, path);
  const tries = sidebarRetryCounts.get(key) || 0;
  if (tries >= 2) {
    list.innerHTML = '<div class="sidebar-loading">加载失败</div>';
    return;
  }
  sidebarRetryCounts.set(key, tries + 1);
  list.innerHTML = '<div class="sidebar-loading">加载失败，正在重试...</div>';
  setTimeout(() => {
    const active = readBrowserRoute(path, routeId);
    if (active) renderBrowser(path, routeId || active.routeId);
  }, 1200);
}

/** @param {string} currentRepo @param {string} path */
function raceBrowserContents(currentRepo, path) {
  const local = deps.ensureLocal(false, true)
    .then(ok => ok ? deps.localContents(currentRepo, path) : null).catch(() => null);
  const {apiAvailable, repo} = deps.readView();
  let remote;
  if (apiAvailable) {
    try { remote = Promise.resolve(deps.fetchContents(repo, path)).catch(() => null); }
    catch (e) { remote = Promise.resolve(null); }
  } else remote = Promise.resolve(null);
  return Promise.race([
    local.then(result => ({ result, fallback: remote })),
    remote.then(result => ({ result, fallback: local }))
  ]);
}

/** @param {string} path @param {number} [routeId] */
async function renderBrowser(path, routeId) {
  const view = deps.readView();
  if (!matchesRoute(routeId, view.routeId)) return;
  deps.scroll.activate(deps.scroll.keyFor(view.repoFull || view.repo, path));
  const {list, currentRepo} = deps.view.begin(/** @type {string} */ (view.repo), path, () => deps.readView().repoFull || "");
  const isCurrentLocal = () => readBrowserRoute(path, routeId)?.repoFull === currentRepo;
  /** @type {VoiceOfMLSidebarEntries | null | undefined} */
  let data = deps.browserContents?.(currentRepo, path) || undefined;
  /** @type {VoiceOfMLSidebarEntries | null} */
  let displayedData = null;
  deps.refreshAssets(list, currentRepo, path, routeId, () => displayedData);
  const {useLocalMode, dataLoaded, apiAvailable, repo} = deps.readView();
  if (!data && !(useLocalMode && dataLoaded) && deps.staticContents) {
    try {
      const staticData = await deps.staticContents(currentRepo, path);
      if (!isCurrentLocal()) return;
      if (isBrowserListing(staticData)) data = staticData;
    } catch (e) {}
  }
  if (!data && useLocalMode && dataLoaded) {
    try {
      data = await deps.localContents(currentRepo, path);
      if (!isCurrentLocal()) return;
    } catch (e) {}
  }
  if (!data && !path && !useLocalMode && apiAvailable) {
    try {
      const direct = await deps.fetchContents(repo || currentRepo, path);
      if (!isCurrentLocal()) return;
      if (isBrowserListing(direct)) data = direct;
    } catch (e) {}
  }
  if (!data && !path) {
    if (useLocalMode && !dataLoaded) {
      const first = await raceBrowserContents(currentRepo, path);
      const raced = first.result || await first.fallback;
      if (!isCurrentLocal()) return;
      if (isBrowserListing(raced)) data = raced;
    }
    if (!data) {
      const initial = await deps.initial(deps.readView().repo);
      if (initial && readBrowserRoute(path, routeId)?.repo === currentRepo.split("/").pop()) {
        deps.view.items(list, initial, currentRepo, path);
        data = displayedData = initial;
      }
    }
  }
  return completeBrowserListing(data);

  /** @param {VoiceOfMLSidebarEntries | null | undefined} contents */
  async function completeBrowserListing(contents) {
    if (!contents) {
      // The local cache can fill while the initial listing is pending.
      const active = deps.readView();
      contents = deps.cache.get(browserKey(active.repoFull, path));
      if (!contents && path && active.useLocalMode && !active.dataLoaded) {
        const first = await raceBrowserContents(currentRepo, path);
        contents = first.result || await first.fallback;
        if (!isCurrentLocal()) return;
      }
    }
    if (contents) publishListing(contents);
    else await tryRemainingSources();
  }

  async function tryRemainingSources() {
    let contents;
    const {apiAvailable, repo} = deps.readView();
    if (apiAvailable) {
      try {
        contents = await deps.fetchContents(repo, path);
        if (readBrowserRoute(path, routeId)?.repo !== repo) return;
      } catch (e) {}
    }
    if (!contents) {
      const {dataLoaded, repoFull} = deps.readView();
      if (dataLoaded) {
        try {
          contents = await deps.localContents(repoFull, path);
          if (!isCurrentLocal()) return;
        } catch (e) {}
      }
    }
    publishListing(contents);
  }

  /** @param {VoiceOfMLSidebarEntries | null | undefined} contents */
  function publishListing(contents) {
    if (!contents || (!contents.folders && !contents.files)) {
      if (!displayedData) retryBrowser(list, path, routeId);
      return;
    }
    sidebarRetryCounts.delete(browserKey(deps.readView().repoFull, path));
    // The accepted initial root listing was already mounted above.
    if (contents !== displayedData) {
      deps.view.items(list, contents, currentRepo, path);
      displayedData = contents;
    }
  }
}
    return { render: renderSidebar, repos: renderRepoList, browse: renderBrowser, resetRetries: () => sidebarRetryCounts.clear() };
  }
  /** @type {typeof globalThis & {VoiceOfMLSidebarDirectory: typeof VoiceOfMLSidebarDirectory}} */
  const globals = globalThis;
  globals.VoiceOfMLSidebarDirectory = {create};
})();
