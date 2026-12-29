// Search query input, request body/cache, startup payload and local corpus load.
/** @type {Promise<boolean> | null} */
let localDataPromise = null;
const SEARCH_CACHE_TTL = 8 * 60 * 1000;
const SEARCH_CACHE_MAX = 60;
const searchResponseStore = VoiceOfMLSearchResponseStore.create({
  limit: SEARCH_CACHE_MAX, ttl: SEARCH_CACHE_TTL,
  getSearchViewKey: () => getSearchViewKey(),
  rememberSearchPageMetadata: data => rememberSearchPageMetadata(data),
});
const INITIAL_BASE_URL = "data/initial";
/** @type {BoundedResponseCache<{data: SearchInitialPayload, time: number}>} */
const initialPayloadCache = new BoundedResponseCache(16, SEARCH_CACHE_TTL);

/**
 * The store returns the input unchanged or a shallow page clone. Bootstrap also
 * passes partial legacy payloads; the assertion is not field validation.
 * @template T
 * @param {T} data
 * @returns {T}
 */
function cloneSearchData(data) {
  return /** @type {T} */ (searchResponseStore.cloneSearchData(/** @type {VoiceOfMLSearchWindowPageData} */ (data)));
}

/** @param {string} key */
function getCachedSearchResponse(key) { return searchResponseStore.getCachedSearchResponse(key); }

function cancelPendingSearchCacheWrites() { searchResponseStore.cancelPendingSearchCacheWrites(); }

/** @param {string} key @param {VoiceOfMLSearchWindowPageData} data @param {boolean} [defer] @param {number} [acquiredAt] @param {boolean} [fromInitial] */
function setCachedSearchResponse(key, data, defer = false, acquiredAt = Date.now(), fromInitial = false) {
  if (!fromInitial && canUseInitialSearchPayload() && key === getCurrentSearchCacheKey(1)) initialPayloadCache.delete(getInitialPayloadUrl());
  searchResponseStore.setCachedSearchResponse(key, data, defer, acquiredAt);
}

/** @param {number} page */
function buildCurrentSearchBody(page) {
  return buildSearchApiBody(buildLocalSearchParams(page || STATE.page || 1), undefined, true);
}

/** @param {number} page */
function getCurrentSearchCacheKey(page) {
  return getSearchApiBase() + "|" + stableSearchStringify(buildCurrentSearchBody(page));
}

function getSearchApiBase() {
  return STATE.repoFull ? API_BASE + "/api/search/" + STATE.repo : API_BASE + "/api/search";
}

/** @param {string[] | null | undefined} paths @param {boolean | undefined} foldersNormalized @param {(paths: string[] | null | undefined) => string[]} normalizeRaw @returns {string[]} */
function normalizedFolderPaths(paths, foldersNormalized, normalizeRaw) {
  return foldersNormalized ? (paths || []) : normalizeRaw(paths);
}

/** @param {VoiceOfMLSearchRequestBody} body @param {PagesSearchParams} params @param {boolean} repoScoped @param {boolean | undefined} foldersNormalized */
function applySearchBodyCollectionFilters(body, params, repoScoped, foldersNormalized) {
  if (!repoScoped && params.repos?.length) body.repos = params.repos;
  if (params.extensions?.length) body.extensions = params.extensions;
  if (params.folderMatchMode === "mixed") {
    const folders = normalizedFolderPaths(params.folders, foldersNormalized, rawFolderFilterPaths);
    if (folders.length) body.folders = folders;
    body.folder_match_mode = "mixed";
    body.folder_selfs = normalizedFolderPaths(params.folderSelfs, foldersNormalized, rawFolderFilterPaths);
    body.folder_subtrees = normalizedFolderPaths(params.folderSubtrees, foldersNormalized, rawFolderSubtreePaths);
  }
}

/** @param {PagesSearchParams} params @param {boolean} [repoScoped] @param {boolean} [foldersNormalized] */
function buildSearchApiBody(params, repoScoped = !!STATE.repoFull, foldersNormalized) {
  /** @type {VoiceOfMLSearchRequestBody} */
  const body = { page: params.page || 1, page_size: params.pageSize || STATE.pageSize };
  if (params.q) body.q = params.q;
  applySearchBodyCollectionFilters(body, params, repoScoped, foldersNormalized);
  if (params.anchorId !== undefined) body.anchor_id = params.anchorId;
  if (params.minSize !== null) body.min_size = params.minSize;
  if (params.maxSize !== null) body.max_size = params.maxSize;
  body.sort = normalizeSearchSort(params.sort);
  if (!params.searchFolders) body.search_folders = false;
  if (params.exact) body.exact = true;
  return body;
}

