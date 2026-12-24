/// <reference path="../typings/search-app.d.ts" />
/// <reference path="../typings/search-app-modules.d.ts" />
async function init() {
  cacheDOM();
  const syncStoredTheme = () => {
    let theme;
    try { theme = localStorage.getItem("theme"); } catch (_) { return; }
    const isDark = theme !== "light";
    if (STATE.isDark === isDark) return;
    STATE.isDark = isDark;
    applyTheme();
  };
  STATE.isDark = document.documentElement.dataset.theme !== "light";
  // Storage may have changed while the deferred entry was loading.
  try { STATE.isDark = localStorage.getItem("theme") !== "light"; } catch (_) {}
  applyTheme();
  window.addEventListener("storage", event => {
    if (event.key === "theme" || event.key === null) syncStoredTheme();
  });
  window.addEventListener("pageshow", event => { if (event.persisted) syncStoredTheme(); });
  renderDownloadBatch();
  getSidebarScroll().install();
  syncSearchInputState();
  setupSearchInput();
  // Session and position databases are independent; start both without
  // serializing their I/O. Route handling still waits for both to settle.
  const positionsReady = initSearchPositions();
  const restoredSession = restoreSearchSession();
  startStartupSearchWork();
  await positionsReady;
  setupSearchPositionControls();
  setupSearchPositionSaving();
  if ("scrollRestoration" in history) history.scrollRestoration = "manual";
  STATE.sessionRestored = await restoredSession;
  setupReaderIntentWarming();
  const savedMobile = readSearchPreference("mobileMode");
  if (savedMobile === "mobile") STATE.isMobile = true;
  else if (savedMobile === "desktop") STATE.isMobile = false;
  else STATE.isMobile = autoDetectMobile();
  applyMobileMode();
  setupSearchHistory();
  DOM.historyToggle.addEventListener("change", function() {
    STATE.recordHistory = DOM.historyToggle.checked;
    if (!STATE.recordHistory) saveHistory([]);
    syncStateToURL();
  });
  if (DOM.mirrorLinksToggle) DOM.mirrorLinksToggle.addEventListener("change", function() {
    STATE.useMirrorLinks = DOM.mirrorLinksToggle.checked;
    syncStateToURL();
    clearResultTemplateCache();
    if (STATE.results.length > 0) redrawResults();
  });
  getResultInteractions().installSelection();
  DOM.hamburgerBtn.addEventListener("click", toggleLeftSidebar);
  DOM.settingsBtn.addEventListener("click", toggleRightSidebar);
  DOM.closeFiltersBtn.addEventListener("click", closeRightSidebar);
  DOM.sidebarExpandBtn.addEventListener("click", function() {
    DOM.leftSidebar.classList.toggle("expanded-wide");
    updateSidebarHeader();
    syncStateToURL();
  });
  DOM.themeBtn.addEventListener("click", toggleTheme);
  DOM.mobileToggleBtn.addEventListener("click", toggleMobile);
  DOM.clearFiltersBtn.addEventListener("click", clearAllFilters);
  DOM.folderFilterCancel.addEventListener("click", clearFolderFilters);
  DOM.folderToggleAll.addEventListener("click", () => {
    getSidebarFilters();
    sidebarFolderTree?.setAllCollapsed(DOM.folderToggleAll.getAttribute("aria-expanded") === "true");
  });
  DOM.folderSelectAll.addEventListener("click", () => { getSidebarFilters(); sidebarFolderTree?.selectAll(); });
  DOM.folderDeselectAll.addEventListener("click", () => { getSidebarFilters(); sidebarFolderTree?.invertSelection(); });
  DOM.extFilterCancel.addEventListener("click", function() {
    STATE.filterExtensions = [];
    saveStoredExtensionFilters();
    updateFilterCancelButtons();
    renderExtensionFilter(routeRenderId);
    scheduleFilterSearch(true);
  });
  DOM.searchFoldersToggle.addEventListener("change", function() {
    STATE.searchFolders = DOM.searchFoldersToggle.checked;
    clearResultTemplateCache();
    doFilterSearch(true);
  });
  DOM.exactSearchToggle.addEventListener("change", function() {
    STATE.exact = DOM.exactSearchToggle.checked;
    doFilterSearch(true);
  });
  DOM.localModeToggle.addEventListener("change", function() {
    STATE.useLocalMode = DOM.localModeToggle.checked;
    // Keep the switch visible in both backends: the Worker implements exact
    // mode, and a hidden but focusable control changed results unexpectedly.
    setExactSearchSectionVisible(true, true);
    if (DOM.exactSearchToggle) DOM.exactSearchToggle.checked = STATE.exact;
    doFilterSearch(true);
    syncStateToURL();
  });
  DOM.sortSelect.addEventListener("change", function() {
    STATE.sort = normalizeSearchSort(DOM.sortSelect.value);
    doFilterSearch(true);
    syncStateToURL();
  });
  DOM.overlay.addEventListener("click", function() {
    if (STATE.leftSidebarOpen) closeLeftSidebar();
    else if (STATE.rightSidebarOpen) closeRightSidebar();
  });
  DOM.randomBookBtn.addEventListener("click", randomBook);
  if (DOM.randomTxtBtn) DOM.randomTxtBtn.addEventListener("click", randomTxt);
  DOM.emptyRandomBtn.addEventListener("click", randomTxt);
  setupExtensionBulkSelection();
  setupVirtualScroll();
  setupQuickScroll();
  setupKeyboard();
  setupResultDelegation();
  setupDownloadIntentWarming();
  window.addEventListener("message", handleReaderMessage);
  window.addEventListener("popstate", function(event) {
    // System back leaves the Reader even with its directory/search panel open.
    // Re-pushing an entry here (without a user activation) made Chromium mark
    // the whole search document skippable, so the next swipe skipped it.
    if (event.state?.voiceReaderOverlay) {
      restoreReaderOverlay(event.state);
      return;
    }
    // Closing a Reader returns to one owned search entry: reconcile it before
    // the generic drawer/route traversal handlers inspect the destination.
    if (readerHost.overlay) {
      reconcileSearchDestination(true);
      return;
    }
    if (handleSearchDrawerPopState(event)) return;
    // Setting location.hash can emit popstate before the caller returns.
    // Ordinary hash navigation belongs to hashchange; only Reader exits need
    // immediate reconciliation here (including traversals across two entries).
  });
  window.addEventListener("hashchange", function() {
    if (readerHost.overlay || appliedRouteHash === window.location.hash) return;
    reconcileSearchDestination();
  });
  window.addEventListener("resize", function() {
    if (!readSearchPreference("mobileMode")) {
      var wasMobile = STATE.isMobile;
      STATE.isMobile = autoDetectMobile();
      if (wasMobile !== STATE.isMobile) applyMobileMode();
    }
    scheduleScrollRecovery(60);
  });
  document.addEventListener("visibilitychange", function() {
    if (document.visibilityState === "visible") {
      scheduleScrollRecovery();
      warmConnection(true);
    }
  });
  window.addEventListener("pageshow", function() { scheduleScrollRecovery(); });
  window.addEventListener("focus", function() { scheduleScrollRecovery(); warmConnection(); });
  window.addEventListener("online", function() { scheduleScrollRecovery(); warmConnection(true); });
  lastKeepaliveAt = Date.now();
  document.addEventListener("visibilitychange", resumeResultRecovery);
  window.addEventListener("pageshow", resumeResultRecovery);
  window.addEventListener("online", resumeResultRecovery);
  window.setInterval(function() { warmConnection(); }, KEEPALIVE_INTERVAL_MS);
  readerAssetController.scheduling.state.delayUntilPaint = true;
  const initialDraftCurrent = initialSearchDraftIsCurrent();
  try { ROUTER.apply(); }
  finally { cancelStartupSearchPage(); }
  finishInitialSearchInput(initialDraftCurrent);
  const restoredReader = restoreReaderFromLocation();
  if (!restoredReader) restoreSearchDrawerHistory();
  restoreReaderSearchHandoff();
  // Keep the first search paint independent of the multi-megabyte Reader sidecar.
  // Load the catalog on the first interaction or six seconds after page load
  // to confirm availability and enrich results and directory entries.
  const scheduleReaderAssetsLoad = function() {
    var loaded = false;
    var load = function() {
      if (loaded) return;
      loaded = true;
      for (const type of ["pointerdown", "keydown", "focusin", "touchstart"]) {
        document.removeEventListener(type, load, true);
      }
      void loadReaderAssets();
    };
    for (const type of ["pointerdown", "keydown", "focusin", "touchstart"]) {
      document.addEventListener(type, load, { capture: true, passive: true });
    }
    var fallback = function() { setTimeout(load, 6000); };
    if (document.readyState === "complete") fallback();
    else window.addEventListener("load", fallback, { once: true });
  };
  scheduleReaderAssetsLoad();
  setupHitokoto();
  const startup = /** @type {Window & {__voiceOfMLSearchReady?: boolean; __voiceOfMLRandomStartup?: {take(): string}}} */ (window);
  startup.__voiceOfMLSearchReady = true;
  const pendingRandom = startup.__voiceOfMLRandomStartup ? startup.__voiceOfMLRandomStartup.take() : "";
  if (pendingRandom === "randomBook") randomBook();
  else if (pendingRandom === "randomTxt") randomTxt();
}
document.addEventListener("DOMContentLoaded", init);
