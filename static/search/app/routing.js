// Search routes, URL state and browser/reader navigation wiring.
let routeInitialized = false;
// Keep track of the last hash reflected in STATE, including normal state-driven
// replaceState updates, so a pending hashchange is not mistaken for that state.
let appliedRouteHash = window.location.hash;
let appliedSearchPath = window.location.pathname;

/** @param {string | null | undefined} repo @param {string | undefined} path */
function applyBrowserState(repo, path) {
  const nextRepo = repo || null;
  STATE.browserRepo = nextRepo;
  STATE.browserRepoFull = nextRepo ? "VoiceOfML/" + nextRepo : null;
  STATE.browserPath = nextRepo ? String(path || "").replace(/^\/+|\/+$/g, "") : "";
}

/** @param {string | null} repo @param {string} [path] @param {boolean} [openSidebar] */
function navigateFileViewer(repo, path = "", openSidebar = false) {
  applyBrowserState(repo, path);
  if (openSidebar && !STATE.leftSidebarOpen) {
    STATE.leftSidebarOpen = true;
    if (STATE.isMobile && !(history.state && typeof history.state === "object" && history.state.voiceSearchDrawer)) {
      rememberSearchDrawerOpen("left");
    }
    updateSidebarVisibility();
  }
  updateSidebarHeader();
  syncStateToURL();
  return renderSidebar(++browserRenderId);
}

const searchDrawerTokenSeed = Date.now().toString(36);
let searchDrawerTokenSerial = 0;
let searchDrawerHistorySide = "";
let searchDrawerHistoryBaseToken = "";
let searchDrawerHistoryBaseURL = "";
let searchDrawerHistoryPending = false;
/** @type {ReturnType<typeof setTimeout> | 0} */
let searchDrawerHistoryTimer = 0;

/** @param {"left" | "right" | ""} side */
function searchDrawerURL(side) {
  const state = readRouteState();
  state.leftSidebarOpen = side === "left";
  state.rightSidebarOpen = side === "right";
  const params = VoiceOfMLRoute.buildParams(state, fmtSizeUrl, {});
  state.filterRepos.forEach(repo => params.append("repo", VoiceOfMLRoute.repoParamValue(repo)));
  return VoiceOfMLRoute.url(params);
}

/** @returns {Record<string, unknown>} */
function currentSearchHistoryState() {
  const current = history.state;
  return current && typeof current === "object" ? { ...current } : {};
}

function nextSearchDrawerToken() {
  searchDrawerTokenSerial += 1;
  return searchDrawerTokenSeed + "-" + String(searchDrawerTokenSerial);
}

function commitSearchHistoryLocation() {
  appliedRouteHash = window.location.hash;
  appliedSearchPath = window.location.pathname;
}

function adoptSearchHistoryLocation() {
  commitSearchHistoryLocation();
}

function syncSearchURL() {
  adoptSearchHistoryLocation();
  syncStateToURL();
}

/** @param {"left" | "right"} side */
function rememberSearchDrawerOpen(side) {
  const current = currentSearchHistoryState();
  if (current.voiceSearchDrawer) {
    /** @type {Record<string, unknown>} */
    const openState = { ...current, voiceSearchDrawer: side };
    const baseToken = typeof current.voiceSearchBaseToken === "string"
      ? current.voiceSearchBaseToken : nextSearchDrawerToken();
    const baseURL = typeof current.voiceSearchDrawerBase === "string"
      ? current.voiceSearchDrawerBase : new URL(searchDrawerURL(""), location.href).href;
    openState.voiceSearchBaseToken = baseToken;
    openState.voiceSearchDrawerBase = baseURL;
    history.replaceState(openState, "", searchDrawerURL(side));
    searchDrawerHistorySide = side;
    searchDrawerHistoryBaseToken = baseToken;
    searchDrawerHistoryBaseURL = baseURL;
    searchDrawerHistoryPending = false;
    commitSearchHistoryLocation();
    return;
  }
  const token = nextSearchDrawerToken();
  const closedURL = new URL(searchDrawerURL(""), location.href).href;
  const baseState = { ...current, voiceSearchBaseToken: token };
  history.replaceState(baseState, "", closedURL);
  const drawerState = { ...baseState, voiceSearchDrawer: side, voiceSearchDrawerBase: closedURL };
  history.pushState(drawerState, "", searchDrawerURL(side));
  searchDrawerHistorySide = side;
  searchDrawerHistoryBaseToken = token;
  searchDrawerHistoryBaseURL = closedURL;
  searchDrawerHistoryPending = false;
  commitSearchHistoryLocation();
}

