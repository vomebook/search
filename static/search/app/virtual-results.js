// Virtual result rendering controller and scroll primitives.
// The controller owns virtual rendering; paging/snapshots/thumb retain the shared state reference.
/** @type {SearchVirtualController | undefined} */
let virtualResults;
function getVirtualResults() {
  return virtualResults ||= VoiceOfMLVirtualResults.create(VSCROLL, {
    elements: {
      get resultsContainer() { return DOM.resultsContainer; },
      get resultsList() { return DOM.resultsList; },
      get multiSelectToggle() { return DOM.multiSelectToggle; }
    },
    results: () => STATE.results, total: () => STATE.total,
    hasWindow: () => !!resultWindows.current, windowTotal: () => resultWindows.current?.total ?? 0,
    cloning: () => !!resultSnapshots.cloneTask, restoring: () => !!positionRestoration.current,
    loadedPage: () => STATE._loadedPage, pendingEntrance: () => pendingResultEntrance,
    consumeEntrance: () => { pendingResultEntrance = false; },
    recordMeasurement: () => { measuredHeightRevision++; },
    recordForRow: row => resultRowRecords.get(row),
    resetKeyboardIndex: index => { keyboardResultIndex = index; },
    getHeightMeasurementKey: () => getHeightMeasurementKey(), getResultStableId: record => getResultStableId(record),
    ensureResultTemplateCache: () => ensureResultTemplateCache(), createResultRow: (record, index) => createResultRow(record, index),
    updateCurrentResultPosition: () => updateCurrentResultPosition(), maybeLoadNextPage: () => maybeLoadNextPage(),
    updateScrollThumb: () => updateScrollThumb(), updateScrollTrack: () => updateScrollTrack(),
    ensureResultWindowPages: (start, end) => ensureResultWindowPages(start, end),
    updateVisibleSelection: () => updateVisibleSelection(), animateVisibleResultRows: () => animateVisibleResultRows(),
    rememberDisplayedSearchView: () => rememberDisplayedSearchView(), cancelQuickScroll: () => cancelQuickScroll(),
    activateSearchView: () => activateSearchView(), clearResultTemplateCache: () => clearResultTemplateCache()
  });
}
function getResultScrollTop() { return getVirtualResults().getResultScrollTop(); }
/** @param {number} value @param {boolean} [restoreWindow] */
function setResultScrollTop(value, restoreWindow = false) { return getVirtualResults().setResultScrollTop(value, restoreWindow); }
function scheduleVirtualRender(scrollIntent = false) { return getVirtualResults().scheduleVirtualRender(scrollIntent); }
function renderVisible() { return getVirtualResults().renderVisible(); }
function ensureHeightTree() { return getVirtualResults().ensureHeightTree(); }
function getVirtualTotalHeight() { return getVirtualResults().getVirtualTotalHeight(); }
/** @param {number} index */
function getVirtualOffset(index) { return getVirtualResults().getVirtualOffset(index); }
/** @param {number} offset */
function findVirtualIndex(offset) { return getVirtualResults().findVirtualIndex(offset); }
function resetVirtualScrollState() { return getVirtualResults().resetVirtualScrollState(); }
/** @param {number} len */
function ensureVirtualHeights(len) { return getVirtualResults().ensureVirtualHeights(len); }
function refreshVirtualAfterAppend(updateView = true) { return getVirtualResults().refreshVirtualAfterAppend(updateView); }
function ensureVirtualViewportCovered() { return getVirtualResults().ensureVirtualViewportCovered(); }

// Keep declarations visible to later classic host scripts under isolated type checking.
void { virtualResults, getVirtualResults, getResultScrollTop, setResultScrollTop, scheduleVirtualRender, renderVisible, ensureHeightTree, getVirtualTotalHeight, getVirtualOffset, findVirtualIndex, resetVirtualScrollState, ensureVirtualHeights, refreshVirtualAfterAppend, ensureVirtualViewportCovered };
