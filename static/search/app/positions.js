// Positions, result windows and restoration composition.
const positionStorage = VoiceOfMLPositionStorage.create();
const positionPersistence = VoiceOfMLSearchPositions.create({
  storage: positionStorage, cloneResult: record => cloneSearchResult(record),
  metadata: record => searchPageMetadata.get(/** @type {object} */ (record))
});
const resultWindows = VoiceOfMLResultWindowLoader.create({
  currentKey: getSearchViewKey, results: () => STATE.results,
  isRestoring: () => !!positionRestoration.current,
  isPreview: () => !!positionRestoration.current?.preview,
  restoreClaimsPage: page => positionRestoration.claimsPage(page),
  isDragging: () => VSCROLL.isDraggingThumb,
  readRecent: (...args) => readRecentSearchPage(...args), fetchPage: fetchPositionPageWithRecovery,
  validate: validatePositionWindowPage, isRecoverable: isRecoverableSearchError,
  accepted: presentResultWindowPage, failed: presentResultWindowFailure, scheduleRender: () => scheduleVirtualRender(),
});
const searchPositionControls = VoiceOfMLSearchPositionControls.create({
  elements: DOM, getSearchViewKey: () => getSearchViewKey(), getResultScrollTop: () => getResultScrollTop(),
  getSavedPosition: key => positionPersistence.getPosition(key),
  hasResults: () => STATE.results.length > 0, isRestoring: () => !!positionRestoration.current,
  returnToSavedPosition, backToSearchTop, retryPosition: () => tryRestoreSearchPosition(getSearchViewKey()),
  jumpToSearchResult: value => jumpToSearchResult(value), updateCurrentResultPosition: () => updateCurrentResultPosition()
});
const { setReturnPositionTarget, prepareReturnPosition, updateSearchPositionControls,
  setup: setupSearchPositionControls } = searchPositionControls;

/** @param {string} [key] */
function getReturnPositionTarget(key) {
  return searchPositionControls.getReturnPositionTarget(key);
}

/** @param {{fromStart: boolean, restorePosition: boolean}} options */
function prepareSearchPositionNavigation({ fromStart, restorePosition }) {
  // First-page fallback and retries do not own newer query or size drafts.
  if (fromStart) searchInputController?.cancelPending();
  // The URL is the handoff contract for Reader navigation and session restore.
  // Publish the current controls before any async result work starts.
  syncStateToURL();
  // A deliberate trip to the top captures the currently displayed position.
  // During restoration (or when already at the top), retain the existing target.
  if (fromStart && !positionRestoration.current && getResultScrollTop() > 0) setReturnPositionTarget();
  saveSearchViewSnapshot();
  const key = getSearchViewKey();
  if (fromStart) saveSearchPosition();
  const owner = searchId;
  cancelPositionRestore();
  if (owner !== searchId) return true;
  prepareReturnPosition(key, !fromStart);
  if (!restorePosition) return false;
  setReturnPositionTarget();
  return restoreSearchViewSnapshot(key);
}

/** @param {SearchResultSnapshot | undefined} snapshot @param {SearchPosition} position */
function snapshotMatchesReturnTarget(snapshot, position) {
  if (!snapshot || snapshot.version !== VoiceOfMLSnapshotPolicy.VERSION || snapshot.loadedPage < 1
      || snapshot.window?.invalid || snapshot.key !== position.key) return false;
  const scroll = snapshot.scroll;
  return !!scroll && scroll.index === position.index && scroll.anchorId === position.anchorId
    && Math.abs(scroll.offset - position.offset) <= 1;
}

function returnToSavedPosition() {
  const position = getReturnPositionTarget();
  if (!position) return false;
  // A queued filter must not restart the search while Return is waiting for I/O.
  searchInputController?.cancelPending(true);
  // The view retained when leaving the position is the exact prior content and
  // geometry; reuse it instead of rebuilding a sparse server window.
  if (snapshotMatchesReturnTarget(resultSnapshots.snapshots.get(position.key), position)) {
    setReturnPositionTarget();
    return restoreSearchViewSnapshot(position.key, true, { preserveQueryDraft: true });
  }
  return tryRestoreSearchPosition(position.key, { position });
}