function readInitialSearchView() {
  return {
    pageSize: STATE.pageSize,
    page: STATE.page, query: STATE.query, sort: STATE.sort || "relevance",
    searchFolders: STATE.searchFolders, exact: STATE.exact,
    repoFilters: STATE.filterRepos.length, extensionFilters: STATE.filterExtensions.length,
    repoFilterNames: STATE.filterRepos.slice(),
    folderSelfFilters: STATE.filterFolderSelfs.length,
    folderSubtreeFilters: STATE.filterFolderSubtrees.length,
    folderSubtreePaths: STATE.filterFolderSubtrees.slice(),
    minSize: STATE.filterMinSize, maxSize: STATE.filterMaxSize,
    mode: STATE.mode, repo: STATE.repo, repoFull: STATE.repoFull,
  };
}

/** @type {ReturnType<typeof VoiceOfMLSearchBootstrap.create> | undefined} */
var searchBootstrap;
/** @returns {ReturnType<typeof VoiceOfMLSearchBootstrap.create>} */
function getSearchBootstrap() {
  return searchBootstrap ||= VoiceOfMLSearchBootstrap.create({
    view: () => readInitialSearchView(), intent: () => searchIntentId,
    viewKey: () => getSearchViewKey(),
    cache: initialPayloadCache, fetchJSON: (url, timeout) => fetchJsonWithTimeout(url, timeout),
    eligible: () => canUseInitialSearchPayload(), payloadURL: () => getInitialPayloadUrl(),
    tryPayload: (mode, repo, intent) => tryInitialSearchPayload(mode, repo, intent),
    applyPayload: (data, intent, acquiredAt) => applyInitialSearchPayload(data, intent, acquiredAt),
    cachedResponse: () => getCachedSearchResponse(getCurrentSearchCacheKey(1)),
    cloneData: data => cloneSearchData(data), identity: data => searchResponseStore.identities.get(data),
    cancelSearch: () => cancelActiveSearch(), commitPage: data => commitInitialSearchPage(data),
    cacheResponse: (page, acquiredAt) => setCachedSearchResponse(getCurrentSearchCacheKey(1), /** @type {VoiceOfMLSearchWindowPageData} */ (page), false, acquiredAt, true),
    markUnverified: (record, page) => searchPageMetadata.set(/** @type {object} */ (record), { unverifiedInitial: true,
      total: page.total, page: 1, page_size: page.page_size }),
    renderPage: () => renderInitialSearchPage(),
    syncRoute: () => {
      // A pending hash navigation must not be overwritten by an arriving payload.
      if (window.location.hash === appliedRouteHash) syncStateToURL();
      else if (!readerHost.overlay) persistSearchSession();
    },
    prefetch: () => prefetchNextPage(), scheduleLocalData: () => scheduleBackgroundLocalDataLoad(),
    search: () => doSearch(),
  });
}

// This slot holds one uncommitted response while startup checks for a saved
// viewport. Only the first ordinary API search may adopt it, by exact body key.
/** @type {{key: string, response: Promise<VoiceOfMLSearchWindowPageData>, controller: AbortController, cleanup: () => void} | null} */
let startupSearchPage = null;

function cancelStartupSearchPage() {
  const entry = startupSearchPage;
  startupSearchPage = null;
  entry?.cleanup();
  entry?.controller.abort();
}

function canWarmStartupSearch() {
  const connection = navigator.connection;
  return location.pathname === "/search/" && !document.hidden && navigator.onLine &&
    !connection?.saveData && connection?.effectiveType !== "2g" && connection?.effectiveType !== "slow-2g" &&
    !history.state?.voiceReaderOverlay;
}

function startStartupSearchWork() {
  if (!canWarmStartupSearch()) return;
  const route = ROUTER.parse();
  if (route.mode !== "global") return;
  const view = VoiceOfMLRoute.project(route.params, route.mode, false);
  if (!view.query.trim() || view.useLocalMode) {
    if (view.useLocalMode) {
      // Warm the Worker handshake for the first filter or restored search, while
      // leaving corpus loading until positions are restored or a search needs it.
      warmStartupSearchWorker();
    }
    return;
  }
  if (apiAvailable) startStartupSearchPage(route.params, view);
}

function warmStartupSearchWorker() {
  if (!window.Worker) return;
  // Reuse the client's normal handshake. Only the restored route may load the
  // corpus or query it; a failed warmup leaves the normal retry path intact.
  getCorpusClient().ensure().catch(() => {});
}

