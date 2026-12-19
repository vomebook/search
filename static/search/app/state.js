// Shared search state, DOM cache, view identity and result metadata.
/** @type {PagesSearchState} */
const STATE = {
  mode: "global",
  repo: null,
  repoFull: null,
  query: "",
  sort: "relevance",
  page: 1,
  pageSize: 100,
  total: 0,
  results: [],
  filterRepos: [],
  filterExtensions: [],
  filterFolderSubtrees: [],
  filterFolderSelfs: [],
  folderFilterRepos: [],
  filterMinSize: null,
  filterMaxSize: null,
  useMirrorLinks: true,
  leftSidebarOpen: true,
  rightSidebarOpen: false,
  isMobile: false,
  isDark: true,
  isLoading: false,
  hasMore: false,
  browserPath: "",
  browserRepo: null,
  browserRepoFull: null,
  extensionList: [],
  folderTree: null,
  folderTreeCollapsed: {},
  searchFolders: true,
  exact: true,
  useLocalMode: true,
  recordHistory: true,
  sessionRestored: false,
  dataLoaded: false,
  resultsSkeletonActive: false,
  _pendingPage: 0,
  _loadedPage: 0,
  _pageCache: {},
  _initialActive: false,
  _deferredAppendWhileDragging: false,
};

const searchSession = VoiceOfMLSearchSession.createSearchSession({
  canPersist: () => location.pathname === "/search/" && location.hash.indexOf("#/") === 0,
  canRestore: target => {
    if (initialSearchDraft) return false;
    if (!target) return location.pathname === "/search/" && !location.search && !location.hash;
    return target.origin === location.origin
      && target.pathname === "/search/"
      && target.hash.indexOf("#/") === 0;
  },
});
const { persistSearchSession, restoreSearchSession } = searchSession;

const VSCROLL = VoiceOfMLVirtualHeights.createState();
let pendingResultEntrance = false;

/**
 * The page shell supplies these elements before cacheDOM runs. Two legacy
 * controls are optional and declared nullable in PagesSearchDOM.
 * @template {Element} T
 * @param {string} sel
 * @returns {T}
 */
const $ = (sel) => /** @type {T} */ (document.querySelector(sel));

/** @type {PagesSearchDOM} */
const DOM = /** @type {PagesSearchDOM} */ (/** @type {unknown} */ ({}));

function cacheDOM() {
  document.querySelectorAll('#header svg, .empty-state svg, #footer svg').forEach(node => {
    node.setAttribute('aria-hidden', 'true'); node.setAttribute('focusable', 'false');
  });
  DOM.announcement = $("#search-announcement");
  DOM.headerTitle = $("#header-title");
  DOM.headerLogo = $("#header-logo");
  DOM.headerLogo.setAttribute('aria-label', 'VoiceOfML主页');
  DOM.searchBox = $("#search-box");
  DOM.searchInput = $("#search-input");
  DOM.hamburgerBtn = $("#hamburger-btn");
  DOM.settingsBtn = $("#settings-btn");
  DOM.themeBtn = $("#theme-btn");
  DOM.mobileToggleBtn = $("#mobile-toggle-btn");
  DOM.themeIconLight = $("#theme-icon-light");
  DOM.themeIconDark = $("#theme-icon-dark");
  DOM.mobileIconPhone = $("#mobile-icon-phone");
  DOM.mobileIconDesktop = $("#mobile-icon-desktop");
  DOM.leftSidebar = $("#left-sidebar");
  DOM.rightSidebar = $("#right-sidebar");
  DOM.sidebarContent = $("#sidebar-content");
  DOM.sidebarTitle = $("#sidebar-title");
  DOM.sidebarExpandBtn = $("#sidebar-expand-btn");
  DOM.resultsList = $("#results-list");
  DOM.resultsContainer = $("#results-container");
  DOM.emptyState = $("#empty-state");
  DOM.emptyDesc = $("#empty-desc");
  DOM.emptyRandomBtn = $("#empty-random-btn");
  DOM.resultCount = $("#result-count");
  DOM.clearFiltersBtn = $("#clear-filters-btn");
  DOM.sortSelect = $("#sort-select");
  DOM.mirrorLinksToggle = $("#mirror-links-toggle");
  DOM.loadInfo = $("#load-info");
  DOM.mobileSelectedCount = $("#mobile-selected-count");
  DOM.totalCount = $("#total-count");
  DOM.currentResultPosition = $("#current-result-position");
  DOM.resultPositionDisplay = $("#result-position-display");
  DOM.scrollTrack = $("#scroll-track");
  DOM.scrollThumb = $("#scroll-thumb");
  DOM.hitokoto = $("#hitokoto");
  DOM.randomBookBtn = $("#random-book-btn");
  DOM.randomTxtBtn = $("#random-txt-btn");
  DOM.overlay = $("#overlay");
  DOM.toast = $("#toast");
  DOM.filterFolderSection = $("#filter-folder-section");
  DOM.filterFolderTree = $("#filter-folder-tree");
  DOM.folderFilterCancel = $("#folder-filter-cancel");
  DOM.folderToggleAll = $("#folder-toggle-all");
  DOM.folderSelectAll = $("#folder-select-all");
  DOM.folderDeselectAll = $("#folder-deselect-all");
  DOM.filterExtList = $("#filter-ext-list");
  DOM.extFilterCancel = $("#ext-filter-cancel");
  DOM.filterMinSize = $("#filter-min-size");
  DOM.filterMaxSize = $("#filter-max-size");
  DOM.filterMinUnit = $("#filter-min-unit");
  DOM.filterMaxUnit = $("#filter-max-unit");
  DOM.closeFiltersBtn = $("#close-filters-btn");
  DOM.extSelectAll = $("#ext-select-all");
  DOM.extDeselectAll = $("#ext-deselect-all");
  DOM.searchFoldersToggle = $("#search-folders-toggle");
  DOM.exactSearchToggle = $("#exact-search-toggle");
  DOM.exactSearchSection = $("#exact-search-section");
  DOM.localModeToggle = $("#local-mode-toggle");
  DOM.historyToggle = $("#history-toggle");
  DOM.historyDropdown = $("#search-history-dropdown");
  DOM.returnToPositionBtn = $("#return-to-position-btn");
  DOM.backToTopBtn = $("#restart-position-btn");
  DOM.retryPositionBtn = $("#retry-position-btn");
  DOM.positionRestoreStatus = $("#search-position-status");
  DOM.multiToggleLabel = $("#multi-toggle-label");
  DOM.multiSelectToggle = $("#multi-select-toggle");
  DOM.multiActionBar = $("#multi-action-bar");
  DOM.multiCopyLinks = $("#multi-copy-links");
  DOM.multiBatchDownload = $("#multi-batch-download");
  DOM.multiSelectAll = $("#multi-select-all");
  DOM.multiSelectedCount = $("#multi-selected-count");
  DOM.multiDeselect = $("#multi-deselect");
}