function forgetSearchDrawerHistory() {
  searchDrawerHistorySide = "";
  searchDrawerHistoryBaseToken = "";
  searchDrawerHistoryBaseURL = "";
  searchDrawerHistoryPending = false;
  if (searchDrawerHistoryTimer && typeof clearTimeout === "function") {
    clearTimeout(searchDrawerHistoryTimer);
    searchDrawerHistoryTimer = 0;
  }
}

function closeSearchDrawerHistory() {
  const state = history.state;
  if (!state || typeof state !== "object" || !state.voiceSearchDrawer) return false;
  searchDrawerHistorySide = state.voiceSearchDrawer === "right" ? "right" : "left";
  if (typeof state.voiceSearchBaseToken === "string") searchDrawerHistoryBaseToken = state.voiceSearchBaseToken;
  if (typeof state.voiceSearchDrawerBase === "string") searchDrawerHistoryBaseURL = state.voiceSearchDrawerBase;
  searchDrawerHistoryPending = true;
  history.back();
  if (typeof setTimeout === "function") {
    if (searchDrawerHistoryTimer && typeof clearTimeout === "function") clearTimeout(searchDrawerHistoryTimer);
    searchDrawerHistoryTimer = setTimeout(() => {
      searchDrawerHistoryTimer = 0;
      if (!searchDrawerHistoryPending) return;
      searchDrawerHistoryPending = false;
      const fallback = currentSearchHistoryState();
      delete fallback.voiceSearchDrawer;
      history.replaceState(fallback, "", searchDrawerURL(""));
      forgetSearchDrawerHistory();
      commitSearchHistoryLocation();
      syncStateToURL();
    }, 1000);
  }
  return true;
}

/** @param {PopStateEvent} event */
function handleSearchDrawerPopState(event) {
  const state = event && event.state && typeof event.state === "object" ? event.state : null;
  const side = state && (state.voiceSearchDrawer === "left" || state.voiceSearchDrawer === "right")
    ? state.voiceSearchDrawer : "";
  if (side) {
    const openState = { ...state };
    if (typeof openState.voiceSearchBaseToken !== "string") {
      openState.voiceSearchBaseToken = searchDrawerHistoryBaseToken || nextSearchDrawerToken();
      history.replaceState(openState, "", location.href);
    }
    if (typeof openState.voiceSearchDrawerBase !== "string") openState.voiceSearchDrawerBase = searchDrawerHistoryBaseURL || location.href;
    searchDrawerHistorySide = side;
    searchDrawerHistoryBaseToken = /** @type {string} */ (openState.voiceSearchBaseToken);
    searchDrawerHistoryBaseURL = /** @type {string} */ (openState.voiceSearchDrawerBase);
    searchDrawerHistoryPending = false;
    if (searchDrawerHistoryTimer && typeof clearTimeout === "function") {
      clearTimeout(searchDrawerHistoryTimer);
      searchDrawerHistoryTimer = 0;
    }
    STATE.leftSidebarOpen = side === "left";
    STATE.rightSidebarOpen = side === "right";
    updateSidebarVisibility();
    updateSidebarHeader();
    commitSearchHistoryLocation();
    syncStateToURL();
    return true;
  }
  if (!searchDrawerHistorySide && !searchDrawerHistoryPending) return false;
  const token = typeof state?.voiceSearchBaseToken === "string" ? state.voiceSearchBaseToken : "";
  const matchesBase = (!!token && token === searchDrawerHistoryBaseToken)
    || (!!searchDrawerHistoryBaseURL && sameSearchLocation(location.href, searchDrawerHistoryBaseURL));
  if (!matchesBase) {
    forgetSearchDrawerHistory();
    return false;
  }
  forgetSearchDrawerHistory();
  if (STATE.isMobile) {
    STATE.leftSidebarOpen = false;
    STATE.rightSidebarOpen = false;
    updateSidebarVisibility();
    updateSidebarHeader();
  }
  commitSearchHistoryLocation();
  syncStateToURL();
  return true;
}

/** @param {string} left @param {string} right */
function sameSearchLocation(left, right) {
  try { return new URL(left, location.href).href === new URL(right, location.href).href; }
  catch (_) { return false; }
}

function restoreSearchDrawerHistory() {
  if (readerHost.overlay || new URL(location.href).searchParams.has("reader")) return;
  const state = history.state;
  if (state && typeof state === "object" && state.voiceSearchDrawer) {
    searchDrawerHistorySide = state.voiceSearchDrawer === "right" ? "right" : "left";
    searchDrawerHistoryBaseToken = typeof state.voiceSearchBaseToken === "string" ? state.voiceSearchBaseToken : "";
    searchDrawerHistoryBaseURL = typeof state.voiceSearchDrawerBase === "string" ? state.voiceSearchDrawerBase : "";
    return;
  }
  if (!STATE.isMobile) return;
  const side = STATE.leftSidebarOpen ? "left" : STATE.rightSidebarOpen ? "right" : "";
  if (side) rememberSearchDrawerOpen(side);
}