/** @param {VoiceOfMLRouteParams} params @param {ReturnType<typeof VoiceOfMLRoute.project>} view */
function startStartupSearchPage(params, view) {
  const base = getSearchApiBase();
  const body = buildSearchApiBody({
    q: view.query, page: 1, pageSize: STATE.pageSize, repos: view.filterRepos,
    extensions: view.filterExtensions ?? loadStoredExtensionFilters(), folders: null,
    minSize: params.min_size ? parseSizeStr(params.min_size) : null,
    maxSize: params.max_size ? parseSizeStr(params.max_size) : null,
    sort: view.sort, exact: view.exact, searchFolders: view.searchFolders,
  });
  const key = base + "|" + stableSearchStringify(body);
  if (getCachedSearchResponse(key)) return;
  const controller = new AbortController();
  const events = ["hashchange", "popstate", "pagehide", "offline", "input", "compositionstart"];
  const cleanup = () => events.forEach(type => window.removeEventListener(type, cancelStartupSearchPage, true));
  events.forEach(type => window.addEventListener(type, cancelStartupSearchPage, true));
  const response = fetchSearchPage(key, base, body, controller.signal, 10000);
  response.catch(() => {}); // A discarded probe cannot publish errors or cache data.
  startupSearchPage = { key, response, controller, cleanup };
}

/** @param {string} key @param {AbortSignal | undefined} signal */
function takeStartupSearchPage(key, signal) {
  const entry = startupSearchPage;
  if (!entry || entry.key !== key || !signal || signal.aborted) return null;
  startupSearchPage = null;
  entry.cleanup();
  const abort = () => entry.controller.abort();
  signal.addEventListener("abort", abort, { once: true });
  return entry.response.finally(() => signal.removeEventListener("abort", abort));
}

function canUseInitialSearchPayload() {
  return VoiceOfMLInitialPayload.eligible(readInitialSearchView());
}

function getInitialPayloadUrl() {
  return VoiceOfMLInitialPayload.url(readInitialSearchView(), INITIAL_BASE_URL);
}

/** @param {SearchInitialPayload | null} data @param {number} [intent] @param {number | null} [acquiredAt] @returns {boolean} */
function applyInitialSearchPayload(data, intent = searchIntentId, acquiredAt = Date.now()) {
  return getSearchBootstrap().apply(data, intent, acquiredAt);
}

/** @param {SearchInitialPayload} data */
function commitInitialSearchPage(data) {
  selectedIndices = {};
  lastSelectedIndex = -1;
  if (DOM.multiSelectToggle?.checked) updateSelectionUI();
  STATE.total = data.total || 0;
  STATE.page = 1;
  // Initial payload acceptance only checks the results array, not record fields.
  STATE.results = /** @type {(PagesSearchRecord | null | undefined)[]} */ (data.results.slice());
  STATE._initialActive = true;
  STATE._resultBackend = null;
  STATE._loadedPage = 1;
  STATE._pageCache = {};
  STATE._pendingPage = 0;
  resetPagingRecovery();
  STATE.hasMore = STATE.results.length < STATE.total;
  STATE.isLoading = false;
  STATE.resultsSkeletonActive = false;
  setSearchVisualLoading(false);
  return { results: STATE.results, total: STATE.total, page: 1,
    page_size: STATE.pageSize, generation: data.generation };
}

function renderInitialSearchPage() {
  DOM.resultsContainer.scrollTop = 0;
  resetVirtualScrollState();
  clearResultsSkeleton();
  if (STATE.results.length === 0) {
    DOM.resultsList.innerHTML = "";
    DOM.emptyState.style.display = "flex";
  } else {
    DOM.emptyState.style.display = "none";
    renderResults();
  }
  updateStatusBar();
  updateLoadInfo();
}

/** @param {string} searchMode @param {string | null} searchRepo @param {number} [intent] @returns {Promise<boolean>} */
async function tryInitialSearchPayload(searchMode, searchRepo, intent = ++searchIntentId) {
  return getSearchBootstrap().tryPayload(searchMode, searchRepo, intent);
}