function backToSearchTop() {
  return doSearch(false, true);
}

/** @param {string} value */
function jumpToSearchResult(value) {
  if (/^\d+$/.test(value)) {
    const requested = Number(value);
    if (Number.isSafeInteger(requested) && requested >= 1) jumpToResult(requested);
  }
  updateCurrentResultPosition();
}

/** @param {number} requested */
function jumpToResult(requested) {
  if (!STATE.total) return;
  const index = Math.min(STATE.total - 1, Math.floor(requested) - 1);
  const key = getSearchViewKey();
  setReturnPositionTarget();
  const restore = positionRestoration.current;
  if (!restore && !resultWindows.current?.invalid && STATE.results[index]) setResultScrollTop(getVirtualOffset(index));
  else tryRestoreSearchPosition(key, { viewport: null,
    backend: restore?.key === key ? restore.backend : ownsDisplayedSearchResults() ? STATE._resultBackend : undefined, position: {
    version: 1, key, index, offset: 0, anchorId: "",
    loadedPage: Math.floor(index / STATE.pageSize) + 1, savedAt: Date.now()
  }});
}

/** @param {string} key @param {number} page @param {SearchRecentPageExpected} expected @param {number} [timeoutMs] @param {AbortSignal | null} [signal] */
async function readRecentSearchPage(key, page, expected, timeoutMs = 150, signal = null) {
  return positionPersistence.readRecentPage(key, page, expected, timeoutMs, signal);
}

/** @param {SearchPosition} position @param {SearchPositionView} view */
function saveSearchViewport(position, view) {
  positionPersistence.saveViewport(position, view, {
    visibleEnd: findVirtualIndex(getResultScrollTop() + DOM.resultsContainer.clientHeight),
    pageSize: STATE.pageSize, measurementKey: getHeightMeasurementKey(), estimatedHeight: VSCROLL.estimatedHeight,
    heightAt: index => VSCROLL.heights[index] || VSCROLL.estimatedHeight
  });
}

/** @param {string} key */
async function readSearchViewport(key) {
  return positionPersistence.readViewport(key);
}

/** @param {unknown} viewport @param {SearchPosition | null | undefined} position @returns {viewport is SearchPositionViewport} */
function validSearchViewport(viewport, position) {
  return VoiceOfMLPositionPolicy.validViewport(viewport, position, getResultStableId);
}

async function initSearchPositions() {
  await positionPersistence.init();
}

function rememberDisplayedSearchView() {
  if (STATE._loadedPage < 1) return;
  resultSnapshots.publish({key: getSearchViewKey(), results: STATE.results,
    resultBackend: STATE._resultBackend,
    total: STATE.total, loadedPage: STATE._loadedPage, pageCache: STATE._pageCache,
    window: resultWindows.current}, STATE.pageSize);
}

/** @param {SearchDisplayedView} view */
function canCaptureSearchPosition(view) {
  return !positionRestoration.current && !readerHost.overlay && !!view.results.length && !!VSCROLL.heights.length;
}

function saveSearchPosition() {
  positionPersistence.cancelSave();
  const view = resultSnapshots.displayed;
  const target = view && getReturnPositionTarget(view.key);
  if (target) return target;
  if (!view || !canCaptureSearchPosition(view)) return null;
  if (STATE.results !== view.results || (STATE.isLoading && view.key !== getSearchViewKey())) return positionPersistence.getPosition(view.key) || null;
  const index = Math.min(findVirtualIndex(getResultScrollTop()), view.results.length - 1);
  if (!view.results[index]) return positionPersistence.getPosition(view.key) || null;
  const position = { version: 1, key: view.key, index,
    offset: Math.max(0, getResultScrollTop() - getVirtualOffset(index)),
    anchorId: getResultStableId(view.results[index]), loadedPage: view.loadedPage,
    savedAt: Date.now() };
  return positionPersistence.save(position, () => saveSearchViewport(position, view));
}