/** @param {ReturnType<typeof VoiceOfMLRoute.parse>} route @param {string} previousMode @param {string | null} previousRepo */
function applyRouteScope(route, previousMode, previousRepo) {
  STATE.mode = route.mode;
  STATE.repo = route.repo;
  STATE.repoFull = route.repo ? "VoiceOfML/" + route.repo : null;
  if (previousMode === STATE.mode && previousRepo === STATE.repo) return;
  STATE.page = 1;
  if (STATE.results.length === 0) STATE.total = 0;
  prepareRouteTransitionResults();
  STATE.browserPath = "";
  folderContentsCache.clear();
}

/** @param {VoiceOfMLRouteProjection} projected */
function applyRouteToggles(projected) {
  STATE.searchFolders = projected.searchFolders;
  if (DOM.searchFoldersToggle) DOM.searchFoldersToggle.checked = STATE.searchFolders;
  STATE.exact = projected.exact;
  if (DOM.exactSearchToggle) DOM.exactSearchToggle.checked = STATE.exact;
  STATE.useLocalMode = projected.useLocalMode;
  if (DOM.localModeToggle) DOM.localModeToggle.checked = STATE.useLocalMode;
  // Exact mode is also implemented by the Worker.
  setExactSearchSectionVisible(true, false);
  STATE.recordHistory = projected.recordHistory;
  if (DOM.historyToggle) DOM.historyToggle.checked = STATE.recordHistory;
  STATE.useMirrorLinks = projected.useMirrorLinks;
  if (DOM.mirrorLinksToggle) DOM.mirrorLinksToggle.checked = STATE.useMirrorLinks;
}

/** @param {VoiceOfMLRouteParams} params */
function applyRouteSearchParams(params) {
  const projected = VoiceOfMLRoute.project(params, STATE.mode, routeInitialized);
  STATE.query = projected.query;
  if (projected.queryTruncated) showToast("搜索内容已限制为 256 个字符");
  STATE.filterRepos = projected.filterRepos;
  if (projected.filterExtensions === null) {
    STATE.filterExtensions = loadStoredExtensionFilters();
  } else {
    STATE.filterExtensions = projected.filterExtensions;
    saveStoredExtensionFilters();
  }
  STATE.filterFolderSelfs = [];
  STATE.filterFolderSubtrees = folderSubtreesForRepos(projected.filterRepos);
  STATE.folderFilterRepos = projected.filterRepos.slice();
  sidebarFolderTree?.refresh();
  if (typeof updateFilterCancelButtons === "function") updateFilterCancelButtons();
  applyBrowserState(projected.browserRepo, projected.browserPath);
  STATE.sort = projected.sort;
  DOM.sortSelect.value = STATE.sort;
  STATE.filterMinSize = parseSizeStr(params.min_size);
  STATE.filterMaxSize = parseSizeStr(params.max_size);
  applyRouteToggles(projected);
  return projected;
}

/** @param {ReturnType<typeof VoiceOfMLRoute.parse>} route @param {VoiceOfMLRouteProjection} projected @param {string} prevMode */
function applyRouteSidebarVisibility(route, projected, prevMode) {
  const keepMobileSidebarOpen = STATE.isMobile && STATE.leftSidebarOpen
    && prevMode === "repo" && route.mode === "global" && route.params.sidebar === "0";
  STATE.leftSidebarOpen = keepMobileSidebarOpen || projected.leftSidebarOpen;
  STATE.rightSidebarOpen = projected.rightSidebarOpen;
}

/** @param {boolean} sameSearchView @param {string} previousPath */
function syncAppliedRouteInput(sameSearchView, previousPath) {
  searchInputController?.syncSize(sameSearchView);
  const directoryOnly = sameSearchView && STATE.mode === "repo" && previousPath !== STATE.browserPath;
  if (directoryOnly && searchComposing) searchInputController?.invalidateVisit();
  if (!directoryOnly && !searchComposing && !initialSearchDraft) setSearchInputValue(STATE.query);
}

