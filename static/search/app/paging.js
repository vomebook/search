// Paging controller, scroll recovery and quick-scroll scrolling.
/** @type {number | null} */
let scrollLoadTimer = null;
/** @type {number | null} */
let scrollRecoveryTimer = null;

function readPagingView() {
  return {
    generation: searchRequestId, loadedPage: STATE._loadedPage, page: STATE.page,
    resultCount: STATE.results.length, hasMore: STATE.hasMore, loading: STATE.isLoading,
    suspended: !!resultSnapshots.cloneTask || !!positionRestoration.current ||
      (STATE._loadedPage ? !ownsDisplayedSearchResults() :
        searchTimer !== null || filterSearchTimer !== null || sizeFilterTimer !== null || searchComposing),
    inactive: document.hidden || !!readerHost.overlay, dragging: VSCROLL.isDraggingThumb,
    scrollTop: getResultScrollTop(), loadedHeight: getVirtualTotalHeight(),
    viewportHeight: DOM.resultsContainer ? DOM.resultsContainer.clientHeight : 0,
    appendScrollTop: STATE._pagingAppendScrollTop
  };
}
const pagingStatus = VoiceOfMLPagingStatus.create({
  getHost: () => DOM.loadInfo, revealHost: false,
  retry: () => pagingController.retry()
});
const pagingController = VoiceOfMLPagingController.create({
  policy: VoiceOfMLPagingPolicy,
  clock: { now: () => Date.now(), setTimeout: (callback, delay) => setTimeout(callback, delay), clearTimeout: timer => clearTimeout(timer) },
  readView: readPagingView,
  expireRequests: () => expireSearchRequests(),
  append: (page, scrollTop) => {
    STATE._pagingAppendScrollTop = scrollTop;
    STATE.page = page;
    doSearch(true);
  },
  onState: recovery => {
    pagingStatus.render(readPagingView(), recovery);
    if (!STATE._loadedPage && recovery.failures >= 2 && STATE.hasMore && !STATE.isLoading && DOM.loadInfo)
      DOM.loadInfo.style.display = "";
  }
});
function updatePagingStatus() {
  pagingController.updateStatus();
}
function resetPagingRecovery() {
  pagingController.reset();
}
function scheduleBottomLoad(delay = 0, readyPage = 0) {
  pagingController.schedule(delay, readyPage);
}
/** @param {boolean} success @param {unknown} [error] */
function finishPagingAttempt(success, error) {
  const status = error && typeof error === "object" && "status" in error ? error.status : undefined;
  pagingController.finish(success, typeof status === "number" && status >= 400 && status < 500 && !isRecoverableSearchError(error));
}
function retryBottomPage() {
  pagingController.retryBottom();
}
function maybeLoadNextPage(bottomOnly = false, retry = false) {
  pagingController.maybeLoad(bottomOnly, retry);
}

function consumeDeferredSearchAppend() {
  if (!STATE._deferredAppendWhileDragging) return false;
  STATE._deferredAppendWhileDragging = false;
  return consumeCachedAppendPage();
}

function recoverScrollState() {
  cancelQuickScroll();
  expireSearchRequests();
  if (!STATE.isLoading && STATE._loadedPage > 0) resetPagingRecovery();
  scrollRecoveryTimer = null;
  if (VSCROLL.renderFrame) cancelAnimationFrame(VSCROLL.renderFrame);
  VSCROLL.renderFrame = 0;
  VSCROLL.renderAfterScroll = false;
  if (scrollLoadTimer) {
    clearTimeout(scrollLoadTimer);
    scrollLoadTimer = null;
  }
  VSCROLL.isDraggingThumb = false;
  if (consumeDeferredSearchAppend()) return;
  VSCROLL.renderStart = -1;
  VSCROLL.renderEnd = -1;
  renderVisible();
  updateScrollTrack();
  prefetchNextPage();
  if (!STATE._loadedPage && pagingController.readRecovery().failures === 1) scheduleBottomLoad();
  else scheduleScrollLoad(0);
  recoverSidebarState();
}

function recoverSidebarState() {
  if (!DOM.sidebarContent) return;
  var stuck = DOM.sidebarContent.querySelector(".sidebar-loading");
  if (!stuck) return;
  browserApiPending.clear();
  getSidebarDirectory().resetRetries();
  renderSidebar(++browserRenderId);
  if (STATE.rightSidebarOpen) renderFilters(routeRenderId);
}

/** @param {number} [delay] */
function scheduleScrollRecovery(delay) {
  if (delay === undefined) delay = 0;
  if (scrollRecoveryTimer) clearTimeout(scrollRecoveryTimer);
  scrollRecoveryTimer = setTimeout(recoverScrollState, delay);
}

/** @param {number} [delay] */
function scheduleScrollLoad(delay) {
  if (VSCROLL.isDraggingThumb && delay !== undefined && delay > 0) return;
  if (scrollLoadTimer) clearTimeout(scrollLoadTimer);
  scrollLoadTimer = setTimeout(function() {
    scrollLoadTimer = null;
    if (VSCROLL.isDraggingThumb) return;
    if (consumeDeferredSearchAppend()) return;
    maybeLoadNextPage();
  }, delay);
}

const searchScrollbar = VoiceOfMLSearchScrollbar.create(VSCROLL, {
  elements: DOM, getResultScrollTop: () => getResultScrollTop(),
  setResultScrollTop: (value, restoreWindow) => setResultScrollTop(value, restoreWindow),
  getVirtualTotalHeight: () => getVirtualTotalHeight(), renderVisible: () => renderVisible(),
  consumeDeferredSearchAppend: () => consumeDeferredSearchAppend(), maybeLoadNextPage: () => maybeLoadNextPage()
});
const { updateScrollTrack, updateScrollThumb, setup: setupQuickScroll, cancel: cancelQuickScroll } = searchScrollbar;

function setupVirtualScroll() {
  DOM.resultsContainer.addEventListener("wheel", event => { if (event.deltaY > 0) retryBottomPage(); }, { passive: true });
  DOM.resultsContainer.addEventListener("touchend", retryBottomPage, { passive: true });
  DOM.resultsContainer.addEventListener("scrollend", () => scheduleBottomLoad(), { passive: true });
  DOM.resultsContainer.addEventListener("scroll", () => {
    updateCurrentResultPosition();
    readerReturnPosition.cancelOnScroll();
    if (!VSCROLL.isDraggingThumb) ensureVirtualViewportCovered();
    scheduleVirtualRender(true);
  }, { passive: true });
}

// Keep declarations visible to later classic host scripts under isolated type checking.
void { scrollLoadTimer, scrollRecoveryTimer, readPagingView, pagingStatus, pagingController, updatePagingStatus, resetPagingRecovery, scheduleBottomLoad, finishPagingAttempt, retryBottomPage, maybeLoadNextPage, consumeDeferredSearchAppend, recoverScrollState, recoverSidebarState, scheduleScrollRecovery, scheduleScrollLoad, searchScrollbar, updateScrollTrack, updateScrollThumb, setupQuickScroll, cancelQuickScroll, setupVirtualScroll };
