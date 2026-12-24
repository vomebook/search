// Search view snapshots and clone/materialization state.
const resultSnapshots = VoiceOfMLResultSnapshots.create({
  cloneResult: record => cloneSearchResult(record),
  measurementKey: () => getHeightMeasurementKey(),
  materialized: (task, index, measurementKey) => materializedSnapshotRow(task, index, measurementKey),
  applyHeights: task => applySnapshotCloneHeights(task),
  isCurrent: task => STATE.results === task.results && getSearchViewKey() === task.key,
  completed: () => {
    resultSnapshots.clearDisplayed(); rememberDisplayedSearchView();
    scheduleVirtualRender(); prefetchNextPage(); scheduleBottomLoad();
  }
});

let measuredHeightRevision = 0;
/** @param {unknown} result */
function cloneSearchResult(result) {
  const copy = VoiceOfMLSnapshotPolicy.cloneResult(result);
  const metadata = getSearchPageMetadata(result);
  if (metadata && copy && (typeof copy === "object" || typeof copy === "function")) searchPageMetadata.set(copy, metadata);
  return copy;
}
/** @param {unknown[]} results @param {unknown[]} page */
function extendSearchSnapshotBudget(results, page) {
  resultSnapshots.budget.extend(results, page);
}

/** @param {string} [key] */
function saveSearchViewSnapshot(key) {
  return resultSnapshots.saveDisplayed(key, {
    protected: target => !!getReturnPositionTarget(target),
    ready: !!DOM.resultsContainer && !positionRestoration.current,
    position: () => saveSearchPosition(),
    geometry: () => ({revision: measuredHeightRevision, measurementKey: getHeightMeasurementKey(),
      estimatedHeight: VSCROLL.estimatedHeight, heightCache: VSCROLL.heightCache}),
  });
}
function activateSearchView(key = getSearchViewKey()) {
  if (VSCROLL.viewKey === key) return;
  VSCROLL.viewKey = key;
  const snapshot = resultSnapshots.snapshots.get(key);
  VSCROLL.heightCache = new Map(snapshot?.heightCache || []);
}
/** @param {SearchSnapshotCloneTask} task @param {number} start @param {number} end @param {boolean} [deferHeights] */
function materializeSnapshotRange(task, start, end, deferHeights = false) {
  resultSnapshots.materializeRange(task, start, end, deferHeights);
}

/** @param {SearchSnapshotCloneTask} task @param {number} index @param {string} measurementKey */
function materializedSnapshotRow(task, index, measurementKey) {
  if (STATE.results !== task.results) return;
  VSCROLL.templateCache.delete(index); VSCROLL.measuredRowKeys[index] = null;
  if (index >= VSCROLL.renderStart && index < VSCROLL.renderEnd) {
    VSCROLL.renderStart = -1; VSCROLL.renderEnd = -1; scheduleVirtualRender();
  }
  const cached = VSCROLL.heightCache.get(getResultStableId(task.results[index]));
  if (cached?.measurementKey === measurementKey && VSCROLL.heights[index] !== cached.height) applyCachedHeight(cached);

  /** @param {{height: number}} cached */
  function applyCachedHeight(cached) {
    if (!task.heightAnchor) {
      const top = getResultScrollTop(), anchorIndex = findVirtualIndex(top);
      task.heightAnchor = { index: anchorIndex, offset: top - getVirtualOffset(anchorIndex) };
    }
    const previous = VSCROLL.heights[index] || VSCROLL.heightBase || VSCROLL.estimatedHeight;
    VSCROLL.heights[index] = cached.height;
    if (!VSCROLL.heightsDirty && VSCROLL.heightTree.length === VSCROLL.heights.length + 1) {
      VoiceOfMLSearchHeightIndex.fenwickAdd(VSCROLL.heightTree, index + 1, cached.height - previous);
    } else VSCROLL.heightsDirty = true;
  }
}

/** @param {SearchSnapshotCloneTask} task */
function applySnapshotCloneHeights(task) {
  const anchor = task.heightAnchor;
  task.heightAnchor = null;
  if (!anchor || STATE.results !== task.results) return;
  // Apply all cached height changes in this batch with one scroll compensation.
  refreshVirtualAfterAppend(false);
  const height = VSCROLL.heights[anchor.index] || VSCROLL.heightBase;
  const target = getVirtualOffset(anchor.index) + Math.min(anchor.offset, height - 1);
  if (Math.abs(getResultScrollTop() - target) > 0.5) setResultScrollTop(Math.max(0, target));
  VSCROLL.lastScrollTop = getResultScrollTop();
}