function setupSearchPositionSaving() {
  DOM.resultsContainer.addEventListener("scroll", () => {
    if (positionRestoration.current || STATE.isLoading || resultSnapshots.displayed?.key !== getSearchViewKey()) return;
    positionPersistence.scheduleSave(saveSearchPosition);
  }, { passive: true });
  // Query and route handlers save explicitly; capture only filters before mutation.
  for (const type of ["change", "click"]) document.addEventListener(type, event => {
    if (!(event.target instanceof Element)) return;
    const selector = type === "change"
      ? "#sort-select, #search-folders-toggle, #exact-search-toggle, #local-mode-toggle, #filter-folder-tree input, #filter-ext-list input, #filter-min-size, #filter-max-size, #filter-min-unit, #filter-max-unit"
      : "#clear-filters-btn, #folder-filter-cancel, #ext-filter-cancel, #ext-select-all, #ext-deselect-all";
    if (event.target.closest(selector)) saveSearchViewSnapshot();
  }, true);
  document.addEventListener("visibilitychange", () => { if (document.hidden) saveSearchPosition(); });
  window.addEventListener("pagehide", saveSearchPosition);
}

/** @param {string} message @param {boolean} [retry] */
function showPositionRestoreStatus(message, retry = false) {
  DOM.retryPositionBtn.hidden = !retry;
  DOM.positionRestoreStatus.title = retry ? message : "";
  updateSearchPositionControls();
  updateLoadInfo();
}

const positionRestoration = VoiceOfMLPositionRestoration.create({
  currentKey: () => getSearchViewKey(),
  getPosition: key => positionPersistence.getPosition(key),
  noteSearchIntent: () => { searchIntentId++; },
  retireSearch: () => {
    if (!cancelActiveSearch()) return null;
    const owner = searchId;
    return () => owner === searchId;
  },
  detachWindow: () => {
    const controller = resultWindows.detach();
    updateResultWindowStatus();
    return controller;
  },
  status: (phase, message) => {
    if (phase === "started") {
      setReturnPositionTarget();
      STATE.isLoading = true;
      resetPagingRecovery();
    } else if (phase === "cancelled" || phase === "failed") STATE.isLoading = false;
    showPositionRestoreStatus(message, phase === "failed");
  },
  validatePage: (data, page, size, expected) => validatePositionWindowPage(data, page, size, expected),
  readViewport: key => readSearchViewport(key),
  lookupPage: (query, signal, anchorId, backend) => lookupPositionPage(query, signal, anchorId, backend),
  preferredBackend: query => preferredPositionBackend(query),
  fetchPage: (query, page, signal) => fetchPositionPageWithRecovery(query, page, signal, undefined),
  isDragging: () => VSCROLL.isDraggingThumb,
  capturePreviewAnchor: () => {
    if (readerHost.overlay) return null;
    const anchor = captureReaderReturnScroll();
    if (!anchor) return null;
    return { index: anchor.index, offset: anchor.offset, anchorId: getResultStableId(STATE.results[anchor.index]) };
  },
  stableId: record => getResultStableId(record),
  estimatedHeight: () => VSCROLL.estimatedHeight,
  applyPreview: snapshot => applyValidatedSearchViewport(snapshot),
  snapshots: resultSnapshots,
  // Completing a position restore does not own query input typed while it was loading.
  restoreSnapshot: (key, preview) => restoreSearchViewSnapshot(key, true,
    preview ? { preserveRestore: true } : { preserveQueryDraft: true }),
  notify: message => showToast(message)
});
const { cancel: cancelPositionRestore, start: tryRestoreSearchPosition } = positionRestoration;

/** @param {SearchResultSnapshot["results"]} results */
function reconcileValidatedSearchRows(results) {
  const previous = STATE.results;
  // Preview selections belong to records, not to slots replaced by validation.
  /** @param {number} index */
  const sameIdentity = index => previous[index] && results[index] &&
    getResultStableId(previous[index]) === getResultStableId(results[index]);
  for (const key of Object.keys(selectedIndices)) {
    const index = Number(key);
    if (!sameIdentity(index)) delete selectedIndices[index];
  }
  if (!sameIdentity(lastSelectedIndex)) lastSelectedIndex = -1;
  for (const key of Object.keys(results)) {
    const index = Number(key);
    if (previous[index] && JSON.stringify(previous[index]) === JSON.stringify(results[index])) results[index] = previous[index];
    else { VSCROLL.templateCache.delete(index); VSCROLL.measuredRowKeys[index] = null; }
  }
}