async function searchWithInitialFallback() {
  const intent = ++searchIntentId;
  saveSearchViewSnapshot();
  // Retire the previous view before restoration can abort callbacks or await I/O.
  if (!cancelActiveSearch() || intent !== searchIntentId) return false;
  const owner = searchId;
  cancelPositionRestore();
  if (owner !== searchId || intent !== searchIntentId) return false;
  const key = getSearchViewKey(), entry = positionRestoration.entry;
  prepareReturnPosition(key);
  if (resultSnapshots.snapshots.has(key)) {
    setReturnPositionTarget();
    return restoreSearchViewSnapshot(key);
  }
  const position = getReturnPositionTarget(key);
  const viewport = position ? await readSearchViewport(key) : null;
  if (intent !== searchIntentId || entry !== positionRestoration.entry || key !== getSearchViewKey()) return false;
  if (validSearchViewport(viewport, position)) return tryRestoreSearchPosition(key, {position, viewport});
  return searchWithInitialFallbackFresh(intent);
}

function searchWithInitialFallbackFresh(intent = ++searchIntentId) {
  return getSearchBootstrap().fresh(intent);
}

/** @param {boolean} triggerSearchAfterLoad @param {boolean} background */
function ensureLocalDataLoaded(triggerSearchAfterLoad, background) {
  if (STATE.dataLoaded) return Promise.resolve(true);
  const owner = searchId, intent = searchIntentId, key = getSearchViewKey();
  const isCurrent = () => owner === searchId && intent === searchIntentId && key === getSearchViewKey();
  if (!background && STATE.filterExtensions.length === 0) {
    STATE.isLoading = true;
    setSearchVisualLoading(true);
    STATE.resultsSkeletonActive = true;
    DOM.emptyState.style.display = "none";
    STATE.page = 1;
    STATE.results = [];
    renderResultsSkeleton();
    updateStatusBar();
    updateLoadInfo();
    showToast("正在加载本地数据...");
  } else if (!background) {
    STATE.isLoading = true;
    STATE.resultsSkeletonActive = false;
    DOM.emptyState.style.display = "none";
    setSearchVisualLoading(false);
  }
  // Share only data acquisition. Every caller keeps its own intent/continuation,
  // so an obsolete first caller cannot strand a newer search joining the load.
  if (!localDataPromise) {
    localDataPromise = loadData().catch(function(err) {
      console.error("Local data load failed:", err);
      return false;
    }).then(function(ok) {
      STATE.dataLoaded = ok;
      localDataPromise = null;
      if (ok) {
        STATE.extensionList = extensionList;
        updateRandomTxtVisibility();
      }
      return ok;
    });
  }
  return localDataPromise.then(function(ok) {
    if (!isCurrent()) return ok;
    if (ok) {
      renderExtensionFilter(routeRenderId);
      renderRepoFilter(routeRenderId);
      if (!isCurrent()) return ok;
      if (STATE._initialActive) {
        STATE._initialActive = false;
      } else if (triggerSearchAfterLoad) {
        STATE.page = 1;
        STATE.results = [];
        doSearch();
      }
    } else if (!background) {
      STATE.isLoading = false;
      STATE.resultsSkeletonActive = false;
      setSearchVisualLoading(false);
    }
    return ok;
  });
}

/** @param {string} query @param {{restore?: boolean, record?: boolean, refreshHistory?: boolean, clearResults?: boolean, blur?: boolean, updateInput?: boolean}} [options] */
function submitSearchQuery(query, { restore = false, record = false, refreshHistory = false, clearResults = false, blur = false, updateInput = restore } = {}) {
  if (Array.from(query).length > 256) {
    showToast("搜索内容不能超过 256 个字符");
    return;
  }
  // Enter on the already pending query must not abort and replace its first
  // page with a second connection. New queries and filter edits still submit.
  if (!restore && STATE.query === query && STATE.isLoading && STATE._pendingPage === 1
      && sizeFilterTimer === null && filterSearchTimer === null) {
    searchInputController?.cancelPending();
    if (blur) DOM.searchInput.blur();
    return;
  }
  applySubmittedQuery(query, { updateInput, clearResults, record, refreshHistory });
  // Publish the current route before the request settles. Reader return URLs
  // and browser session recovery must not capture the previous query.
  syncStateToURL();
  const result = doSearch(false, false, restore, true, !restore);
  if (blur) DOM.searchInput.blur();
  return result;
}

/** @param {string} query @param {{updateInput: boolean, clearResults: boolean, record: boolean, refreshHistory: boolean}} options */
function applySubmittedQuery(query, { updateInput, clearResults, record, refreshHistory }) {
  // Another search can preempt the size debounce: include its visible input.
  searchInputController?.flushSize();
  searchInputController?.cancelPending();
  saveSearchViewSnapshot();
  if (updateInput) setSearchInputValue(query);
  STATE.query = query;
  STATE.page = 1;
  if (clearResults) { STATE.results = []; keyboardResultIndex = -1; }
  if (record) addHistoryItem(query);
  if (refreshHistory) getSearchHistoryController().refreshDropdown(query);
}

