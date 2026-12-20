// Search admission, cancellation and execution orchestration.
// Readable host compatibility bridge; only the input controller writes these.
/** @type {number | null} */
let searchTimer = null;
let searchComposing = false;
let initialSearchDraft = false;
/** @type {VoiceOfMLInputController | undefined} */
let searchInputController;
let searchId = 0;
// Distinguish repeated searches/restorations of the same view, independently of paging.
let searchIntentId = 0;
/** @type {AbortController | null} */
let searchAbortController = null;
/** @type {PagesPrefetchGroup | null} */
let searchPrefetchAbortController = null;
let searchRequestId = 0;
/** @type {number | null} */
let filterSearchTimer = null;
/** @type {number | null} */
let sizeFilterTimer = null;
let routeRenderId = 0;
let browserRenderId = 0;

function clearUnavailableSearchResults() {
  STATE.results = [];
  STATE.total = 0;
  STATE._loadedPage = 0;
  STATE._pageCache = {};
  STATE.hasMore = false;
  STATE.resultsSkeletonActive = false;
  selectedIndices = {};
  lastSelectedIndex = -1;
  keyboardResultIndex = -1;
  resetVirtualScrollState();
  DOM.resultsList.innerHTML = "";
  DOM.emptyState.style.display = "none";
}

/** @param {boolean} waiting */
function renderSearchBackendUnavailable(waiting) {
  const status = document.createElement("div");
  status.setAttribute("role", "status");
  status.textContent = waiting ? "正在加载搜索数据…" : "搜索数据加载失败，请重试";
  status.className = "search-backend-status";
  DOM.resultsList.append(status);
  if (!waiting) {
    const retry = document.createElement("button");
    retry.type = "button";
    retry.textContent = "重试";
    retry.className = "search-backend-status";
    retry.addEventListener("click", () => doSearch());
    DOM.resultsList.append(retry);
  }
  updateStatusBar();
  updateLoadInfo();
}

function ownsAppliedSearchRoute() {
  // Reader owns the visible URL, but only its actual search entry may own this request.
  const current = window.location;
  if (current.pathname === appliedSearchPath && current.hash === appliedRouteHash) return true;
  const underlying = readerHost.overlay && readerHost.navigation.searchLocation();
  return !!underlying && underlying.pathname === appliedSearchPath && underlying.hash === appliedRouteHash;
}

function ownsDisplayedSearchResults() {
  return ownsAppliedSearchRoute() &&
    resultSnapshots.owns(getSearchViewKey(), STATE.results);
}

/** @param {boolean} [append] */
function classifySearchPage(append) {
  if (!append) return "replace";
  if (STATE._loadedPage && !ownsDisplayedSearchResults()) return null;
  if (resultWindows.current) {
    resultWindows.load(STATE._loadedPage + 1);
    return null;
  }
  return STATE._loadedPage ? "append" : "recover";
}

/** @param {boolean} fromStart @param {boolean} restorePosition */
function prepareReplacementSearch(fromStart, restorePosition) {
  searchIntentId++;
  if (!cancelActiveSearch()) return false;
  const owner = searchId;
  if (prepareSearchPositionNavigation({ fromStart, restorePosition })) return false;
  return owner === searchId;
}

function useCachedSearchAppend() {
  if (!STATE._pageCache[STATE.page]) return false;
  if (!deferSearchAppend()) consumeCachedAppendPage();
  return true;
}

function clearSearchSelection() {
  selectedIndices = {};
  lastSelectedIndex = -1;
  if (DOM.multiSelectToggle?.checked) updateSelectionUI();
}

/** @param {boolean} recoveringFirstPage */
function resetReplacementSearchResults(recoveringFirstPage) {
  if (!recoveringFirstPage) resetPagingRecovery();
  if (!canUseInitialSearchPayload()) STATE._initialActive = false;
  if (STATE.results.length === 0) DOM.emptyState.style.display = "none";
  clearSearchSelection();
  STATE._pageCache = {};
  STATE._loadedPage = 0;
  STATE._pagingAppendScrollTop = null;
  STATE._resultBackend = null;
  STATE._pendingPage = 0;
  STATE._deferredAppendWhileDragging = false;
  if (scrollLoadTimer) {
    clearTimeout(scrollLoadTimer);
    scrollLoadTimer = null;
  }
  if (STATE.results.length === 0 && !STATE.resultsSkeletonActive) clearResultsSkeleton();
}

/** @param {boolean | undefined} append @param {boolean} fromStart @param {boolean} restorePosition */
function admitSearchPage(append, fromStart, restorePosition) {
  if (append) return !STATE.isLoading;
  if (!prepareReplacementSearch(fromStart, restorePosition)) return false;
  STATE.page = 1;
  return true;
}