/** @param {SearchResultSnapshot} snapshot */
function applyValidatedSearchViewport(snapshot) {
  if (!snapshot.window) return;
  searchInputController?.cancelPending(true);
  const anchor = snapshot.scroll;
  reconcileValidatedSearchRows(snapshot.results);
  // The displayed window adopts the snapshot's sparse array by identity.
  STATE.results = /** @type {(PagesSearchRecord | null | undefined)[]} */ (snapshot.results);
  if (!openResultWindow(snapshot)) return;
  STATE.total = snapshot.total;
  STATE._resultBackend = snapshot.resultBackend || null;
  STATE.page = STATE._loadedPage = snapshot.loadedPage;
  STATE.hasMore = snapshot.hasMore; STATE.isLoading = false;
  // The height index covers the whole window, including unmaterialized slots.
  if (VSCROLL.heights.length > snapshot.total) { VSCROLL.heights.length = snapshot.total; VSCROLL.heightsDirty = true; }
  ensureVirtualHeights(snapshot.total);
  VSCROLL.measuredWindowKey = "";
  refreshVirtualAfterAppend(false);
  setResultScrollTop(getVirtualOffset(anchor.index) + anchor.offset);
  VSCROLL.renderStart = -1; VSCROLL.renderEnd = -1;
  rememberDisplayedSearchView(); renderVisible(); updateSelectionUI(); updateStatusBar(); updateLoadInfo(); updatePagingStatus();
  positionPersistence.scheduleSave(saveSearchPosition);
}

/** @param {VoiceOfMLSearchWindowPageData | null | undefined} data @param {number} page @param {number} pageSize @param {VoiceOfMLSearchWindowExpected | null} [expected] */
function validatePositionWindowPage(data, page, pageSize, expected) {
  VoiceOfMLSearchWindowPage.validate(data, page, pageSize, expected);
}

/** @param {SearchResultSnapshot} snapshot */
function openResultWindow(snapshot) {
  if (!snapshot.window) return true;
  return resultWindows.open(snapshot.window, snapshot.key, snapshot.total, {...JSON.parse(snapshot.key), resultBackend: snapshot.resultBackend});
}

function restartResultWindow() {
  const key = getSearchViewKey(), backend = resultWindows.current?.query.resultBackend;
  const scroll = captureReaderReturnScroll();
  const position = scroll && { version: 1, key, index: scroll.index, offset: Math.max(0, scroll.offset),
    anchorId: getResultStableId(STATE.results[scroll.index]), loadedPage: Math.max(1, STATE._loadedPage), savedAt: Date.now() };
  resultSnapshots.remove(key);
  tryRestoreSearchPosition(key, {position, backend, viewport: null});
}

function updateResultWindowStatus() {
  VoiceOfMLResultWindowStatus.update({
    window: resultWindows.current, getHost: () => DOM.resultsContainer.parentElement,
    retry: () => {
      if (resultWindows.current?.invalid) return restartResultWindow();
      void resultWindows.retry(updateResultWindowStatus);
    },
  });
}

/** @param {unknown} error */
function isRecoverableSearchError(error) {
  // The policy checks for null before property access and accepts thrown values.
  return VoiceOfMLSearchRecovery.isRecoverable(/** @type {{name?: string, status?: number, code?: string, message?: string} | null | undefined} */ (error));
}

/** @param {AbortSignal} signal @param {number} delay @param {boolean | number | undefined} local */
function waitForSearchRecovery(signal, delay, local) {
  return VoiceOfMLResultWindowLoader.waitForRecovery(signal, delay, local);
}

/** @param {PagesWindowQuery} query @param {number} page @param {AbortSignal} signal @param {string | undefined} anchorId @param {() => boolean} [demanded] */
async function fetchPositionPageWithRecovery(query, page, signal, anchorId, demanded = () => true) {
  return VoiceOfMLResultWindowLoader.fetchWithRecovery({
    fetchPage: (query, page, signal, anchorId) => fetchPositionPage(query, page, signal, anchorId),
    isRecoverable: error => isRecoverableSearchError(error),
    isLocal: () => query.resultBackend === "local",
    wait: (signal, delay, local) => waitForSearchRecovery(signal, delay, local),
  }, query, page, signal, anchorId, demanded);
}

