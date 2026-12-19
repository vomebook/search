// Search status announcements, load info and filter action triggers.
let searchAnnouncementTimer = 0;
/** @param {string} message @param {string} [resultKey] */
function announceSearchStatus(message, resultKey = '') {
  if (!DOM.announcement) return;
  clearTimeout(searchAnnouncementTimer);
  if (!resultKey && DOM.announcement.textContent === message) DOM.announcement.textContent = '';
  searchAnnouncementTimer = setTimeout(() => {
    if (resultKey && (STATE.isLoading || resultKey !== STATE.query + '\0' + STATE.total)) return;
    if (DOM.announcement.textContent !== message) DOM.announcement.textContent = message;
    if (resultKey) DOM.announcement.dataset.resultKey = resultKey;
  }, 250);
}

function showSettledSearchStatus() {
  // An empty result has no visible multi-select toggle. Exit the mode as well.
  if (!STATE.isLoading && STATE._loadedPage > 0 && STATE.total === 0 && DOM.multiSelectToggle?.checked) {
    DOM.multiSelectToggle.checked = false;
    updateSelectionUI();
  }
  announceSettledSearch();
}

function announceSettledSearch() {
  if (DOM.announcement && !STATE.isLoading && STATE._loadedPage > 0) {
    const key = STATE.query + '\0' + STATE.total;
    if (DOM.announcement.dataset.resultKey !== key)
      announceSearchStatus((STATE.query ? '搜索“' + STATE.query + '”完成，' : '') +
        (STATE.total ? '共 ' + STATE.total.toLocaleString() + ' 条结果' : '没有找到结果'), key);
  }
}

function hasActiveSearchFilters() {
  return STATE.filterRepos.length || STATE.filterExtensions.length || STATE.filterFolderSelfs.length || STATE.filterFolderSubtrees.length ||
    STATE.filterMinSize !== null || STATE.filterMaxSize !== null;
}

function updateStatusBar() {
  DOM.resultsContainer?.setAttribute('aria-busy', String(STATE.isLoading));
  showSettledSearchStatus();
  DOM.resultCount.textContent = STATE.total > 0 ? "共 " + STATE.total.toLocaleString() + " 条结果" : "";
  DOM.clearFiltersBtn.style.display = hasActiveSearchFilters() ? "" : "none";
  updateFilterCancelButtons();
  if (DOM.multiToggleLabel) DOM.multiToggleLabel.style.display = STATE.total > 0 ? "" : "none";
}

function updateFilterCancelButtons() {
  DOM.folderFilterCancel.hidden = STATE.filterFolderSelfs.length === 0 && STATE.filterFolderSubtrees.length === 0;
  DOM.extFilterCancel.hidden = STATE.filterExtensions.length === 0;
}

/** @param {boolean} loading */
function setSearchVisualLoading(loading) {
  DOM.searchBox.classList.toggle("is-searching", loading);
  updateStatusBar();
}

/** @param {boolean} clearResults */
function prepareFilterChange(clearResults) {
  // Merge completed query drafts too; a filter click must not discard typing.
  const query = searchInputController?.pendingQuery();
  searchInputController?.flushSize();
  searchInputController?.cancelPending();
  saveSearchViewSnapshot();
  if (query != null && Array.from(query).length <= 256) STATE.query = query;
  STATE.page = 1;
  if (clearResults) STATE.results = [];
}

function doFilterSearch(clearResults = false) {
  prepareFilterChange(clearResults);
  if (canUseInitialSearchPayload()) return searchWithInitialFallbackFresh();
  return doSearch(false, false, true);
}

function scheduleFilterSearch(clearResults = false) {
  searchIntentId++;
  prepareFilterChange(clearResults && !canUseInitialSearchPayload());
  if (!cancelActiveSearch()) return;
  const owner = searchId;
  cancelPositionRestore();
  if (owner !== searchId) return;
  resetPagingRecovery();
  STATE.isLoading = true;
  setSearchVisualLoading(true);
  syncStateToURL();
  searchInputController?.scheduleFilter();
}

function updateCurrentResultPosition() {
  const {currentResultPosition: input, resultPositionDisplay: display} = DOM;
  if (!input) return;
  const editing = document.activeElement === input;
  input.hidden = !editing;
  if (STATE.results.length || STATE.total) {
    const position = String(findVirtualIndex(getResultScrollTop()) + 1);
    if (!editing && input.value !== position) input.value = position;
    if (display && display.textContent !== position) display.textContent = position;
  }
  updateSearchPositionControls();
}

function updateLoadInfo() {
  if (STATE.total === 0 && STATE.results.length === 0 && DOM.retryPositionBtn?.hidden !== false
      && (!STATE.hasMore || pagingController.readRecovery().failures < 2)) {
    DOM.loadInfo.style.display = "none";
    return;
  }
  DOM.loadInfo.style.display = "";
  DOM.totalCount.textContent = STATE.total.toLocaleString();
  DOM.currentResultPosition.parentElement?.style.setProperty("--position-width", String(Math.max(1, STATE.total).toLocaleString()).length + "ch");
  updateCurrentResultPosition();
  requestAnimationFrame(updateScrollTrack);
}

// Keep declarations visible to later classic host scripts under isolated type checking.
void { searchAnnouncementTimer, announceSearchStatus, showSettledSearchStatus, announceSettledSearch, hasActiveSearchFilters, updateStatusBar, updateFilterCancelButtons, setSearchVisualLoading, prepareFilterChange, doFilterSearch, scheduleFilterSearch, updateCurrentResultPosition, updateLoadInfo };