/** @param {boolean} preserveRestore @param {boolean} preserveQueryDraft */
function prepareSnapshotReplacement(preserveRestore, preserveQueryDraft) {
  searchIntentId++;
  if (!cancelActiveSearch()) return false;
  const owner = searchId;
  if (!preserveRestore) cancelPositionRestore();
  if (owner !== searchId) return false;
  if (!preserveRestore) searchInputController?.cancelPending(preserveQueryDraft);
  return true;
}

/** @param {SearchResultSnapshot} snapshot @param {string} key @param {boolean} restoreScroll */
function restoreSnapshotGeometry(snapshot, key, restoreScroll) {
  VSCROLL.viewKey = key;
  VSCROLL.estimatedHeight = snapshot.estimatedHeight || VSCROLL.estimatedHeight;
  VSCROLL.heightCache = new Map(snapshot.heightCache || []);
  for (const [id, value] of snapshot.heightRecords || []) VSCROLL.heightCache.set(id, value);
  /** @type {ReaderReturnPosition | null} */
  let returnScroll = restoreScroll && snapshot.scroll
    ? /** @type {ReaderReturnPosition} */ (Object.assign({}, snapshot.scroll, { route: location.href, viewKey: key })) : null;
  try {
    const state = history.state;
    const nav = readerHost.navigation;
    if (state && nav.isOwnedReaderState(state)) {
      const saved = /** @type {{navTabId?: unknown; navEntryId?: unknown; returnScroll?: ReaderReturnPosition} | null} */ (nav.saved());
      if (saved && saved.navTabId === state.navTabId && saved.navEntryId === state.navEntryId && saved.returnScroll)
        returnScroll = saved.returnScroll;
      else if (returnScroll && typeof state.searchUrl === "string") returnScroll = { ...returnScroll, route: state.searchUrl };
    }
  } catch (_) {}
  readerReturnPosition.setScroll(returnScroll);
  resetVirtualScrollState();
}

/** @param {string} key @param {boolean} [restoreScroll] @param {{preserveRestore?: boolean, preserveQueryDraft?: boolean}} [options] */
function restoreSearchViewSnapshot(key, restoreScroll = true, { preserveRestore = false, preserveQueryDraft = false } = {}) {
  const {snapshot, invalid} = resultSnapshots.selectRestore(key);
  if (!snapshot) return restoreScroll && tryRestoreSearchPosition(key, invalid ? {backend: invalid.resultBackend} : undefined);
  if (!prepareSnapshotReplacement(preserveRestore, preserveQueryDraft)) return false;
  // Cloning preserves sparse slots and existing records without validating their fields.
  const restored = resultSnapshots.prepareRestore(snapshot, STATE.pageSize, restoreScroll, preserveRestore);
  STATE.results = /** @type {(PagesSearchRecord | null | undefined)[]} */ (restored.results);
  STATE.total = snapshot.total;
  STATE.page = STATE._loadedPage = snapshot.loadedPage;
  STATE._pageCache = /** @type {PagesSearchState['_pageCache']} */ (restored.pageCache);
  STATE._resultBackend = snapshot.resultBackend || null;
  STATE.hasMore = snapshot.hasMore;
  if (!openResultWindow(snapshot)) return false;
  STATE.isLoading = false;
  STATE._pendingPage = 0;
  STATE._deferredAppendWhileDragging = false;
  STATE._initialActive = false;
  setSearchVisualLoading(false);
  clearSearchSelection();
  resetPagingRecovery();
  restoreSnapshotGeometry(snapshot, key, restoreScroll);
  renderResults(false);
  updateStatusBar();
  updateLoadInfo();
  syncStateToURL();
  resultSnapshots.startClone();
  return true;
}

// Keep declarations visible to later classic host scripts under isolated type checking.
void { resultSnapshots, measuredHeightRevision, cloneSearchResult, extendSearchSnapshotBudget, saveSearchViewSnapshot, activateSearchView, materializeSnapshotRange, materializedSnapshotRow, applySnapshotCloneHeights, prepareSnapshotReplacement, restoreSnapshotGeometry, restoreSearchViewSnapshot };