/** @param {VoiceOfMLSearchViewProjection} query */
function preferredPositionBackend(query) {
  return query.useLocalMode || !apiAvailable ? "local" : "api";
}

/** @param {VoiceOfMLSearchViewProjection} query @param {AbortSignal} signal @param {string} anchorId @param {SearchResultBackend} [backend] */
async function lookupPositionPage(query, signal, anchorId, backend) {
  const selected = backend ?? preferredPositionBackend(query);
  try {
    const data = await fetchPositionPageWithRecovery({...query, resultBackend: selected}, 1, signal, anchorId);
    return {data, backend: selected};
  } catch (error) {
    // Only an unpinned lookup may fall back. Once any page is accepted,
    // retries and sparse window requests must use that backend.
    if (backend || selected !== "local" || signal.aborted || /** @type {Error} */ (error).name === "AbortError"
        || !apiAvailable || !navigator.onLine) throw error;
    const data = await fetchPositionPageWithRecovery({...query, resultBackend: "api"}, 1, signal, anchorId);
    return {data, backend: /** @type {const} */ ("api")};
  }
}

function resumeResultRecovery() {
  if (document.hidden || readerHost.overlay) return;
  if (positionRestoration.resume((key, pinned) => {
    const backend = pinned ?? preferredPositionBackend(JSON.parse(key));
    return navigator.onLine || backend === "local";
  })) return;
  if (!resultWindows.current || resultWindows.current.invalid || (!navigator.onLine && resultWindows.current.query.resultBackend !== "local")) return;
  const start = Math.floor(findVirtualIndex(getResultScrollTop()) / STATE.pageSize);
  const end = Math.floor(findVirtualIndex(getResultScrollTop() + DOM.resultsContainer.clientHeight) / STATE.pageSize) + 2;
  if (resultWindows.clearRecoverable(start, end)) refreshResultWindowPlaceholders();
}

function refreshResultWindowPlaceholders() {
  updateResultWindowStatus();
  DOM.resultsList.querySelectorAll(".result-window-placeholder").forEach(row => row.remove());
  VSCROLL.renderStart = -1; VSCROLL.renderEnd = -1;
  scheduleVirtualRender();
}

/** @param {string} key @param {boolean} changed */
function presentResultWindowFailure(key, changed) {
  if (changed) {
    searchResponseStore.cache.clear();
    resultSnapshots.remove(key);
    STATE._pageCache = {};
  }
  refreshResultWindowPlaceholders();
}

/** @param {VoiceOfMLWindowPageAccepted} event */
function presentResultWindowPage({page, indices, pageSize, preview, previewWindow}) {
  resultSnapshots.budget.invalidate(STATE.results);
  for (const index of indices) {
    VSCROLL.templateCache.delete(index);
    if (!preview) VSCROLL.measuredRowKeys[index] = null;
  }
  VSCROLL.measuredWindowKey = ""; VSCROLL.renderStart = -1; VSCROLL.renderEnd = -1;
  if (preview) {
    positionRestoration.rememberPreviewPage(page, preview);
    renderVisible(); updateLoadInfo();
    return;
  }
  if (previewWindow) {
    // Pages fetched on demand for a provisional preview stay provisional until
    // the authoritative restore finishes and replaces the window.
    positionRestoration.rememberPreviewPage(page, previewWindow);
    renderVisible(); updateLoadInfo();
    return;
  }
  updateResultWindowStatus();
  STATE.page = STATE._loadedPage = Math.max(1, Math.ceil(STATE.results.length / pageSize));
  STATE.hasMore = STATE.results.length < STATE.total;
  ensureVirtualHeights(STATE.results.length);
  resultSnapshots.clearDisplayed(); rememberDisplayedSearchView();
  renderVisible(); updateLoadInfo(); updatePagingStatus();
  positionPersistence.scheduleSave(saveSearchPosition);
}

/** @param {number} start @param {number} end */
function ensureResultWindowPages(start, end) {
  if (resultSnapshots.cloneTask) {
    materializeSnapshotRange(resultSnapshots.cloneTask, start, end);
    return;
  }
  if (!resultWindows.current || readerHost.overlay || VSCROLL.isDraggingThumb) return;
  const scrollTop = getResultScrollTop();
  resultWindows.demandRange(start, end, findVirtualIndex(scrollTop),
    findVirtualIndex(scrollTop + DOM.resultsContainer.clientHeight), VSCROLL.scrollDirection || 1);
  if (!positionRestoration.current) prefetchNextPage();
}