/** @param {boolean} sameSearchView @param {string} previousPath @param {boolean} preserveSameView */
function reconcileAppliedRouteSearch(sameSearchView, previousPath, preserveSameView) {
  if (!sameSearchView) {
    if (routeInitialized) searchInputController?.invalidateVisit();
    searchInputController?.cancelPending();
    readerReturnPosition.invalidate();
    if (!cancelActiveSearch()) return false;
  }
  const owner = searchId;
  if (!sameSearchView || (!preserveSameView && previousPath === STATE.browserPath)) cancelPositionRestore();
  return owner === searchId;
}

const ROUTER = {
  parse: () => VoiceOfMLRoute.parse(window.location.hash),
  /** @param {string} mode @param {string | null} [repo] @param {string} [folder] */
  navigate: (mode, repo, folder) => {
    if (mode === "repo" && repo) navigateFileViewer(repo, folder || "", true);
    else if (mode === "global") navigateFileViewer(null, "", true);
  },
  apply(preserveSameView = false) {
    appliedRouteHash = window.location.hash;
    appliedSearchPath = window.location.pathname;
    const route = this.parse();
    const prevMode = STATE.mode;
    const prevRepo = STATE.repo;
    const previousPath = STATE.browserPath;
    const previousBrowserRepo = STATE.browserRepo;
    const previousSearchKey = routeInitialized ? getSearchViewKey() : null;
    const wasSidebarExpanded = DOM.leftSidebar && DOM.leftSidebar.classList.contains("expanded-wide");
    saveSearchViewSnapshot();
    applyRouteScope(route, prevMode, prevRepo);
    const projected = applyRouteSearchParams(route.params);
    applyRouteSidebarVisibility(route, projected, prevMode);
    const sameSearchView = previousSearchKey === getSearchViewKey();
    syncAppliedRouteInput(sameSearchView, previousPath);
    if (!reconcileAppliedRouteSearch(sameSearchView, previousPath, preserveSameView)) return;
    updateSidebarVisibility();
    const keepSidebarExpanded = projected.wide || (prevMode !== STATE.mode && wasSidebarExpanded);
    DOM.leftSidebar.classList.toggle("expanded-wide", keepSidebarExpanded);
    this.updateUI();
    updateRandomTxtVisibility();
    this.renderAppliedRoute({ prevMode, prevRepo, previousPath, previousBrowserRepo, sameSearchView, preserveSameView, wasSidebarExpanded, params: route.params });
    routeInitialized = true;
    if (window.location.hash && window.location.hash !== "#/" && !window.location.hash.startsWith("#/?")) syncStateToURL();
    persistSearchSession();
  },
  /** @param {{prevMode: string, prevRepo: string | null, previousPath: string, previousBrowserRepo: string | null, sameSearchView: boolean, preserveSameView: boolean, wasSidebarExpanded: boolean, params: VoiceOfMLRouteParams}} view */
  renderAppliedRoute({ prevMode, prevRepo, previousPath, previousBrowserRepo, sameSearchView, preserveSameView, wasSidebarExpanded, params }) {
    const directoryChanged = JSON.stringify([previousBrowserRepo, previousPath]) !== JSON.stringify([STATE.browserRepo, STATE.browserPath]);
    if (sameSearchView && (preserveSameView || directoryChanged)) {
      this.renderRetainedRoute(directoryChanged);
    } else if (prevMode !== STATE.mode || prevRepo !== STATE.repo) {
      this.onModeChanged();
      if (wasSidebarExpanded && !params.wide) syncStateToURL();
    } else {
      const routeId = ++routeRenderId;
      searchWithInitialFallback();
      renderSidebarAndFiltersDeferred(routeId);
    }
  },
  /** @param {boolean} directoryChanged */
  renderRetainedRoute(directoryChanged) {
    const routeId = ++routeRenderId;
    if (directoryChanged) renderSidebar(++browserRenderId);
    retainFilterRenderingForRoute(routeId);
  },
  updateUI: function() {
    DOM.headerLogo.href = "/search/";
    if (STATE.mode === "global") {
      DOM.headerTitle.textContent = "VoiceOfML";
      DOM.searchInput.placeholder = "搜索 VoiceOfML 数据仓库...";
    } else {
      DOM.headerTitle.textContent = STATE.repo;
      DOM.searchInput.placeholder = "搜索 " + STATE.repo + "...";
    }
    updateSidebarHeader();
  },
  onModeChanged: function() {
    updateSidebarHeader();
    if (!STATE.isMobile && STATE.results.length === 0 && STATE.filterExtensions.length === 0) {
      DOM.resultsList.innerHTML = "";
      DOM.emptyState.style.display = "none";
      STATE.resultsSkeletonActive = true;
      renderResultsSkeleton();
    }
    const routeId = ++routeRenderId;
    searchWithInitialFallback();
    renderSidebarAndFiltersDeferred(routeId);
  },
};