/** @param {boolean} [append] @param {boolean} [fromStart] @param {boolean} [restorePosition] @param {boolean} [allowFallback] @param {boolean} [interactive] */
function doSearch(append, fromStart = false, restorePosition = false, allowFallback = true, interactive = false) {
  const kind = classifySearchPage(append);
  if (kind === null) return;
  const recoveringFirstPage = kind === "recover";
  if (recoveringFirstPage) append = false;
  if (!admitSearchPage(append, fromStart, restorePosition)) return;
  searchInputController?.cancelFilter();
  const id = ++searchId;
  const intent = searchIntentId;
  const params = buildLocalSearchParams(STATE.page);
  if (append && useCachedSearchAppend()) return;
  STATE.isLoading = true;
  updatePagingStatus();
  setSearchVisualLoading(false);
  if (!append) resetReplacementSearchResults(recoveringFirstPage);
  getSearchExecution().execute(params, append, id, intent, allowFallback, interactive);
}

// Only execution fields and bounded effects cross this boundary. The host
// retains synchronous cancellation, route/position preparation and rendering.
/** @type {ReturnType<typeof VoiceOfMLSearchExecution.create> | undefined} */
var searchExecution;
function getSearchExecution() {
  return searchExecution ||= VoiceOfMLSearchExecution.create({
    readView: () => ({ searchId, intent: searchIntentId, requestId: searchRequestId,
      page: STATE.page, _loadedPage: STATE._loadedPage, _pendingPage: STATE._pendingPage,
      _resultBackend: /** @type {'api' | 'local' | null} */ (STATE._resultBackend), _initialActive: STATE._initialActive,
      _deferredAppendWhileDragging: STATE._deferredAppendWhileDragging,
      dataLoaded: STATE.dataLoaded, useLocalMode: STATE.useLocalMode,
      resultCount: STATE.results.length, apiAvailable }),
    update: patch => { Object.assign(STATE, patch); },
    signal: create => {
      if (create && !searchAbortController) searchAbortController = new AbortController();
      if (!searchAbortController) throw new Error("SEARCH_ABORT_CONTROLLER_MISSING");
      return searchAbortController.signal;
    },
    setLocalMode: enabled => {
      STATE.useLocalMode = enabled;
      if (DOM.localModeToggle) DOM.localModeToggle.checked = enabled;
    },
    clearPrefetch: () => { cancelSearchPrefetch(); STATE._pageCache = {}; },
    pendingLocal: (page, append) => {
      const controller = searchPrefetchAbortController;
      return append && controller?.groupKey === "local|" + getSearchViewKey()
        && !controller.signal.aborted && /** @type {Promise<VoiceOfMLSearchWindowPageData> | undefined} */ (controller.active.get(page));
    },
    loadLocal: () => ensureLocalDataLoaded(false, true),
    searchLocal: params => doSearchLocal(params),
    staticSearch: params => searchStaticFolderResults(params),
    searchAPI: (params, append, requestId) => doSearchAPI(params, append, requestId),
    retry: (append, allowFallback) => doSearch(append, false, false, allowFallback),
    applyPage: (data, append) => applySearchPage(data, append),
    clearUnavailableResults: () => clearUnavailableSearchResults(),
    renderUnavailable: waiting => renderSearchBackendUnavailable(waiting),
    renderPage: append => renderSearchPage(append), visualLoading: value => setSearchVisualLoading(value),
    prefetch: () => prefetchNextPage(), warmConnection: () => warmConnection(), syncURL: () => syncStateToURL(),
    notify: message => showToast(message), updateStatus: () => updateStatusBar(),
    finishPaging: (ok, error) => finishPagingAttempt(ok, error), updatePaging: () => updatePagingStatus(),
    retryPending: () => typeof pagingController !== "undefined" && pagingController.readRecovery().failures < 2,
  });
}

// Keep declarations visible to later classic host scripts under isolated type checking.
void { searchTimer, searchComposing, initialSearchDraft, searchInputController, searchId, searchIntentId, searchAbortController, searchPrefetchAbortController, searchRequestId, filterSearchTimer, sizeFilterTimer, routeRenderId, browserRenderId, clearUnavailableSearchResults, renderSearchBackendUnavailable, ownsAppliedSearchRoute, ownsDisplayedSearchResults, classifySearchPage, prepareReplacementSearch, useCachedSearchAppend, clearSearchSelection, resetReplacementSearchResults, admitSearchPage, doSearch, searchExecution, getSearchExecution };