function syncSearchInputState() {
  if (!DOM.searchInput) return;
  const hasQuery = !!DOM.searchInput.value;
  if (!hasQuery && document.activeElement?.id === "search-clear") DOM.searchInput.focus({ preventScroll: true });
  DOM.searchInput.dataset.hasQuery = hasQuery ? "true" : "false";
  DOM.searchBox?.classList.toggle("has-query", hasQuery);
}

/** @param {string} value */
function setSearchInputValue(value) {
  if (!DOM.searchInput) return;
  DOM.searchInput.value = value || "";
  syncSearchInputState();
}

/** @param {string | undefined} ext */
function getFileIconType(ext) {
  return FILE_ICON_MAP[(ext || "").toLowerCase()] || "file";
}

/** @param {unknown} value */
function stableSearchStringify(value) {
  return VoiceOfMLSearchCanonical.stableStringify(value, () => stableSearchStringify);
}
/** @type {WeakMap<object, {generation?: string, total: number, page: number, page_size?: number | undefined, unverifiedInitial?: boolean}>} */
const searchPageMetadata = new WeakMap();
/** @param {unknown} record */
function getSearchPageMetadata(record) {
  return record !== null && (typeof record === "object" || typeof record === "function") ? searchPageMetadata.get(record) : undefined;
}

/** @param {{results: unknown[], total: number, page: number, page_size?: number, generation?: string | undefined}} data */
function rememberSearchPageMetadata(data) {
  if (data?.results?.[0] && typeof data.generation === "string" && data.generation) searchPageMetadata.set(/** @type {object} */ (data.results[0]), {
    generation: data.generation, total: data.total, page: data.page, page_size: data.page_size });
}

/** @type {VoiceOfMLSearchViewMemo | null} */
let searchViewKeyMemo = null;

/** @param {readonly (string | number | boolean | null | undefined)[]} current @param {readonly (string | number | boolean | null | undefined)[] | null | undefined} saved */
function sameSearchFilterValues(current, saved) {
  // Retained aliases can mutate arrays without going through a filter handler.
  if (!saved || current.length !== saved.length) return false;
  for (let i = 0; i < current.length; i++) if (current[i] !== saved[i]) return false;
  return true;
}

function getSearchViewKey() {
  searchViewKeyMemo = VoiceOfMLSearchViewKey.resolve(() => ({state: STATE, surface: "pages", getSort: () => STATE.sort || "relevance"}),
    () => searchViewKeyMemo, () => sameSearchFilterValues, () => projection => {
      const key = stableSearchStringify(projection);
      if (key === undefined) throw new Error("INVALID_SEARCH_VIEW_KEY");
      return key;
    });
  return searchViewKeyMemo.key;
}
function getHeightMeasurementKey() {
  return (DOM.resultsContainer?.clientWidth || 0) + ":" + (STATE.isMobile ? "mobile" : "desktop") + ":" + (STATE.isDark ? "dark" : "light");
}
/** @param {unknown} result */
function getResultStableId(result) {
  return VoiceOfMLSearchIdentity.getResultStableId(result);
}
/** @type {Record<number, boolean>} */
var selectedIndices = {};
var lastSelectedIndex = -1;

// Keep declarations visible to later classic host scripts under isolated type checking.
void { STATE, searchSession, persistSearchSession, restoreSearchSession, VSCROLL, pendingResultEntrance, $, DOM, cacheDOM, syncSearchInputState, setSearchInputValue, getFileIconType, stableSearchStringify, searchPageMetadata, getSearchPageMetadata, rememberSearchPageMetadata, searchViewKeyMemo, sameSearchFilterValues, getSearchViewKey, getHeightMeasurementKey, getResultStableId, selectedIndices, lastSelectedIndex };