/** @param {unknown} value */
function normalizeSearchSort(value) {
  return value === "name" || value === "size" ? value : "relevance";
}

function buildSearchURLParams(options = {}) {
  return VoiceOfMLRoute.buildParams(readRouteState(), fmtSizeUrl, options);
}

function buildReaderSearchParams() {
  const params = buildSearchURLParams({ includeQuery: false, displaySizes: true });
  for (const repo of STATE.filterRepos) params.append("repo", VoiceOfMLRoute.repoParamValue(repo));
  return params;
}

// Only URL-facing state crosses the routing boundary; result/scroll ownership stays here.
function readRouteState() {
  return {
    mode: STATE.mode, repo: STATE.repo, browserRepo: STATE.browserRepo, browserPath: STATE.browserPath,
    query: STATE.query, sort: STATE.sort,
    filterRepos: STATE.filterRepos.slice(), filterExtensions: STATE.filterExtensions.slice(),
    filterFolderSelfs: STATE.filterFolderSelfs.slice(), filterFolderSubtrees: STATE.filterFolderSubtrees.slice(),
    filterMinSize: STATE.filterMinSize, filterMaxSize: STATE.filterMaxSize,
    searchFolders: STATE.searchFolders, exact: STATE.exact, useLocalMode: STATE.useLocalMode,
    recordHistory: STATE.recordHistory, useMirrorLinks: STATE.useMirrorLinks,
    leftSidebarOpen: STATE.leftSidebarOpen, rightSidebarOpen: STATE.rightSidebarOpen,
    wide: DOM.leftSidebar.classList.contains("expanded-wide"),
  };
}
/** @param {string} rawUrl */
function preserveReaderHistoryUrl(rawUrl) {
  try {
    if (!readerHost) return rawUrl;
    const current = new URL(location.href);
    const rawReader = current.searchParams.get("reader");
    if (!rawReader) return rawUrl;
    const state = history.state;
    // Keep a shared link's reader parameter until startup validates it. An
    // obsolete owned overlay entry is discarded instead of being preserved.
    if (state && typeof state === "object" && state.voiceReaderOverlay === true &&
        !readerHost.navigation.isOwnedReaderState(state)) return rawUrl;
    const url = new URL(rawUrl, location.origin);
    if (url.origin !== location.origin) return rawUrl;
    url.searchParams.set("reader", rawReader);
    return url.href;
  } catch (_) { return rawUrl; }
}

/** @type {ReturnType<typeof VoiceOfMLRouter.create> | undefined} */
let routeNavigation;
function getRouteNavigation() {
  return routeNavigation || (routeNavigation = VoiceOfMLRouter.create({
    readState: readRouteState, buildParams: options => buildSearchURLParams(options),
    readerOpen: () => !!readerHost.overlay,
    currentURL: () => window.location.hash,
    replaceURL: url => history.replaceState(history.state, "", preserveReaderHistoryUrl(url)),
    commitAppliedURL: url => { appliedRouteHash = url; },
    persistSession: () => persistSearchSession(),
  }));
}
function syncStateToURL() {
  // A hash assignment is visible synchronously, before hashchange applies its
  // state. Never serialize the previous view over that pending destination.
  if (window.location.hash === appliedRouteHash) getRouteNavigation().sync();
}

/** @param {number} routeId */
function renderSidebarAndFiltersDeferred(routeId) {
  if (!routeId || routeId === routeRenderId) renderSidebar(++browserRenderId);
  requestAnimationFrame(function() {
    if (routeId && routeId !== routeRenderId) return;
    renderFilters(routeId);
  });
}

function prepareRouteTransitionResults() {
  saveSearchViewSnapshot();
  cancelQuickScroll();
}

// Keep declarations visible to later classic host scripts under isolated type checking.
void { routeInitialized, appliedRouteHash, appliedSearchPath, applyBrowserState, navigateFileViewer, searchDrawerURL, rememberSearchDrawerOpen, closeSearchDrawerHistory, forgetSearchDrawerHistory, handleSearchDrawerPopState, restoreSearchDrawerHistory, adoptSearchHistoryLocation, syncSearchURL, applyRouteScope, applyRouteToggles, applyRouteSearchParams, applyRouteSidebarVisibility, syncAppliedRouteInput, reconcileAppliedRouteSearch, ROUTER, normalizeSearchSort, buildSearchURLParams, buildReaderSearchParams, readRouteState, routeNavigation, getRouteNavigation, syncStateToURL, renderSidebarAndFiltersDeferred, prepareRouteTransitionResults };