/** @param {number} index */
function createResultWindowPlaceholder(index) {
  const page = Math.floor(index / STATE.pageSize) + 1;
  return VoiceOfMLResultWindowStatus.createPlaceholder({
    index, page, contentVersion: VSCROLL.contentVersion,
    height: VSCROLL.heights[index] || VSCROLL.estimatedHeight,
    invalid: resultWindows.current?.invalid, failed: resultWindows.current?.failures.has(page),
  });
}

/** @param {PagesWindowQuery} query @param {number} page @param {string | undefined} anchorId */
function buildPositionPageParams(query, page, anchorId) {
  const folderSelfs = rawFolderFilterPaths(query.folders.self);
  const folderSubtrees = rawFolderSubtreePaths(query.folders.subtree);
  const mixed = Boolean(folderSelfs.length + folderSubtrees.length);
  return { q: query.query, repos: query.mode === "repo" ? [query.repo] : query.repos,
    extensions: query.extensions,
    folders: mergeFolderFilters(folderSelfs, folderSubtrees),
    folderMatchMode: mixed ? "mixed" : "prefix",
    folderSelfs, folderSubtrees,
    minSize: query.minSize, maxSize: query.maxSize, sort: query.sort,
    searchFolders: query.searchFolders, exact: query.exact, page, pageSize: query.pageSize,
    ...(anchorId === undefined ? {} : { anchorId }) };
}

/** @param {PagesWindowQuery} query @param {number} page @param {AbortSignal} signal @param {string | undefined} anchorId */
async function fetchPositionPage(query, page, signal, anchorId) {
  const params = buildPositionPageParams(query, page, anchorId);
  if (query.resultBackend === "local") {
    const ok = STATE.dataLoaded || await ensureLocalDataLoaded(false, true);
    if (signal.aborted) throw new DOMException("Cancelled", "AbortError");
    if (!ok) throw new Error("LOCAL_UNAVAILABLE");
    return doSearchLocal({...params, signal});
  }
  if (query.resultBackend !== "api") throw new Error("SEARCH_BACKEND_MISSING");
  const repo = query.mode === "repo" ? query.repo.split("/").pop() : null;
  const body = buildSearchApiBody(params, query.mode === "repo", true);
  const url = API_BASE + "/api/search" + (repo ? "/" + encodeURIComponent(repo) : "");
  try {
    const data = await fetchSearchPage(url + "|" + stableSearchStringify(body), url, body, signal, WORKER_REQUEST_TIMEOUT);
    noteApiSuccess();
    return data;
  } catch (error) {
    if (!signal.aborted) noteSearchApiFailure(error);
    throw error;
  }
}

// Keep declarations visible to later classic host scripts under isolated type checking.
void { positionStorage, positionPersistence, resultWindows, searchPositionControls, setReturnPositionTarget, prepareReturnPosition, updateSearchPositionControls, setupSearchPositionControls, getReturnPositionTarget, prepareSearchPositionNavigation, returnToSavedPosition, backToSearchTop, jumpToSearchResult, jumpToResult, readRecentSearchPage, saveSearchViewport, readSearchViewport, validSearchViewport, initSearchPositions, rememberDisplayedSearchView, canCaptureSearchPosition, saveSearchPosition, setupSearchPositionSaving, showPositionRestoreStatus, positionRestoration, cancelPositionRestore, tryRestoreSearchPosition, reconcileValidatedSearchRows, applyValidatedSearchViewport, validatePositionWindowPage, openResultWindow, restartResultWindow, updateResultWindowStatus, isRecoverableSearchError, waitForSearchRecovery, fetchPositionPageWithRecovery, preferredPositionBackend, lookupPositionPage, resumeResultRecovery, refreshResultWindowPlaceholders, presentResultWindowFailure, presentResultWindowPage, ensureResultWindowPages, createResultWindowPlaceholder, buildPositionPageParams, fetchPositionPage };