function prepareReaderSearch() {
  if (readerHost.overlay || !ownsAppliedSearchRoute()) return;
  const query = searchInputController?.pendingQuery();
  if (query != null) {
    searchInputController?.cancelTimer();
    submitSearchQuery(query, { record: true, refreshHistory: true });
  }
  if (sizeFilterTimer !== null || filterSearchTimer !== null) {
    doFilterSearch();
    syncStateToURL();
  }
}

function initialSearchDraftIsCurrent() {
  return searchInputController?.draftIsCurrent() ?? false;
}

/** @param {boolean} current */
function finishInitialSearchInput(current) {
  searchInputController?.finishStartup(current);
}

function setupSearchInput() {
  searchInputController = VoiceOfMLSearchInput.create({
    input: DOM.searchInput, navigation: window, ownership: VoiceOfMLSearchInputOwnership,
    clock: { setTimeout: (callback, delay) => window.setTimeout(callback, delay), clearTimeout: timer => window.clearTimeout(timer) },
    getHref: () => location.href,
    getEntryKey: () => /** @type {Window & {navigation?: {currentEntry?: {key?: string} | null}}} */ (window).navigation?.currentEntry?.key,
    getViewKey: () => routeInitialized ? getSearchViewKey() : null,
    syncInput: syncSearchInputState,
    canSubmit: () => !readerHost.overlay && ownsAppliedSearchRoute(),
    submit: query => { submitSearchQuery(query, { record: true, refreshHistory: true }); },
    filterSearch: clearResults => doFilterSearch(clearResults),
    size: {
      min: DOM.filterMinSize, max: DOM.filterMaxSize, minUnit: DOM.filterMinUnit, maxUnit: DOM.filterMaxUnit,
      read: () => [STATE.filterMinSize, STATE.filterMaxSize], format: bytesToDisplay,
      commit: (min, max) => { STATE.filterMinSize = min; STATE.filterMaxSize = max; }
    },
    onState: state => {
      searchTimer = state.timer;
      filterSearchTimer = state.filterTimer;
      sizeFilterTimer = state.sizeTimer;
      searchComposing = state.composing;
      initialSearchDraft = state.dirty;
    }
  });
  searchInputController.mount();
}

/** @param {number} page @returns {PagesSearchParams} */
function buildLocalSearchParams(page) {
  const folderSelfs = rawFolderFilterPaths(STATE.filterFolderSelfs);
  const folderSubtrees = rawFolderSubtreePaths(STATE.filterFolderSubtrees);
  const mixed = Boolean(folderSelfs.length + folderSubtrees.length);
  return {
    q: STATE.query,
    repos: STATE.filterRepos.length > 0 ? STATE.filterRepos : null,
    extensions: STATE.filterExtensions.length > 0 ? STATE.filterExtensions : null,
    folders: mixed ? mergeFolderFilters(folderSelfs, folderSubtrees) : null,
    folderMatchMode: mixed ? "mixed" : null,
    folderSelfs,
    folderSubtrees,
    minSize: STATE.filterMinSize,
    maxSize: STATE.filterMaxSize,
    sort: STATE.sort,
    searchFolders: STATE.searchFolders,
    exact: STATE.exact,
    page,
    pageSize: STATE.pageSize,
  };
}

// Keep declarations visible to later classic host scripts under isolated type checking.
void { localDataPromise, SEARCH_CACHE_TTL, SEARCH_CACHE_MAX, searchResponseStore, INITIAL_BASE_URL, initialPayloadCache, cloneSearchData, getCachedSearchResponse, cancelPendingSearchCacheWrites, setCachedSearchResponse, buildCurrentSearchBody, getCurrentSearchCacheKey, getSearchApiBase, normalizedFolderPaths, applySearchBodyCollectionFilters, buildSearchApiBody, readInitialSearchView, searchBootstrap, getSearchBootstrap, startupSearchPage, cancelStartupSearchPage, canWarmStartupSearch, startStartupSearchWork, warmStartupSearchWorker, startStartupSearchPage, takeStartupSearchPage, canUseInitialSearchPayload, getInitialPayloadUrl, applyInitialSearchPayload, commitInitialSearchPage, renderInitialSearchPage, tryInitialSearchPayload, searchWithInitialFallback, searchWithInitialFallbackFresh, ensureLocalDataLoaded, submitSearchQuery, applySubmittedQuery, prepareReaderSearch, initialSearchDraftIsCurrent, finishInitialSearchInput, setupSearchInput, buildLocalSearchParams };
