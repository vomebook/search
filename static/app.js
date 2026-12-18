/// <reference path="../typings/search-app.d.ts" />

const DATA_URL = "/search/data/search_data.json.gz";
const API_BASE = "https://voiceofml-search.hf.space";
const MIRROR_HOST = "hf-mirror.com";

/** @param {string} key */
function readSearchPreference(key) {
  try { return localStorage.getItem(key); } catch (_) { return null; }
}
/** @param {string} key @param {string} value */
function writeSearchPreference(key, value) {
  try { localStorage.setItem(key, value); } catch (_) { /* Preferences are optional. */ }
}
const HF_DATASET_BASE = "https://huggingface.co/datasets";
const WORKER_PROTOCOL_VERSION = 1;
const WORKER_REQUEST_TIMEOUT = 10000;
const WORKER_LOAD_TIMEOUT = 60000;
const APPEND_REQUEST_TIMEOUT = 5000;
const DOWNLOAD_CHECK_TIMEOUT = 8000;

const ORDERED_EXTENSIONS = VoiceOfMLSearchFileTypes.orderedExtensions;
const FILE_ICON_MAP = VoiceOfMLSearchFileTypes.fileIconMap;

const ICONS = {
  folder: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" width="18" height="18"><path d="M22 19a2 2 0 01-2 2H4a2 2 0 01-2-2V5a2 2 0 012-2h5l2 3h9a2 2 0 012 2z"/></svg>',
  pdf: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" width="18" height="18"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/><line x1="10" y1="9" x2="9" y2="9"/></svg>',
  doc: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" width="18" height="18"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>',
  book: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" width="18" height="18"><path d="M4 19.5A2.5 2.5 0 016.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 014 19.5v-15A2.5 2.5 0 016.5 2z"/></svg>',
  image: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" width="18" height="18"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>',
  video: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" width="18" height="18"><polygon points="23 7 16 12 23 17 23 7"/><rect x="1" y="5" width="15" height="14" rx="2" ry="2"/></svg>',
  audio: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" width="18" height="18"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>',
  archive: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" width="18" height="18"><polyline points="21 8 21 21 3 21 3 8"/><rect x="1" y="3" width="22" height="5"/><line x1="10" y1="12" x2="14" y2="12"/></svg>',
  code: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" width="18" height="18"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>',
  csv: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" width="18" height="18"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="8" y1="13" x2="16" y2="13"/><line x1="8" y1="17" x2="16" y2="17"/></svg>',
  markdown: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" width="18" height="18"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="8" y1="13" x2="11" y2="16"/><line x1="8" y1="13" x2="11" y2="10"/><line x1="13" y1="13" x2="16" y2="16"/><polyline points="13 16 16 13 19 16"/></svg>',
  text: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" width="18" height="18"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>',
  ppt: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" width="18" height="18"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="8" y1="13" x2="16" y2="13"/></svg>',
  xls: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" width="18" height="18"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="8" y1="13" x2="16" y2="13"/><line x1="8" y1="17" x2="16" y2="17"/><line x1="8" y1="9" x2="16" y2="9"/></svg>',
  file: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" width="18" height="18"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>',
  database: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" width="18" height="18"><ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M21 12c0 1.66-4 3-9 3s-9-1.34-9-3"/><path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5"/></svg>',
};

/** @type {HTMLStyleElement | null} */
let sidebarIconStyleSheet = null;

function ensureSidebarIconStyles() {
  if (sidebarIconStyleSheet) return;
  const style = document.createElement("style");
  let css = "";
  for (const [key, markup] of Object.entries(ICONS)) {
    const svg = markup
      .replace("<svg", '<svg xmlns="http://www.w3.org/2000/svg"')
      .replace(/currentColor/g, "#000");
    const data = "data:image/svg+xml," + encodeURIComponent(svg);
    css += `.browser-file-icon.icon-${key}{-webkit-mask-image:url("${data}");mask-image:url("${data}")}`;
  }
  style.textContent = css;
  document.head.appendChild(style);
  sidebarIconStyleSheet = style;
}

/** @param {string} key */
function sidebarIconMarkup(key) {
  ensureSidebarIconStyles();
  return `<span class="browser-file-icon icon-${key}" aria-hidden="true"></span>`;
}

/** @type {Record<string, number>} */
let extensionCounts = {};
/** @type {VoiceOfMLFilterCount[]} */
let repoList = [];
/** @type {string[]} */
let extensionList = [];
/** @type {{available: boolean, count: number, byRepo: Record<string, number>}} */
let readerMetadata = { available: false, count: 0, byRepo: {} };


/** @type {Promise<Response | null> | null} */
let keepalivePending = null;
let lastKeepaliveAt = 0;
const KEEPALIVE_INTERVAL_MS = 45 * 1000;
const KEEPALIVE_MIN_GAP_MS = 30 * 1000;

/** @param {boolean} visible @param {boolean} animate */
function setExactSearchSectionVisible(visible, animate) {
  if (!DOM.exactSearchSection) return;
  if (!animate) DOM.exactSearchSection.style.transition = "none";
  DOM.exactSearchSection.classList.toggle("exact-section-hidden", !visible);
  // A visually collapsed control must not stay keyboard-reachable: otherwise a
  // hidden checkbox can silently change query semantics.
  DOM.exactSearchSection.inert = !visible;
  if (visible) DOM.exactSearchSection.removeAttribute("aria-hidden");
  else DOM.exactSearchSection.setAttribute("aria-hidden", "true");
  if (DOM.exactSearchToggle) DOM.exactSearchToggle.tabIndex = visible ? 0 : -1;
  if (!animate) {
    void DOM.exactSearchSection.offsetHeight;
    DOM.exactSearchSection.style.transition = "";
  }
}

/** @param {VoiceOfMLResultRecord} rec */
function buildRecordLink(rec) {
  const repo = rec.Repo || "";
  return HF_DATASET_BASE + "/" + repo + "/resolve/main/" + encodeRecordPath(buildRecordRelativePath(rec));
}

/** @param {VoiceOfMLResultRecord} rec */
function buildRecordPath(rec) {
  const repo = rec.Repo || "";
  return HF_DATASET_BASE + "/" + repo + "/blob/main/" + encodeRecordPath(buildRecordRelativePath(rec));
}

const readerAssetController = VoiceOfMLReaderAssets.create({
  bucketBase: API_BASE + "/api/reader-bucket-resource",
  buildRecordLink: record => buildRecordLink(record),
  getSearchViewKey: () => getSearchViewKey(),
  canWaitForPaint: () => !STATE.isMobile && STATE.leftSidebarOpen,
  resultsList: () => DOM.resultsList,
  isFirstViewReady: targetKey => STATE._loadedPage >= 1 && !STATE.isLoading && resultSnapshots.displayed?.key === targetKey
});

/** @param {boolean} [deferDecode] */
function loadReaderAssets(deferDecode) {
  const pending = readerAssetController.state.pending;
  const request = readerAssetController.loadReaderAssets(deferDecode);
  if (request !== pending) void request.then(() => {
    if (readerAssetController.state.assets !== refreshedReaderAssets) refreshResultReaderActions();
  });
  return request;
}
function loadReaderAssetsAfterFirstPaint() {
  return loadReaderAssets(readerAssetController.scheduling.state.delayUntilPaint);
}
/** @template {VoiceOfMLResultRecord} T @param {T} record @param {string} repo @param {string} relativePath @param {string} originalLink */
function applyReaderAsset(record, repo, relativePath, originalLink) {
  return readerAssetController.applyReaderAsset(record, repo, relativePath, originalLink);
}
/** @param {string} [repo] */
function getConvertedReaderRecords(repo) { return readerAssetController.getConvertedReaderRecords(repo); }

/** @param {PagesSearchRecord} rec */
function getRecordLink(rec) {
  return rec.Link || buildRecordLink(rec);
}

/** @param {VoiceOfMLResultRecord} rec */
function getReaderFolderUrl(rec) {
  if (!String(rec.Repo || "").split("/").pop()) return "";
  var sp = currentReaderSearchParams();
  var target = new URL("/search/", location.origin);
  target.hash = "#/" + (sp.toString() ? "?" + sp.toString() : "");
  return target.href;
}

const readerIntentWarming = VoiceOfMLReaderIntentWarming.create({
  apiBase: API_BASE, warmConnection: () => warmConnection()
});
const { cacheReaderMetadata, setup: setupReaderIntentWarming } = readerIntentWarming;

/** @param {PagesSearchRecord & {Link: string}} record */
function buildReaderSourceMetadata(record) {
  return {
    url: record.ReaderLink || record.Link, download: record.Link,
    title: record.File, filename: String(record.File || "") + (record.Extension ? "." + record.Extension : ""),
    extension: record.ReaderExtension || record.Extension, original_extension: record.Extension,
    repo: String(record.Repo || "").split("/").pop(), folder: record.Folder,
    chapter_manifest: record.ReaderChapterManifest || "", pdf_document: record.ReaderPdfDocument || "",
    ocr_manifest: record.ReaderOcrManifest || "", ocr_mode: record.ReaderOcrMode || "",
  };
}

/** @param {PagesSearchRecord} rec @param {string} [returnUrl] @param {boolean} [cacheMetadata] */
function getReaderLink(rec, returnUrl, cacheMetadata = true) {
  returnUrl = returnUrl || location.href;
  const readerRecord = Object.assign({}, rec, { Link: getRecordLink(rec), ReturnUrl: returnUrl, FolderUrl: getReaderFolderUrl(rec) });
  const readerUrl = VoiceOfMLReader.readerUrl(readerRecord, "/search/static/reader.html");
  if (cacheMetadata) try {
    const readerId = new URL(readerUrl, location.origin).searchParams.get("id");
    if (readerId) cacheReaderMetadata(readerId, buildReaderSourceMetadata(readerRecord), true);
  } catch (_) {}
  return readerUrl;
}

// Reader host owns overlay and return-position state. Effects resolve live host hooks.
const readerReturnPosition = VoiceOfMLReaderReturn.create({
  readView: () => {
    const restore = positionRestoration.current;
    return { hasContainer: !!DOM.resultsContainer, containerHeight: DOM.resultsContainer?.clientHeight || 0,
      resultCount: STATE.results.length, total: STATE.total, loading: STATE.isLoading, loadedPage: STATE._loadedPage,
      positionRestore: restore && { preview: restore.preview, key: restore.key }, routeRevision: routeRenderId };
  },
  hasResult: index => !!STATE.results[index], getViewKey: () => getSearchViewKey(),
  getTop: () => getResultScrollTop(), setTop: top => setResultScrollTop(top),
  ensureHeights: () => ensureHeightTree(), findIndex: top => findVirtualIndex(top),
  getOffset: index => getVirtualOffset(index), getTotalHeight: () => getVirtualTotalHeight(),
  invalidateWindow: () => { VSCROLL.renderStart = -1; VSCROLL.renderEnd = -1; },
  renderVisible: () => renderVisible(), updateTrack: () => updateScrollTrack(),
  handoffReady: saved => readerSearchHandoffReady(saved),
  restoreScroll: (rendered, top) => restoreReaderReturnScroll(rendered, top)
});
const readerHost = VoiceOfMLReaderHost.create({
  hashRoute: true, position: readerReturnPosition,
  createNavigation: options => VoiceOfMLReaderNavigation.createNavigation("/search/static/reader.html", options),
  buildParams: () => buildReaderSearchParams(),
  readQuery: () => DOM.searchInput ? DOM.searchInput.value : STATE.query,
  currentParams: () => currentReaderSearchParams(),
  getViewKey: () => getSearchViewKey(),
  // A pending first page may still be showing the previous query's rows.
  captureScroll: () => STATE._loadedPage && ownsDisplayedSearchResults() ? captureReaderReturnScroll() : null,
  restoreScroll: () => restoreReaderReturnScroll(), saveSnapshot: key => saveSearchViewSnapshot(key),
  snapshotChanged: (snapshot, key) => key === getSearchViewKey() &&
    resultSnapshots.changedSince(snapshot, key, STATE.results.length, STATE._loadedPage),
  restoreSnapshot: key => restoreSearchViewSnapshot(key, false),
  routeChanged: () => location.pathname !== appliedSearchPath || location.hash !== appliedRouteHash,
  applyRoute: preserve => ROUTER.apply(preserve),
  prepareSearch: () => prepareReaderSearch(),
  closeMobileSidebars: () => {
    if (STATE.isMobile && (STATE.leftSidebarOpen || STATE.rightSidebarOpen)) {
      STATE.leftSidebarOpen = false;
      STATE.rightSidebarOpen = false;
      updateSidebarVisibility();
      syncStateToURL();
    }
  },
  applyTheme: theme => { STATE.isDark = theme === "dark"; applyTheme(); writeSearchPreference("theme", theme); },
  navigate: url => navigateToReader(url), handleMessage: event => handleReaderMessage(event),
  syncFolder: url => syncReaderFolderFilter(url), normalizeReturn: url => normalizeReaderReturnUrl(url),
  openOverlay: (url, addHistory) => openReaderOverlay(url, addHistory),
  closeOverlay: (focus, scroll) => closeReaderOverlay(focus, scroll), reconcile: () => reconcileSearchDestination()
});
const readerNavigation = readerHost.navigation;
/** @param {string} rawUrl */
function syncReaderFolderFilter(rawUrl) {
  return readerHost.syncReaderFolderFilter(rawUrl);
}
function currentReaderSearchParams() {
  return readerHost.currentReaderSearchParams();
}
/** @param {string} rawUrl */
function normalizeReaderReturnUrl(rawUrl) {
  return readerHost.normalizeReaderReturnUrl(rawUrl);
}
function captureReaderReturnScroll() {
  return readerReturnPosition.capture();
}
/** @param {ReaderReturnPosition} saved */
function readerSearchHandoffReady(saved) {
  return readerReturnPosition.ready(saved);
}
function restoreReaderSearchHandoff() {
  readerReturnPosition.restoreHandoff(readerNavigation);
}
function restoreReaderReturnScroll(windowRendered = false, restoreTop = false) {
  readerReturnPosition.restore(windowRendered, restoreTop);
}
function closeReaderOverlay(restoreFocus = true, restoreScroll = true) {
  return readerHost.closeReaderOverlay(restoreFocus, restoreScroll);
}
/** @param {URL} url @param {boolean} [addHistory] */
function openReaderOverlay(url, addHistory = true) {
  readerHost.openReaderOverlay(url, addHistory);
}
function reconcileSearchDestination() {
  readerHost.reconcileSearchDestination();
}
/** @param {{voiceReaderOverlay?: boolean, readerUrl?: string} | null} state */
function restoreReaderOverlay(state) {
  readerHost.restoreReaderOverlay(state);
}
/** @param {ReaderHostMessage} event */
function handleReaderMessage(event) {
  readerHost.handleReaderMessage(event);
}
/** @param {string} rawUrl @param {string} [returnUrl] */
function navigateToReader(rawUrl, returnUrl, fromSidebar = false) {
  return readerHost.navigateToReader(rawUrl, returnUrl, fromSidebar);
}
function restoreReaderFromSession() {
  readerHost.restoreReaderFromSession();
}

/** @param {PagesSearchRecord} rec */
function isReadableRecord(rec) {
  if (String(rec && (rec.ReaderExtension || rec.Extension) || "").toLowerCase() === "docx" && !rec.ReaderLink) return false;
  return VoiceOfMLReader.capability(rec && (rec.ReaderExtension || rec.Extension)).article;
}

/** @param {PagesSearchRecord} rec */
function isDefaultReadableRecord(rec) {
  return VoiceOfMLReader.capability(rec && rec.Extension).article;
}

/** @param {PagesSearchRecord} rec */
function getRecordPath(rec) {
  return rec.Path || buildRecordPath(rec);
}

/** @param {string} filename @param {string} link */
function buildDownloadUrl(filename, link) {
  return API_BASE + "/api/download?file=" + encodeURIComponent(filename || "file") + "&link=" + encodeURIComponent(link || "");
}

/** @param {string} url */
function triggerDownload(url) {
  const iframe = document.createElement("iframe");
  iframe.src = url;
  iframe.style.display = "none";
  iframe.setAttribute("aria-hidden", "true");
  document.body.appendChild(iframe);
  setTimeout(() => iframe.remove(), 60000);
}

const downloadBatches = VoiceOfMLDownloadBatch.create({
  downloadFileDetailed: (filename, link, options) => downloadFileDetailed(filename, link, options),
  showToast,
  render: (batch, uncertain, actions, reset) => VoiceOfMLDownloadQueue.render(batch, uncertain, actions, reset),
});

const downloadController = VoiceOfMLDownloadController.createDownloadController({
  buildCheckUrl: link => API_BASE + "/api/download/check?link=" + encodeURIComponent(link || ""),
  buildDownloadUrl,
  triggerDownload: url => triggerDownload(url),
  onUncertain: downloadBatches.onUncertain,
  showToast,
  isSpeculativeAllowed: () => !document.hidden && navigator.onLine,
  isBatchActive: downloadBatches.isActive,
  timeout: DOWNLOAD_CHECK_TIMEOUT,
});
const { checkDownload, downloadFile, downloadFileDetailed } = downloadController;

function renderDownloadBatch() { downloadBatches.render(); }

function getSelectedFiles() {
  const files = Object.keys(selectedIndices).map(Number).flatMap(index => {
    if (resultSnapshots.cloneTask) materializeSnapshotRange(resultSnapshots.cloneTask, index, index + 1, true);
    const record = STATE.results[index];
    if (!record) return [];
    return [{ filename: record.File + (record.Extension ? "." + record.Extension : ""), link: getRecordLink(record) }];
  });
  if (resultSnapshots.cloneTask) applySnapshotCloneHeights(resultSnapshots.cloneTask);
  return files;
}

/** @param {SearchDownloadItem[]} items @param {boolean} [retry] */
function startDownloadBatch(items, retry = false) { downloadBatches.start(items, retry); }

function setupDownloadIntentWarming() {
  /** @param {Event} event */
  const warm = event => {
    if (document.hidden || !(event.target instanceof Element)) return;
    const target = event.target.closest('[data-action="download"], [data-download]');
    if (!target) return;
    const owner = target.closest('[data-link]');
    if (owner instanceof HTMLElement && owner.dataset.link) checkDownload(owner.dataset.link, true);
  };
  ["pointerover", "pointerdown", "focusin"].forEach(type => document.addEventListener(type, warm, { passive: true }));
}

/** @param {VoiceOfMLSidebarFile} file */
function getBrowserFileName(file) {
  var name = file && file.name ? String(file.name) : "file";
  var ext = file && file.ext ? String(file.ext) : "";
  if (!ext) return name;
  // Directory entries carry File and Extension separately. File may itself
  // end in the same suffix (e.g. "poster.jpg" + "jpg" => "poster.jpg.jpg").
  return name + "." + ext;
}

/** @param {string} repo @param {string} folderPath @param {PagesSidebarFile} file */
function getBrowserFileLink(repo, folderPath, file) {
  if (file && file.link) return file.link;
  if (!repo) return "";
  var fullName = getBrowserFileName(file);
  var relativePath = folderPath ? folderPath + "/" + fullName : fullName;
  return HF_DATASET_BASE + "/" + repo + "/resolve/main/" + relativePath.split("/").map(encodeURIComponent).join("/");
}

/** @param {string} url */
function openExternalWindow(url) {
  const popup = window.open(url, "_blank", "noopener,noreferrer");
  if (popup) popup.opener = null;
  return popup;
}

var EXT_FILTER_STORAGE_KEY = "voml_ext_filter:global";
const searchHistoryStore = VoiceOfMLSearchHistoryStore.create(() => sessionStorage);
/** @type {ReturnType<typeof VoiceOfMLSearchHistory.create> | undefined} */
let searchHistory;
function getSearchHistoryController() {
  return searchHistory || (searchHistory = VoiceOfMLSearchHistory.create({
    elements: () => ({ searchInput: DOM.searchInput, searchBox: DOM.searchBox,
      historyDropdown: DOM.historyDropdown, resultsContainer: DOM.resultsContainer }),
    store: searchHistoryStore, escapeHTML,
    recordHistory: () => STATE.recordHistory,
    isComposing: () => searchComposing,
    submitSearchQuery: (query, options) => submitSearchQuery(query, options)
  }));
}
/** @param {string[]} list */
function saveHistory(list) { searchHistoryStore.save(list); }

/** @param {string} path */
function rawFolderFilterPath(path) {
  return String(path).replace(/^@[^/]*\/?/, "");
}
/** @param {string[] | null | undefined} paths @returns {string[]} */
function rawFolderFilterPaths(paths) {
  return (paths || []).map(rawFolderFilterPath);
}
/** @param {string[] | null | undefined} paths @returns {string[]} */
function rawFolderSubtreePaths(paths) {
  return rawFolderFilterPaths(paths).filter(Boolean);
}
/** @param {string[]} selfs @param {string[]} subtrees */
function mergeFolderFilters(selfs, subtrees) {
  const selfSet = new Set(selfs || []);
  return (selfs || []).concat((subtrees || []).filter(function(path) {
    return !selfSet.has(path);
  }));
}

function loadStoredExtensionFilters() {
  try {
    var data = JSON.parse(sessionStorage.getItem(EXT_FILTER_STORAGE_KEY) || "{}");
    return Array.isArray(data.values) ? data.values.filter(Boolean) : [];
  } catch (e) {
    return [];
  }
}

function saveStoredExtensionFilters() {
  var values = (STATE.filterExtensions || []).filter(Boolean);
  try {
    if (!values.length) {
      sessionStorage.removeItem(EXT_FILTER_STORAGE_KEY);
    } else {
      sessionStorage.setItem(EXT_FILTER_STORAGE_KEY, JSON.stringify({ values: values }));
    }
  } catch (e) {}
}

/** @param {string} q */
function addHistoryItem(q) { getSearchHistoryController().addHistoryItem(q); }
function hideSearchHistory(restoreFocus = false) { getSearchHistoryController().hideSearchHistory(restoreFocus); }
function setupSearchHistory() { getSearchHistoryController().setupSearchHistory(); }

function updateSelectionUI() {
  if (!DOM.multiSelectToggle || !DOM.multiActionBar) return;
  var count = Object.keys(selectedIndices).length;
  DOM.multiSelectedCount.textContent = count > 0 ? (STATE.isMobile ? "" : ("已选" + count + "项")) : "";
  updateMobileSelectedCount(count);
  DOM.multiActionBar.style.display = DOM.multiSelectToggle.checked ? "" : "none";
  if (DOM.multiSelectToggle.checked) {
    document.body.classList.add("multiselect");
  } else {
    document.body.classList.remove("multiselect");
    selectedIndices = {};
    lastSelectedIndex = -1;
  }
  updateVisibleSelection();
}

/** @param {number} count */
function updateMobileSelectedCount(count) {
  if (!DOM.mobileSelectedCount) return;
  DOM.mobileSelectedCount.textContent = count > 0 ? "已选" + count : "";
  DOM.mobileSelectedCount.style.display = (STATE.isMobile && DOM.multiSelectToggle.checked && count > 0) ? "inline-block" : "none";
}

function updateVisibleSelection() {
  var cbs = DOM.resultsList.querySelectorAll(/** @type {string} */ (".result-checkbox"));
  for (var ci = 0; ci < cbs.length; ci++) {
    var checkbox = /** @type {HTMLInputElement} */ (cbs[ci]);
    var idx = parseInt(/** @type {string} */ (checkbox.dataset.index));
    checkbox.checked = !!selectedIndices[idx];
    var item = checkbox.closest(".result-item");
    if (item) item.classList.toggle("selected", !!selectedIndices[idx]);
  }
}

async function loadData() {
  const intent = searchIntentId, key = getSearchViewKey();
  try {
    const rawMetadata = await corpusWorkerRequest("load-corpus", { url: new URL(DATA_URL, document.baseURI).href }, WORKER_LOAD_TIMEOUT);
    // Legacy Worker protocol assumes this metadata shape without validating it.
    applyCorpusMetadata(/** @type {PagesCorpusMetadata} */ (rawMetadata));
    return true;
  } catch (e) {
    console.error("Data load failed:", e);
    if (e && typeof e === "object" && "code" in e && e.code === "PROTOCOL_MISMATCH" && intent === searchIntentId && key === getSearchViewKey()) showToast("本地搜索版本不匹配，请刷新页面");
    return false;
  }
}

/** @param {PagesCorpusMetadata} metadata */
function applyCorpusMetadata(metadata) {
  repoList = Array.isArray(metadata.repos) ? metadata.repos : [];
  extensionCounts = {};
  for (const item of metadata.extensions || []) extensionCounts[item.name] = item.count || 0;
  extensionList = (metadata.extensions || []).map(function(/** @type {VoiceOfMLFilterCount} */ item) { return item.name; });
  readerMetadata = metadata.reader || { available: false, count: 0, byRepo: {} };
}

/** @type {VoiceOfMLCorpusClient | undefined} */
var corpusClient;
function getCorpusClient() {
  return corpusClient ||= VoiceOfMLCorpusClient.create({
    protocol: WORKER_PROTOCOL_VERSION,
    requestTimeout: WORKER_REQUEST_TIMEOUT,
    loadTimeout: WORKER_LOAD_TIMEOUT,
    createWorker: () => window.Worker ? new Worker("/search/static/search/index-worker.js") : null,
    corpusURL: () => new URL(DATA_URL, document.baseURI).href,
  });
}

/** @param {string} type @param {Record<string, unknown>} [payload] @param {number} [timeoutMs] @param {AbortSignal | null} [signal] */
function corpusWorkerRequest(type, payload, timeoutMs, signal) {
  return getCorpusClient().request(type, payload, timeoutMs, signal);
}

/** @param {string} url */
function toMirrorURL(url) {
  if (!url) return url;
  try {
    var parsed = new URL(url, window.location.origin);
    if (parsed.hostname === "huggingface.co") parsed.hostname = MIRROR_HOST;
    return parsed.toString();
  } catch (e) {
    return url;
  }
}

/** @param {string} link */
function getCopyableLink(link) {
  return STATE.useMirrorLinks ? toMirrorURL(link) : link;
}

/** @param {PagesSearchParams} params */
async function doSearchLocal(params) {
  const workerParams = Object.assign({}, params);
  delete workerParams.signal;
  const rawData = await corpusWorkerRequest("local-search", workerParams, WORKER_REQUEST_TIMEOUT, params.signal);
  // Legacy Worker protocol assumes page fields but permits arbitrary record values.
  const data = /** @type {PagesCorpusPage} */ (rawData);
  return cloneSearchData({
    results: data.records || [],
    total: data.total || 0,
    page: data.page,
    page_size: data.pageSize,
    generation: data.snapshot_generation,
    anchor_index: data.anchor_index,
  });
}

/** @param {unknown} data @param {number} expectedPage @param {number} expectedPageSize */
function isValidSearchResponse(data, expectedPage, expectedPageSize) {
  return VoiceOfMLSearchValidation.isValidSearchResponse(data, expectedPage, expectedPageSize);
}

/** @type {VoiceOfMLSearchTransport | undefined} */
var searchTransport;
function getSearchTransport() {
  return searchTransport ||= VoiceOfMLSearchTransport.create({
    fetch: (url, options) => fetch(url, options),
    validate: (data, page, size) => isValidSearchResponse(data, page, size),
  });
}

/** @param {string} cacheKey @param {string} url @param {VoiceOfMLSearchRequestBody} body @param {AbortSignal | null | undefined} signal @param {number} timeoutMs */
function fetchSearchPage(cacheKey, url, body, signal, timeoutMs) {
  // The transport performs the existing page check; this assertion also assumes its legacy field contract.
  return /** @type {Promise<VoiceOfMLSearchWindowPageData>} */ (getSearchTransport().fetchPage(cacheKey, url, body, signal, timeoutMs));
}

function expireSearchRequests() {
  getSearchTransport().expire();
  getCorpusClient().expireRequests();
}

/** @param {unknown} error */
function noteSearchApiFailure(error) {
  if (!error || (typeof error !== "object" && typeof error !== "function")) return;
  if ("name" in error && error.name === "AbortError" || "apiFailureNoted" in error && error.apiFailureNoted) return;
  Object.assign(error, {apiFailureNoted: true});
  noteApiFailure();
}

/** @param {PagesSearchParams} params @param {boolean | undefined} append @param {number} requestId */
async function doSearchAPI(params, append, requestId) {
  const key = getSearchViewKey();
  const current = () => requestId === searchRequestId && !params.signal?.aborted &&
    ownsAppliedSearchRoute() && key === getSearchViewKey();
  if (!current()) return false;
  const cached = append && STATE._pageCache[params.page];
  if (cached) {
    return applySearchPage({ page: params.page, results: cached, total: STATE.total }, true);
  }
  const base = getSearchApiBase();
  const body = buildSearchApiBody(params, undefined, true);
  const cacheKey = base + "|" + stableSearchStringify(body);
  let data = getCachedSearchResponse(cacheKey);
  if (!data) {
    const requestPage = () => {
      const opening = append ? null : takeStartupSearchPage(cacheKey, params.signal);
      return opening || fetchSearchPage(cacheKey, base, body, params.signal, append ? APPEND_REQUEST_TIMEOUT : 10000);
    };
    try {
      data = await requestPage();
      if (!current()) return false;
      noteApiSuccess();
      setCachedSearchResponse(cacheKey, data, append);
    } catch (error) {
      if (!current()) return false;
      noteSearchApiFailure(error);
      throw error;
    }
  }
  if (!current()) return false;
  return applySearchPage(data, append);
}

/** @param {number} page @param {(VoiceOfMLResultRecord | null | undefined)[]} [results] */
function appendSearchResults(page, results = STATE._pageCache[page]) {
  if (!results) return false;
  const metadata = getSearchPageMetadata(results?.[0]);
  if (!checkSearchPageAppend({ ...metadata, results, total: metadata?.total ?? STATE.total })) return false;
  if (!STATE._resultBackend) STATE._resultBackend = "api";
  for (const record of results) STATE.results.push(record);
  extendSearchSnapshotBudget(STATE.results, results);
  delete STATE._pageCache[page];
  STATE._loadedPage = page;
  STATE.hasMore = STATE.results.length < STATE.total;
  return true;
}

function deferSearchAppend() {
  if (!VSCROLL.isDraggingThumb) return false;
  STATE._deferredAppendWhileDragging = true;
  STATE._pendingPage = 0;
  STATE.isLoading = false;
  return true;
}

// Network, cached and Worker pages share the same state transition.
/** @param {{results: unknown[], total: number, generation?: string | undefined}} data */
function checkSearchPageAppend(data) {
  const expected = getSearchPageMetadata(STATE.results[0]);
  const generation = data.generation ?? getSearchPageMetadata(data.results?.[0])?.generation;
  // Static initial pages may have no comparable generation. Reacquire the
  // anchor's window before appending; an unchanged total cannot prove identity.
  if (!expected?.unverifiedInitial && data.total === STATE.total && (!expected?.generation || generation === expected.generation)) return true;
  recoverSearchPageAnchor();
  return false;
}

function recoverSearchPageAnchor() {
  const key = getSearchViewKey(), scroll = captureReaderReturnScroll();
  if (!scroll) return;
  const record = STATE.results[scroll.index] || STATE.results[0];
  const position = { version: 1, key, index: scroll.index, offset: scroll.offset,
    anchorId: getResultStableId(record), loadedPage: STATE._loadedPage, savedAt: Date.now() };
  const returnTarget = getReturnPositionTarget(key);
  // A prefetched initial continuation reaches this guard before the ordinary
  // append assigns its API backend; keep recovery on that same backend.
  const backend = STATE._resultBackend || "api";
  searchResponseStore.cache.clear();
  resultSnapshots.remove(key);
  STATE._pageCache = {};
  tryRestoreSearchPosition(key, { position, viewport: null, backend });
  if (returnTarget) setReturnPositionTarget(returnTarget);
}

/** @param {{results: unknown[], total: number, page: number, page_size?: number, generation?: string | undefined}} data @param {boolean | undefined} append */
function applySearchPage(data, append) {
  if (!ownsAppliedSearchRoute()) return false;
  if (append && (!ownsDisplayedSearchResults() || !checkSearchPageAppend(data))) return false;
  rememberSearchPageMetadata(data);
  STATE.total = data.total;
  // Legacy renderer consumes these records without field validation; preserve the array and values.
  const records = /** @type {(PagesSearchRecord | null | undefined)[]} */ (data.results);
  if (append) {
    STATE._pageCache[data.page] = records;
    if (deferSearchAppend()) return false;
    appendSearchResults(data.page);
  } else {
    STATE.results = records;
    STATE._loadedPage = 1;
    STATE._pageCache = {};
    STATE.hasMore = STATE.results.length < STATE.total;
  }
  return true;
}

function consumeCachedAppendPage() {
  if (!ownsDisplayedSearchResults() || !STATE._pageCache[STATE.page]) return false;
  if (!appendSearchResults(STATE.page)) return false;
  STATE.page = STATE._loadedPage;
  STATE._pendingPage = 0;
  STATE.isLoading = false;
  refreshVirtualAfterAppend();
  updateStatusBar();
  updateLoadInfo();
  syncStateToURL();
  prefetchNextPage();
  finishPagingAttempt(true);
  return true;
}

function cancelSearchPrefetch() {
  const previous = searchPrefetchAbortController;
  searchPrefetchAbortController = null;
  cancelPendingSearchCacheWrites();
  previous?.cacheWaits?.forEach(wait => wait.controller.abort());
  previous?.abort();
}

function cancelActiveSearch() {
  const id = ++searchId;
  searchRequestId++;
  const previous = searchAbortController;
  searchAbortController = new AbortController();
  cancelSearchPrefetch();
  previous?.abort();
  return id === searchId;
}

/** @type {ReturnType<typeof VoiceOfMLSearchPrefetch.create> | undefined} */
var searchPagePrefetch;
/** @param {string} base @param {VoiceOfMLSearchRequestBody} template */
function prefetchSearchPages(base, template) {
  const prefetch = searchPagePrefetch ||= VoiceOfMLSearchPrefetch.create({
    readView: () => ({ key: getSearchViewKey(), loadedPage: STATE._loadedPage,
      total: STATE.total, pageSize: STATE.pageSize,
      generation: getSearchPageMetadata(STATE.results[0])?.generation,
      inactive: document.hidden || !navigator.onLine }),
    // API and local groups share the cancellation slot but carry different promise results.
    getGroup: () => /** @type {VoiceOfMLSearchPrefetchGroup | null} */ (searchPrefetchAbortController),
    setGroup: controller => { searchPrefetchAbortController = controller; },
    hasPage: page => !!STATE._pageCache[page],
    stringify: body => stableSearchStringify(body),
    getCached: key => getCachedSearchResponse(key),
    evictCached: key => { searchResponseStore.cache.delete(key); },
    readRecent: (key, page, expected, delay, signal) => readRecentSearchPage(key, page,
      {...expected, query: {...expected.query, resultBackend: "api"}}, delay, signal),
    fetchPage: (key, url, body, signal) => fetchSearchPage(key, url, body, signal, APPEND_REQUEST_TIMEOUT),
    validate: (...args) => validatePositionWindowPage(...args),
    acceptPage: (page, data) => {
      noteApiSuccess();
      rememberSearchPageMetadata(data);
      // The legacy page cache preserves raw result values and array identity.
      if (page > STATE._loadedPage) STATE._pageCache[page] = /** @type {(PagesSearchRecord | null | undefined)[]} */ (data.results);
    },
    scheduleReady: page => scheduleBottomLoad(0, page),
    writeCached: (key, data) => setCachedSearchResponse(key, data, true),
    onFailure: error => {
      // Generation changes still indicate a healthy API response. Other
      // speculative failures must not block foreground page requests.
      if (error.message === "RESTORE_PAGE_CHANGED") noteApiSuccess();
    },
  });
  return prefetch.prefetch(base, template);
}

function prefetchNextPage() {
  if (!ownsDisplayedSearchResults()) return Promise.resolve();
  if (resultWindows.current) {
    resultWindows.prefetchAfter(findVirtualIndex(getResultScrollTop()));
    return;
  }
  if (!STATE._loadedPage) return Promise.resolve();
  if (STATE._resultBackend === "local") return prefetchLocalSearchPage();
  if (!apiAvailable) return Promise.resolve();
  if (STATE.useLocalMode && STATE.dataLoaded && STATE._resultBackend !== "api") return Promise.resolve();
  return prefetchSearchPages(getSearchApiBase(), buildCurrentSearchBody(1));
}

function prefetchLocalSearchPage() {
  if (!STATE.hasMore || document.hidden || readerHost.overlay) return Promise.resolve();
  const key = getSearchViewKey();
  const controller = getPrefetchGroup();
  const page = STATE._loadedPage + 1;
  if (controller.active.has(page)) return controller.active.get(page);
  if (STATE._pageCache[page] || controller.active.size || controller.attempted.has(page)) return Promise.resolve();
  controller.attempted.clear();
  controller.attempted.add(page);
  const current = () => searchPrefetchAbortController === controller && !controller.signal.aborted
    && STATE._resultBackend === "local" && key === getSearchViewKey();
  const task = (async () => {
    const data = await doSearchLocal({ ...buildLocalSearchParams(page), signal: controller.signal });
    if (!current()) throw new DOMException("Cancelled", "AbortError");
    const metadata = getSearchPageMetadata(STATE.results[0]);
    const expected = metadata?.generation ? { generation: metadata.generation, total: STATE.total,
      query: { pageSize: STATE.pageSize } } : null;
    validatePositionWindowPage(data, page, STATE.pageSize, null);
    if (expected && (data.generation !== expected.generation || data.total !== expected.total)) return data;
    rememberSearchPageMetadata(data);
    if (page > STATE._loadedPage) {
      // Worker page validation does not validate the legacy record fields.
      STATE._pageCache[page] = /** @type {(PagesSearchRecord | null | undefined)[]} */ (data.results);
      scheduleBottomLoad(0, page);
    }
    return data;
  })();
  controller.active.set(page, task);
  const release = () => {
    controller.active.delete(page);
    if (current() && STATE._loadedPage >= page) prefetchLocalSearchPage();
  };
  task.then(release, release);
  return task;

  function getPrefetchGroup() {
    const groupKey = "local|" + key;
    let group = searchPrefetchAbortController;
    if (!group || group.signal.aborted || group.groupKey !== groupKey) {
      group?.abort();
      group = /** @type {PagesPrefetchGroup} */ (new AbortController());
      group.groupKey = groupKey;
      group.active = new Map();
      group.attempted = new Set();
      searchPrefetchAbortController = group;
    }
    return group;
  }
}

/** @type {number | null} */
let localDataLoadTimer = null;
/** @type {number | null} */
let localDataIdleCallback = null;
function scheduleBackgroundLocalDataLoad() {
  if (localDataLoadTimer !== null) clearTimeout(localDataLoadTimer);
  if (localDataIdleCallback !== null) window.cancelIdleCallback(localDataIdleCallback);
  localDataLoadTimer = null;
  localDataIdleCallback = null;
  // Only speculative warming is gated. A search that needs the corpus still
  // loads it on demand, including through the existing offline cache path.
  const canWarm = () => {
    const connection = navigator.connection;
    return !STATE.dataLoaded && !connection?.saveData &&
      connection?.effectiveType !== "slow-2g" && connection?.effectiveType !== "2g";
  };
  if (!canWarm()) return;
  localDataLoadTimer = setTimeout(function() {
    localDataLoadTimer = null;
    if (!canWarm()) return;
    const start = function() {
      localDataIdleCallback = null;
      localDataLoadTimer = null;
      if (canWarm()) ensureLocalDataLoaded(false, true);
    };
    if (typeof window.requestIdleCallback === "function") {
      localDataIdleCallback = window.requestIdleCallback(start, { timeout: 2500 });
    } else {
      localDataLoadTimer = setTimeout(start, 1000);
    }
  }, 100);
}

const catalog = VoiceOfMLCatalogClient.create({
  apiBase: API_BASE, apiAvailable: () => apiAvailable,
  fetchJSON: (url, timeout, requireOK) => fetchJsonWithTimeout(url, timeout, requireOK),
  noteApiSuccess: () => noteApiSuccess(), noteApiFailure: () => noteApiFailure(),
  // Worker output is passed through as before; this is not runtime shape validation.
  localWorker: (repo, path) => /** @type {Promise<VoiceOfMLSidebarEntries>} */ (corpusWorkerRequest("folder-contents", { repo, path }, WORKER_REQUEST_TIMEOUT)),
});
const { folderContentsCache, browserApiPending } = catalog;
function fetchRepos() { return catalog.fetchRepos(); }
/** @param {string | null} repo */
function fetchExtensions(repo) { return catalog.fetchExtensions(repo); }
/** @param {string | null} repo @param {string | null} [cacheKey] */
/** @param {string | null} repo @param {string} path */
function fetchFolderContents(repo, path) { return catalog.fetchFolderContents(repo, path); }
/** @param {string | null} repo */
function loadSidebarInitial(repo) { return catalog.loadSidebarInitial(repo); }
/** @param {string | null} repo @param {string} path */
function getFolderContents(repo, path) { return catalog.getFolderContents(repo, path); }
/** @type {VoiceOfMLSidebarScrollController | undefined} */
let sidebarScroll;
function getSidebarScroll() {
  return sidebarScroll || (sidebarScroll = VoiceOfMLSidebarScroll.create({
    content: () => DOM.sidebarContent, storageKey: "vomebook-search-sidebar-scroll-v1"
  }));
}

/** @param {string} url @param {number} timeoutMs @param {boolean} [requireOK] */
async function fetchJsonWithTimeout(url, timeoutMs, requireOK = false) {
  var controller = new AbortController();
  var timeoutId = setTimeout(function() { controller.abort(); }, timeoutMs);
  try {
    var resp = await fetch(url, { signal: controller.signal });
    if (!resp.ok) {
      if (requireOK) throw new Error("HTTP " + resp.status);
      return null;
    }
    return await resp.json();
  } finally {
    clearTimeout(timeoutId);
  }
}

/** @param {string} url @param {number} timeoutMs */
async function fetchWithTimeout(url, timeoutMs) {
  var controller = new AbortController();
  var timeoutId = setTimeout(function() { controller.abort(); }, timeoutMs);
  try {
    return await fetch(url, { signal: controller.signal });
  } finally {
    clearTimeout(timeoutId);
  }
}

/** @param {boolean} [force] */
function warmConnection(force) {
  if (force === undefined) force = false;
  if (document.hidden || !navigator.onLine || keepalivePending) return keepalivePending;
  var now = Date.now();
  if (!force && now - lastKeepaliveAt < KEEPALIVE_MIN_GAP_MS) return null;
  lastKeepaliveAt = now;
  if (!apiAvailable) return null;
  keepalivePending = fetchWithTimeout(API_BASE + "/api/ping", 12000).catch(function() { return null; }).finally(function() {
    keepalivePending = null;
  });
  return keepalivePending;
}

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
  DOM.headerLogo.setAttribute('aria-label', '马列之声主页');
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

let routeInitialized = false;
// Keep track of the last hash reflected in STATE, including normal state-driven
// replaceState updates, so a pending hashchange is not mistaken for that state.
let appliedRouteHash = window.location.hash;
let appliedSearchPath = window.location.pathname;

function updateSidebarExpandButton() {
  if (!DOM.sidebarExpandBtn || !DOM.leftSidebar) return;
  const expanded = DOM.leftSidebar.classList.contains("expanded-wide");
  const visible = !STATE.isMobile;
  DOM.sidebarExpandBtn.style.display = visible ? "" : "none";
  DOM.sidebarExpandBtn.classList.toggle("expanded", expanded);
  DOM.sidebarExpandBtn.setAttribute("aria-label", expanded ? "收起侧边栏" : "展开侧边栏");
  DOM.sidebarExpandBtn.title = expanded ? "收起侧边栏" : "展开侧边栏";
}

function updateSidebarHeader() {
  if (!DOM.sidebarTitle) return;
  DOM.sidebarTitle.textContent = "文件查看";
  updateSidebarExpandButton();
}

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
    updateSidebarVisibility();
  }
  updateSidebarHeader();
  syncStateToURL();
  return renderSidebar(++browserRenderId);
}

function closeLeftSidebar() { getShell().closeLeftSidebar(); }
function closeRightSidebar() { getShell().closeRightSidebar(); }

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
      DOM.headerTitle.textContent = "马列之声";
      DOM.searchInput.placeholder = "搜索 马列之声 数据仓库...";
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
/** @type {ReturnType<typeof VoiceOfMLRouter.create> | undefined} */
let routeNavigation;
function getRouteNavigation() {
  return routeNavigation || (routeNavigation = VoiceOfMLRouter.create({
    readState: readRouteState, buildParams: options => buildSearchURLParams(options),
    readerOpen: () => !!readerHost.overlay,
    currentURL: () => window.location.hash,
    replaceURL: url => history.replaceState(history.state, "", url),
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
// Search routes and local viewer navigation own independent render tokens, so
// browsing repositories never orphans an unfinished search/filter render.
let apiAvailable = true;
let apiFailureCount = 0;
/** @type {number | null} */
let apiProbeTimer = null;
let apiProbeInFlight = false;
const API_FAILURE_THRESHOLD = 3;
const API_RECOVERY_DELAY = 30000;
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


function noteApiSuccess() {
  apiFailureCount = 0;
  apiAvailable = true;
  if (apiProbeTimer) {
    clearTimeout(apiProbeTimer);
    apiProbeTimer = null;
  }
}

function scheduleApiProbe() {
  if (apiProbeTimer || apiProbeInFlight) return;
  apiProbeTimer = setTimeout(async function() {
    apiProbeTimer = null;
    apiProbeInFlight = true;
    let recovered = false;
    try {
      const response = await fetchWithTimeout(API_BASE + "/api/repos", 4000);
      if (!response.ok) throw new Error("HTTP " + response.status);
      noteApiSuccess();
      recovered = true;
    } catch (e) {
      apiAvailable = false;
    } finally {
      apiProbeInFlight = false;
      if (!recovered) scheduleApiProbe();
    }
  }, API_RECOVERY_DELAY);
}

function noteApiFailure() {
  apiFailureCount++;
  if (apiFailureCount >= API_FAILURE_THRESHOLD) {
    apiAvailable = false;
    scheduleApiProbe();
  }
}

async function updateRandomTxtVisibility() {
  return getRandomDiscovery().updateRandomTxtVisibility();
}

/** @param {unknown} value */
function stableSearchStringify(value) {
  return VoiceOfMLSearchCanonical.stableStringify(value, () => stableSearchStringify);
}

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
const positionStorage = VoiceOfMLPositionStorage.create();
const positionPersistence = VoiceOfMLSearchPositions.create({
  storage: positionStorage, cloneResult: record => cloneSearchResult(record),
  metadata: record => searchPageMetadata.get(/** @type {object} */ (record))
});
const resultWindows = VoiceOfMLResultWindowLoader.create({
  currentKey: getSearchViewKey, results: () => STATE.results,
  isRestoring: () => !!positionRestoration.current,
  isPreview: () => !!positionRestoration.current?.preview,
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

function returnToSavedPosition() {
  const position = getReturnPositionTarget();
  if (!position) return false;
  // A queued filter must not restart the search while Return is waiting for I/O.
  searchInputController?.cancelPending(true);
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

let measuredHeightRevision = 0;
const resultRowRecords = new WeakMap();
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
function presentResultWindowPage({page, indices, pageSize, preview}) {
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
  readerReturnPosition.setScroll(restoreScroll && snapshot.scroll ? /** @type {ReaderReturnPosition} */ (Object.assign({}, snapshot.scroll, { route: location.href, viewKey: key })) : null);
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
      // Default local browsing needs the corpus for every filter, so start its
      // Worker and payload immediately instead of waiting for an idle callback
      // that can be postponed until after the visitor already changed a filter.
      warmStartupSearchWorker();
      ensureLocalDataLoaded(false, true);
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

/** @param {string} query @param {{restore?: boolean, record?: boolean, refreshHistory?: boolean, clearResults?: boolean, blur?: boolean, updateInput?: boolean}} [options] */
function submitSearchQuery(query, { restore = false, record = false, refreshHistory = false, clearResults = false, blur = false, updateInput = restore } = {}) {
  if (Array.from(query).length > 256) {
    showToast("搜索内容不能超过 256 个字符");
    return;
  }
  applySubmittedQuery(query, { updateInput, clearResults, record, refreshHistory });
  // Publish the current route before the request settles. Reader return URLs
  // and browser session recovery must not capture the previous query.
  syncStateToURL();
  const result = doSearch(false, false, restore);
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

/** @param {number} [count] */
function renderResultsSkeleton(count) {
  count = count || 8;
  var html = "";
  for (var i = 0; i < count; i++) {
    html += '<div class="result-skeleton-item" aria-hidden="true">' +
      '<div class="result-skeleton-icon skeleton-shimmer"></div>' +
      '<div class="result-skeleton-info">' +
        '<div class="result-skeleton-line title skeleton-shimmer"></div>' +
        '<div class="result-skeleton-line path skeleton-shimmer"></div>' +
        '<div class="result-skeleton-line meta skeleton-shimmer"></div>' +
      '</div>' +
      '<div class="result-skeleton-actions">' +
        '<div class="result-skeleton-btn skeleton-shimmer"></div>' +
        '<div class="result-skeleton-btn skeleton-shimmer"></div>' +
        '<div class="result-skeleton-btn skeleton-shimmer short"></div>' +
      '</div>' +
    '</div>';
  }
  DOM.resultsList.innerHTML = html;
}

function clearResultsSkeleton() {
  DOM.resultsList.querySelectorAll(".result-skeleton-item").forEach((row) => row.remove());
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

/** @param {boolean} [append] @param {boolean} [fromStart] @param {boolean} [restorePosition] @param {boolean} [allowFallback] */
function doSearch(append, fromStart = false, restorePosition = false, allowFallback = true) {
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
  getSearchExecution().execute(params, append, id, intent, allowFallback);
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
    searchAPI: (params, append, requestId) => doSearchAPI(params, append, requestId),
    retry: (append, allowFallback) => doSearch(append, false, false, allowFallback),
    applyPage: (data, append) => applySearchPage(data, append),
    clearUnavailableResults: () => clearUnavailableSearchResults(),
    renderUnavailable: waiting => renderSearchBackendUnavailable(waiting),
    renderPage: append => renderSearchPage(append), visualLoading: value => setSearchVisualLoading(value),
    prefetch: () => prefetchNextPage(), warmConnection: () => warmConnection(), syncURL: () => syncStateToURL(),
    notify: message => showToast(message), updateStatus: () => updateStatusBar(),
    finishPaging: (ok, error) => finishPagingAttempt(ok, error), updatePaging: () => updatePagingStatus(),
  });
}

/** @param {boolean} [append] */
function renderSearchPage(append) {
  DOM.resultsList.querySelectorAll(".search-backend-status").forEach(element => element.remove());
  if (append) {
    refreshVirtualAfterAppend();
  } else {
    DOM.resultsContainer.scrollTop = 0;
    resetVirtualScrollState();
    clearResultsSkeleton();
    if (STATE.results.length === 0) {
      DOM.resultsList.innerHTML = "";
      DOM.emptyState.style.display = "flex";
      DOM.emptyDesc.textContent = STATE.query
        ? '没有找到与 "' + STATE.query + '" 相关的结果'
        : "暂无数据";
    } else {
      DOM.emptyState.style.display = "none";
      renderResults(true);
    }
  }
  updateStatusBar();
  updateLoadInfo();
}

function renderResults(animate = false) {
  if (!positionRestoration.current && STATE._loadedPage >= 1) rememberDisplayedSearchView();
  activateSearchView();
  redrawResults(animate);
}

// Presentation changes must not assign the pending search key to existing rows.
function redrawResults(animate = false) {
  pendingResultEntrance = false;
  clearResultsSkeleton();
  if (STATE.results.length === 0) {
    DOM.resultsList.innerHTML = "";
    resetVirtualScrollState();
    DOM.emptyState.style.display = "flex";
    DOM.emptyDesc.textContent = STATE.query
      ? '没有找到与 "' + STATE.query + '" 相关的结果'
      : "暂无数据";
    return;
  }
  DOM.emptyState.style.display = "none";
  ensureResultTemplateCache();
  ensureVirtualHeights(STATE.results.length);
  VSCROLL.renderStart = 0;
  VSCROLL.renderEnd = 0;
  pendingResultEntrance = animate;
  if (readerReturnPosition.scroll && !readerHost.overlay) {
    setResultScrollTop(getVirtualOffset(readerReturnPosition.scroll.index) + readerReturnPosition.scroll.offset, true);
    restoreReaderReturnScroll(true);
  } else renderVisible();
}

function animateVisibleResultRows() {
  let order = 0;
  DOM.resultsList.querySelectorAll(".result-item[data-index]").forEach(function(element) {
    const row = /** @type {HTMLElement} */ (element);
    if (Number(row.dataset.index) >= 30) return;
    row.style.setProperty("--result-enter-delay", (order * 3) + "ms");
    row.classList.add("result-enter");
    row.addEventListener("animationend", function() {
      row.classList.remove("result-enter");
      row.style.removeProperty("--result-enter-delay");
    }, { once: true });
    order += 1;
  });
}

/** @type {ReturnType<typeof VoiceOfMLResultRows.create> | null} */
let resultRows = null;
function getResultRows() {
  if (!resultRows) resultRows = VoiceOfMLResultRows.create({
    readView: () => ({ query: STATE.query, searchFolders: STATE.searchFolders, mode: STATE.mode }),
    escapeHTML: value => escapeHTML(value), highlightText: (text, query) => highlightText(text, query),
    getFileIconType: ext => getFileIconType(ext), formatSize: size => formatSize(size),
    getRecordLink: record => getRecordLink(record), getCopyableLink: link => getCopyableLink(link),
    getRecordPath: record => getRecordPath(record), getPreviewLink: path => getCopyableLink(path), icons: ICONS,
    readerAction(rec, recordLink) {
      const action = getResultReaderAction(rec, recordLink);
      return { url: getResultReaderLink(action), label: action.label };
    },
    templates: VSCROLL.templateCache,
    contentVersion: () => VSCROLL.contentVersion,
    placeholder: index => createResultWindowPlaceholder(index),
    bindRecord: (row, record) => {
      resultRowRecords.set(row, record);
      row.dataset.readerReturnKey = getResultStableId(record);
    },
  });
  return resultRows;
}

/** @type {ReaderAssetMap | null} */
let refreshedReaderAssets = null;
/** @param {PagesSearchRecord} original @param {string} link @param {string} extension @param {ReaderAssetMap | null} assets */
function resultReaderRecord(original, link, extension, assets) {
  if (assets === null) return original;
  const record = { ...original, DownloadLink: link };
  delete record.ReaderLink;
  delete record.ReaderExtension;
  delete record.ReaderChapterManifest;
  delete record.ReaderOcrManifest;
  delete record.ReaderOcrMode;
  delete record.ReaderPdfDocument;
  const asset = assets[`${original.Repo || ""}\0${buildRecordRelativePath(original)}`];
  return Object.assign(record, VoiceOfMLReader.assetFields(asset, API_BASE + "/api/reader-bucket-resource", extension));
}

/** @param {PagesSearchRecord} candidate @param {string} link @param {boolean} native */
function selectResultReaderRecord(candidate, link, native) {
  if (candidate.ReaderLink && candidate.ReaderLink !== link && isReadableRecord(candidate)) return candidate;
  if (!native) return null;
  if (!candidate.ReaderLink && !candidate.ReaderExtension) return candidate;
  const record = { ...candidate, DownloadLink: link };
  delete record.ReaderLink;
  delete record.ReaderExtension;
  delete record.ReaderChapterManifest;
  delete record.ReaderPdfDocument;
  return record;
}

/** @param {PagesSearchRecord} record @param {boolean} pending */
function resultReaderLabel(record, pending) {
  const mode = pending ? getFileIconType(record.Extension) : VoiceOfMLReader.capability(record.ReaderExtension || record.Extension).mode;
  return ["audio", "video", "swf"].includes(String(mode)) ? "在线播放" : "在线阅读";
}

/** @param {PagesSearchRecord} original @param {string} [link] @param {ReaderAssetMap | null} [assets] */
function getResultReaderAction(original, link = getRecordLink(original), assets = readerAssetController.state.assets) {
  const extension = String(original.Extension || "").toLowerCase();
  const listed = ORDERED_EXTENSIONS.includes(extension);
  // A TIFF original is not displayable by the Reader's browser image element.
  const native = listed && !["tif", "tiff"].includes(extension) && isDefaultReadableRecord(original);
  const record = selectResultReaderRecord(resultReaderRecord(original, link, extension, assets), link, native);
  if (record) return { record, label: resultReaderLabel(record, false), pending: false };
  // Keep the initial button until the catalog loads successfully.
  if (listed && assets === null) return { record: original, label: resultReaderLabel(original, true), pending: true };
  return { record: null, label: "", pending: false };
}

/** @param {ReturnType<typeof getResultReaderAction>} action @param {boolean} [cacheMetadata] */
function getResultReaderLink({record, pending}, cacheMetadata = false) {
  if (!record) return "";
  if (!pending) return getReaderLink(record, undefined, cacheMetadata);
  // The Reader resolves this ID before choosing the source and format.
  const ext = String(record.Extension);
  const title = `${record.File ?? ""}.${ext}`;
  const params = new URLSearchParams({id: VoiceOfMLReader.shortSourceId(getRecordLink(record)), title, ext});
  return "/search/static/reader.html?" + params;
}

/** @param {HTMLElement} row @param {PagesSearchRecord} record @param {HTMLElement | null} button @param {ReturnType<typeof getResultReaderAction>} action */
function syncResultReaderButton(row, record, button, action) {
  if (!action.record) {
    if (!button) return;
    const focused = document.activeElement === button;
    button.remove();
    if (focused) row.focus({ preventScroll: true });
    return;
  }
  if (!button) {
    button = document.createElement("button");
    button.className = "result-action-btn";
    button.dataset.action = "read";
    row.querySelector(".result-actions")?.appendChild(button);
  }
  const url = getResultReaderLink(action);
  if (button.dataset.readerUrl !== url) button.dataset.readerUrl = url;
  if (button.textContent !== action.label) button.textContent = action.label;
  const ariaLabel = action.label + '：' + record.File + (record.Extension ? '.' + record.Extension : '');
  if (button.getAttribute('aria-label') !== ariaLabel) button.setAttribute('aria-label', ariaLabel);
}

/** @param {Map<number, HTMLElement>} rows @param {(index: number, record: PagesSearchRecord) => void} invalidateHeight */
function invalidateOffscreenReaderActionHeights(rows, invalidateHeight) {
  // Measured rows can outlive the template cache. Compare catalog snapshots,
  // retaining the old heights as anchor estimates until the next render.
  for (const key of Object.keys(VSCROLL.measuredRowKeys)) {
    const index = Number(key), record = STATE.results[index];
    if (!record || rows.has(index) || !VSCROLL.measuredRowKeys[index]) continue;
    if (getResultReaderAction(record, undefined, refreshedReaderAssets).label !== getResultReaderAction(record).label)
      invalidateHeight(index, record);
  }
}

function refreshResultReaderActions() {
  const visible = new Map(Array.from(/** @type {NodeListOf<HTMLElement>} */ (DOM.resultsList.querySelectorAll(".result-item[data-index]")),
    row => [Number(row.dataset.index), row]));
  // Templates retain the actual old button even when their row is offscreen.
  /** @type {Map<number, HTMLElement>} */
  const rows = new Map(VSCROLL.templateCache);
  for (const [index, row] of visible) rows.set(index, row);
  let layoutChanged = false, heightsInvalidated = false;
  /** @param {number} index @param {PagesSearchRecord} record */
  const invalidateHeight = (index, record) => {
    VSCROLL.measuredRowKeys[index] = null;
    VSCROLL.heightCache.delete(getResultStableId(record));
    heightsInvalidated = true;
    if (visible.has(index)) layoutChanged = true;
  };
  for (const [index, row] of rows) {
    const record = STATE.results[index];
    if (!record) continue;
    const action = getResultReaderAction(record);
    const button = /** @type {HTMLElement | null} */ (row.querySelector('[data-action="read"]'));
    if ((button ? button.textContent : "") !== action.label) invalidateHeight(index, record);
    if (visible.has(index)) syncResultReaderButton(row, record, button, action);
  }
  if (refreshedReaderAssets !== readerAssetController.state.assets) invalidateOffscreenReaderActionHeights(rows, invalidateHeight);
  refreshedReaderAssets = readerAssetController.state.assets;
  // Do not bump contentVersion: existing rows, focus and selection stay intact.
  VSCROLL.templateCache.clear();
  if (heightsInvalidated) measuredHeightRevision++;
  if (layoutChanged) {
    VSCROLL.measuredWindowKey = "";
    VSCROLL.renderStart = -1; VSCROLL.renderEnd = -1;
    scheduleVirtualRender();
  }
}

function getResultsHTMLCacheKey() {
  return [
    STATE.query || "",
    STATE.searchFolders ? "1" : "0",
    STATE.useMirrorLinks ? "1" : "0",
    STATE.mode || "",
    STATE.repoFull || "",
    STATE.sort || "relevance",
    STATE.filterRepos.join(","),
    STATE.filterExtensions.join(","),
    STATE.filterFolderSelfs.join(","),
    STATE.filterFolderSubtrees.join(","),
    STATE.filterMinSize == null ? "" : String(STATE.filterMinSize),
    STATE.filterMaxSize == null ? "" : String(STATE.filterMaxSize),
  ].join("|");
}

function clearResultTemplateCache(key = getResultsHTMLCacheKey()) {
  VSCROLL.templateCache.clear();
  VSCROLL.templateCacheKey = key;
  VSCROLL.contentVersion++;
  VSCROLL.measuredWindowKey = "";
  VSCROLL.measuredRowKeys = [];
}

function ensureResultTemplateCache() {
  const key = getResultsHTMLCacheKey();
  if (VSCROLL.templateCacheKey !== key) clearResultTemplateCache(key);
}

/** @param {VoiceOfMLResultRecord | null | undefined} rec @param {number} idx */
function createResultRow(rec, idx) { return getResultRows().createRow(rec, idx); }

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

function prepareRouteTransitionResults() {
  saveSearchViewSnapshot();
  cancelQuickScroll();
}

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

// Directory feature composition: bounded routing view and explicit site effects.
/** @type {VoiceOfMLSidebarDirectoryController | undefined} */
let sidebarDirectory;
/** @type {VoiceOfMLSidebarDirectoryPresentation | undefined} */
let sidebarDirectoryView;
function getSidebarDirectoryView() {
  return sidebarDirectoryView || (sidebarDirectoryView = VoiceOfMLSidebarDirectoryView.create({
    content: DOM.sidebarContent, sidebar: DOM.leftSidebar, scroll: getSidebarScroll(),
    escape: escapeHTML, updateHeader: () => updateSidebarHeader(),
    navigate: (repo, path) => repo ? ROUTER.navigate("repo", repo, path || "") : ROUTER.navigate("global"),
    setPath: path => { STATE.browserPath = String(path || ""); },
    markup: {
    icon: key => sidebarIconMarkup(/** @type {string} */ (key)),
    escape: value => escapeHTML(value),
    iconType: extension => getFileIconType(extension),
    formatSize: size => formatSize(size),
    name: file => getBrowserFileName(file),
    link: (repo, folder, file) => getBrowserFileLink(repo, folder, file),
    reader: (file, repo, folder) => getBrowserReaderUrl(file, repo, folder),
    },
  }));
}
function getSidebarDirectory() {
  return sidebarDirectory || (sidebarDirectory = VoiceOfMLSidebarDirectory.create({
    readView: () => ({mode: STATE.mode, repo: STATE.browserRepo, repoFull: STATE.browserRepoFull,
      browserPath: STATE.browserPath, routeId: browserRenderId, repos: repoList,
      apiAvailable: apiAvailable, useLocalMode: STATE.useLocalMode, dataLoaded: STATE.dataLoaded}),
    view: getSidebarDirectoryView(), scroll: getSidebarScroll(),
    renderRepos: repos => renderRepoListItems(repos), updateHeader: () => updateSidebarHeader(),
    initial: repo => loadSidebarInitial(repo), fetchRepos: () => fetchRepos(),
    fetchContents: (repo, path) => fetchFolderContents(repo, path),
    localContents: (repo, path) => getFolderContents(repo, path), ensureLocal: (force, silent) => ensureLocalDataLoaded(force, silent),
    cache: folderContentsCache,
    refreshAssets: refreshSidebarReaderAssets,
  }));
}

/** @param {HTMLElement} list @param {string} currentRepo @param {string} path @param {number | undefined} routeId @param {() => VoiceOfMLSidebarEntries | null} readDisplayed */
function refreshSidebarReaderAssets(list, currentRepo, path, routeId, readDisplayed) {
  var initialAssets = readerAssetController.state.assets;
  loadReaderAssetsAfterFirstPaint().then(function() {
    const displayedData = readDisplayed();
    if (!list.isConnected || !displayedData || readerAssetController.state.assets === initialAssets ||
        (routeId && routeId !== browserRenderId) ||
        STATE.browserRepoFull !== currentRepo || STATE.browserPath !== path) return;
    list.querySelectorAll('.browser-item[data-link]').forEach(function(row, index) {
      const file = (displayedData.files || [])[index];
      if (!file) return;
      const readerUrl = getBrowserReaderUrl(file, currentRepo, path);
      const fileRow = /** @type {HTMLElement} */ (row);
      if (readerUrl) fileRow.dataset.readerUrl = readerUrl;
      else delete fileRow.dataset.readerUrl;
      row.querySelector('.browser-name')?.setAttribute('aria-label', (readerUrl ? '打开阅读器：' : '下载文件：') + getBrowserFileName(file));
    });
  });
}

/** @param {number} [routeId] */
function renderSidebar(routeId) {
  return getSidebarDirectory().render(routeId);
}

/** @param {VoiceOfMLFilterCount[]} repos */
function renderRepoListItems(repos) {
  return getSidebarDirectoryView().repos(repos);
}

/** @param {PagesSidebarFile} file @param {string} repo @param {string} path */
function getBrowserReaderUrl(file, repo, path) {
  const name = getBrowserFileName(file);
  const link = getBrowserFileLink(repo, path || "", file);
  const assetPath = path ? path + "/" + name : name;
  let record = { File: file.name, ...(file.ext === undefined ? {} : { Extension: file.ext }), Link: link };
  record = applyReaderAsset(record, repo, assetPath, link);
  return VoiceOfMLReader.readerUrl(record, "/search/static/reader.html");
}

/** @param {string} path @param {number} [routeId] */
function renderBrowser(path, routeId) {
  return getSidebarDirectory().browse(path, routeId);
}

// Filter feature composition: only filter state and effects cross this boundary.
/** @type {VoiceOfMLFilterController | undefined} */
let sidebarFilters;
/** @type {VoiceOfMLFilterList | undefined} */
let sidebarFilterLists;
/** @type {VoiceOfMLFolderTree | undefined} */
let sidebarFolderTree;

/** @param {string} repoShort */
function fullRepoName(repoShort) {
  const found = repoList.find(repo => String(repo.name).split("/").pop() === repoShort);
  return found ? found.name : "VoiceOfML/" + repoShort;
}
/** @param {string} path */
function folderFilterRepoShort(path) {
  return String(path).replace(/^@?([^/]*).*$/, "$1");
}
/** @param {string[]} repos @returns {string[]} */
function folderSubtreesForRepos(repos) {
  return repos.map(repo => "@" + String(repo).split("/").pop()).filter(path => path.length > 1);
}
function syncFolderFilterRepos() {
  const previous = STATE.folderFilterRepos;
  const derived = Array.from(new Set(STATE.filterFolderSelfs.concat(STATE.filterFolderSubtrees)
    .map(folderFilterRepoShort).filter(Boolean).map(fullRepoName)));
  const keep = STATE.filterRepos.filter(repo => !previous.includes(repo));
  STATE.filterRepos = Array.from(new Set(keep.concat(derived)));
  STATE.folderFilterRepos = derived;
}
/** @param {VoiceOfMLFilterFolder[] | null | undefined} nodes @param {string} repoShort @returns {VoiceOfMLFilterFolder[]} */
function decorateFilterFolderTree(nodes, repoShort) {
  return (nodes || []).map(node => {
    const raw = node.path || "";
    return Object.assign({}, node, {
      path: "@" + repoShort + (raw ? "/" + raw : ""), displayPath: raw, repoShort,
      children: decorateFilterFolderTree(node.children || [], repoShort),
    });
  });
}
/** @param {string} repoFull */
async function loadLocalFilterTree(repoFull) {
  try {
    const local = /** @type {{tree?: VoiceOfMLFilterFolder[]} | null} */ (
      await corpusWorkerRequest("folder-tree", { repo: repoFull }, WORKER_REQUEST_TIMEOUT));
    return local?.tree || [];
  } catch (e) { return []; }
}
/** @param {VoiceOfMLFilterFolder} node */
async function loadFilterRepoTree(node) {
  const repoShort = /** @type {string} */ (node.repoShort);
  let data = null;
  try { data = await catalog.fetchFolderTree(repoShort, /** @type {string} */ (node.repoFull)); } catch (e) {}
  if (!data?.length) {
    await ensureLocalDataLoaded(false, true);
    if (STATE.dataLoaded) data = await loadLocalFilterTree(node.repoFull || "VoiceOfML/" + repoShort);
  }
  if (!Array.isArray(data)) return null;
  const root = data[0];
  node.hasDirectFiles = !!root?.hasDirectFiles;
  return decorateFilterFolderTree(root?.children || [], repoShort);
}
/** @param {string | undefined} repoShort @param {string | undefined} folder */
function selectFolderFromResult(repoShort, folder) {
  if (!repoShort) return;
  const full = fullRepoName(repoShort);
  STATE.filterRepos = [full];
  STATE.folderFilterRepos = [full];
  STATE.filterFolderSelfs = [];
  STATE.filterFolderSubtrees = ["@" + repoShort + (folder ? "/" + folder : "")];
  updateFilterCancelButtons();
  renderRepoFilter(routeRenderId);
  getSidebarFilters();
  sidebarFolderTree?.render();
  scheduleFilterSearch(true);
}
/** @param {string | undefined} repoShort */
function selectRepoFromResult(repoShort) {
  if (!repoShort) return;
  const full = fullRepoName(repoShort);
  STATE.filterRepos = [full];
  STATE.folderFilterRepos = [full];
  STATE.filterFolderSelfs = [];
  STATE.filterFolderSubtrees = ["@" + repoShort];
  updateFilterCancelButtons();
  renderRepoFilter(routeRenderId);
  getSidebarFilters();
  sidebarFolderTree?.render();
  scheduleFilterSearch(true);
}
function clearFolderFilters() {
  STATE.filterFolderSelfs = [];
  STATE.filterFolderSubtrees = [];
  syncFolderFilterRepos();
  updateFilterCancelButtons();
  renderRepoFilter(routeRenderId);
  getSidebarFilters();
  sidebarFolderTree?.render();
  scheduleFilterSearch(true);
}
function getSidebarFilters() {
  if (sidebarFilters) return sidebarFilters;
  sidebarFilterLists = VoiceOfMLSidebarFilterList.create({
    readSelection: () => STATE.filterExtensions, escape: escapeHTML,
  });
  sidebarFolderTree = VoiceOfMLSidebarFolderTree.create({
    container: DOM.filterFolderTree, toggleAll: DOM.folderToggleAll,
    readView: () => ({tree: STATE.folderTree || [], collapsed: STATE.folderTreeCollapsed,
      subtrees: STATE.filterFolderSubtrees, selfs: STATE.filterFolderSelfs, routeId: routeRenderId}),
    setCollapsed: (path, collapsed) => { STATE.folderTreeCollapsed[path] = collapsed; },
    loadTree: node => loadFilterRepoTree(node),
    commitSelection: (subtrees, selfs) => {
      STATE.filterFolderSubtrees = subtrees;
      STATE.filterFolderSelfs = selfs;
      syncFolderFilterRepos();
      updateFilterCancelButtons();
      renderRepoFilter(routeRenderId);
      scheduleFilterSearch(true);
    },
    notify: showToast, escape: escapeHTML, selection: VoiceOfMLSearchFolderSelection,
  });
  sidebarFilters = VoiceOfMLSidebarFilters.create({
    readView: () => ({ routeId: routeRenderId,
      repos: repoList || [], tree: STATE.folderTree || [],
      selectedExtensions: STATE.filterExtensions, apiAvailable: apiAvailable, dataLoaded: STATE.dataLoaded }),
    elements: {extList: DOM.filterExtList},
    tree: sidebarFolderTree,
    publishTree: tree => { STATE.folderTree = tree; STATE.folderTreeCollapsed = STATE.folderTreeCollapsed || {}; },
    lists: sidebarFilterLists, orderedExtensions: ORDERED_EXTENSIONS,
    initial: repo => loadSidebarInitial(repo), fetchRepos: () => fetchRepos(),
    fetchExtensions: repo => fetchExtensions(repo),
    hasExtensionCounts: () => !!(extensionList && extensionList.length),
    extensionCounts: () => extensionCounts,
    publishExtensions: extensions => { STATE.extensionList = extensions.map(item => item.name); },
    selectExtensions: values => {
      STATE.filterExtensions = values;
      saveStoredExtensionFilters(); updateFilterCancelButtons(); scheduleFilterSearch();
    },
  });
  return sidebarFilters;
}
/** @param {number} [routeId] */
function renderFilters(routeId) { return getSidebarFilters().render(routeId); }
/** @param {number} routeId */
function retainFilterRenderingForRoute(routeId) { return getSidebarFilters().retain(routeId); }
/** @param {number} [routeId] */
function renderRepoFilter(routeId) { return getSidebarFilters().renderRepos(routeId); }
/** @param {number} [routeId] */
function renderExtensionFilter(routeId) { return getSidebarFilters().renderExtensions(routeId); }
function setupExtensionBulkSelection() {
  /** @param {boolean} invert */
  const apply = invert => {
    STATE.filterExtensions = VoiceOfMLSidebarFilters.bulkExtensions(STATE.extensionList, STATE.filterExtensions, invert);
    saveStoredExtensionFilters();
    renderExtensionFilter(routeRenderId);
    scheduleFilterSearch();
  };
  DOM.extSelectAll.addEventListener("click", () => apply(false));
  DOM.extDeselectAll.addEventListener("click", () => apply(true));
}
const quotation = VoiceOfMLQuotation.create({ element: () => DOM.hitokoto });
function setupHitokoto() { quotation.setup(); }

// Discovery owns random selection; asset loading and Reader/download lifecycles stay shared.
/** @type {ReturnType<typeof VoiceOfMLRandomDiscovery.create> | undefined} */
let randomDiscovery;
var randomReaderRequestId = 0;
/** @returns {ReturnType<typeof VoiceOfMLRandomDiscovery.create>} */
function getRandomDiscovery() {
  return randomDiscovery || (randomDiscovery = VoiceOfMLRandomDiscovery.create({
    readView: () => ({ dataLoaded: STATE.dataLoaded, repoFull: STATE.repoFull, repo: STATE.repo, mode: STATE.mode }),
    requests: { get id() { return randomReaderRequestId; }, set id(value) { randomReaderRequestId = value; } },
    button: () => DOM.randomTxtBtn,
    apiBase: API_BASE,
    nativeCount: () => STATE.repoFull ? (readerMetadata.byRepo[STATE.repoFull] || 0) : (readerMetadata.count || 0),
    loadReaderAssets: () => loadReaderAssets(),
    getConvertedReaderRecords: repo => getConvertedReaderRecords(repo),
    // Preserve the unvalidated Worker record and its identity for discovery.
    localRecord: (repo, readerOnly) => /** @type {Promise<{record?: VoiceOfMLDiscoveryRecord | null} | null>} */ (corpusWorkerRequest("random-record", { repo, readerOnly }, WORKER_REQUEST_TIMEOUT)),
    ensureLocalDataLoaded: () => ensureLocalDataLoaded(false, true),
    fetchStatus: (url, timeout) => fetchJsonWithTimeout(url, timeout),
    getRecordLink: rec => getRecordLink(rec),
    getReaderLink: (rec, returnUrl) => getReaderLink(rec, returnUrl),
    navigateToReader: (url, returnUrl) => navigateToReader(url, returnUrl),
    downloadFile: (filename, link, options) => downloadFile(filename, link, options),
    showToast: message => showToast(message),
    getRandomLocal: readerOnly => getRandomLocal(readerOnly),
    fetchRandomReaderRecord: (url, id, returnUrl) => fetchRandomReaderRecord(url, id, returnUrl),
    openReaderRecord: (rec, returnUrl) => openReaderRecord(rec, returnUrl)
  }));
}
/** @param {boolean} readerOnly @returns {Promise<VoiceOfMLDiscoveryRecord | null>} */
async function getRandomLocal(readerOnly) {
  return getRandomDiscovery().getRandomLocal(readerOnly);
}
async function randomBook() {
  return getRandomDiscovery().randomBook();
}
/** @param {string} url @param {number} requestId @param {string} returnUrl @returns {Promise<VoiceOfMLDiscoveryRecord | null | undefined>} */
async function fetchRandomReaderRecord(url, requestId, returnUrl) {
  return getRandomDiscovery().fetchRandomReaderRecord(url, requestId, returnUrl);
}
/** @param {VoiceOfMLDiscoveryRecord | null | undefined} rec @param {string} [returnUrl] @returns {boolean} */
function openReaderRecord(rec, returnUrl) {
  return getRandomDiscovery().openReaderRecord(rec, returnUrl);
}
async function randomTxt() {
  return getRandomDiscovery().randomTxt();
}
/** @type {number | undefined} */
let toastTimer;

/** @param {string} msg @param {number} [dur] */
function showToast(msg, dur) {
  announceSearchStatus(msg);
  dur = dur || 2000;
  DOM.toast.textContent = msg;
  DOM.toast.style.display = "";
  DOM.toast.style.animation = "none";
  void DOM.toast.offsetWidth;
  DOM.toast.style.animation = "toast-in 0.2s ease";
  clearTimeout(toastTimer);
  toastTimer = setTimeout(function() {
    DOM.toast.style.display = "none";
  }, dur);
}
/** @type {number | null} */
let scrollLoadTimer = null;
/** @type {number | null} */
let scrollRecoveryTimer = null;
/** @type {Record<number, boolean>} */
var selectedIndices = {};
var lastSelectedIndex = -1;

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

/** @type {ReturnType<typeof VoiceOfMLShell.create> | null} */
let shell = null;
function getShell() {
  return shell || (shell = VoiceOfMLShell.create({
    readState: () => ({ isDark: STATE.isDark, isMobile: STATE.isMobile,
      leftSidebarOpen: STATE.leftSidebarOpen, rightSidebarOpen: STATE.rightSidebarOpen }),
    setDark: value => { STATE.isDark = value; },
    setMobile: value => { STATE.isMobile = value; },
    setSidebars: (left, right) => { STATE.leftSidebarOpen = left; STATE.rightSidebarOpen = right; },
    writePreference: writeSearchPreference,
    notifyReaderTheme: isDark => {
      if (readerHost.overlay && readerHost.overlay.contentWindow) readerHost.overlay.contentWindow.postMessage({ type: "voice-reader-theme-state", theme: isDark ? "dark" : "light" }, location.origin);
    },
    updateSidebarHeader, updateSelectionUI,
    scheduleScrollTrack: () => requestAnimationFrame(updateScrollTrack),
    syncURL: () => syncStateToURL(),
    view: VoiceOfMLShellView.create(() => ({ themeBtn: DOM.themeBtn, themeIconLight: DOM.themeIconLight,
      themeIconDark: DOM.themeIconDark, mobileToggleBtn: DOM.mobileToggleBtn,
      mobileIconPhone: DOM.mobileIconPhone, mobileIconDesktop: DOM.mobileIconDesktop,
      leftSidebar: DOM.leftSidebar, rightSidebar: DOM.rightSidebar, hamburgerBtn: DOM.hamburgerBtn,
      settingsBtn: DOM.settingsBtn, overlay: DOM.overlay }), true)
  }));
}
function toggleTheme() { getShell().toggleTheme(); }
function applyTheme() { getShell().applyTheme(); }
function toggleMobile() { getShell().toggleMobile(); }
function applyMobileMode() { getShell().applyMobileMode(); }
function autoDetectMobile() { return window.innerWidth <= 768; }
/** @param {VoiceOfMLShellEvent} [event] */
function toggleLeftSidebar(event) { getShell().toggleLeftSidebar(event); }
/** @param {VoiceOfMLShellEvent} [event] */
function toggleRightSidebar(event) { getShell().toggleRightSidebar(event); }
function updateSidebarVisibility() { getShell().updateSidebarVisibility(); }
let keyboardResultIndex = -1;

/** @param {number} index */
function focusKeyboardResult(index) {
  keyboardResultIndex = Math.max(0, Math.min(index, STATE.results.length - 1));
  const top = getVirtualOffset(keyboardResultIndex);
  const bottom = getVirtualOffset(keyboardResultIndex + 1);
  const viewTop = getResultScrollTop();
  const viewBottom = viewTop + DOM.resultsContainer.clientHeight;
  if (top < viewTop || bottom > viewBottom) {
    setResultScrollTop(top);
  }
  VSCROLL.renderStart = 0;
  VSCROLL.renderEnd = 0;
  renderVisible();
  DOM.resultsList.querySelectorAll(".result-item.keyboard-focus").forEach(function(item) { item.classList.remove("keyboard-focus"); });
  var el = DOM.resultsList.querySelector('.result-item[data-index="' + keyboardResultIndex + '"]');
  if (el) { el.classList.add("keyboard-focus"); /** @type {HTMLElement} */ (el).focus({ preventScroll: true }); }
}

/** @param {KeyboardEvent} event */
function isSearchCompositionKey(event) {
  return event.isComposing || searchComposing || event.keyCode === 229;
}

function escapeSearch() {
  if (STATE.rightSidebarOpen) { closeRightSidebar(); return; }
  if (STATE.leftSidebarOpen) { closeLeftSidebar(); return; }
  if (DOM.searchInput.value) {
    submitSearchQuery("", { clearResults: true, updateInput: true });
    return;
  }
  DOM.searchInput.blur();
}

/** @param {KeyboardEvent} event @param {Element | null} target */
function escapeFocusedSidebar(event, target) {
  if (!target?.closest(".sidebar")) return false;
  event.preventDefault();
  if (target.closest("#right-sidebar")) closeRightSidebar();
  else closeLeftSidebar();
  return true;
}

/** @param {Element | null} target */
function isSearchEditingTarget(target) {
  return (target instanceof HTMLElement && target.isContentEditable) || !!target?.closest("input, textarea, select");
}

/** @param {KeyboardEvent} event @param {Element | null} target */
function handleSearchShortcut(event, target) {
  const { key } = event;
  if (key === "Escape" && escapeFocusedSidebar(event, target)) return;
  if (isSearchEditingTarget(target) && !(target === DOM.searchInput && key === "Escape")) return;
  if (key === "/") {
    event.preventDefault();
    DOM.searchInput.focus();
    DOM.searchInput.select();
  } else if (key === "Escape") escapeSearch();
  else if (key === "b" && (event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    toggleLeftSidebar(event);
  } else handleResultShortcut(event, target);
}

/** @param {KeyboardEvent} event @param {Element | null} target */
function handleResultShortcut(event, target) {
  const { key } = event;
  if (!["Enter", "ArrowDown", "ArrowUp"].includes(key)) return;
  if (target?.closest("button, a, [role='button']") || target?.closest(".sidebar")) return;
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  if (key === "Enter") openKeyboardResult();
  else moveKeyboardResult(event);
}

/** @param {KeyboardEvent} event */
function moveKeyboardResult(event) {
  if (!STATE.results.length) return;
  event.preventDefault();
  const step = event.key === "ArrowDown" ? 1 : -1;
  focusKeyboardResult(keyboardResultIndex < 0 ? 0 : keyboardResultIndex + step);
}

function openKeyboardResult() {
  if (!(keyboardResultIndex >= 0 && keyboardResultIndex < STATE.results.length)) return;
  const record = STATE.results[keyboardResultIndex];
  if (record) openExternalWindow(getRecordLink(record));
  else resultWindows.load(Math.floor(keyboardResultIndex / STATE.pageSize) + 1);
}

function setupKeyboard() {
  document.querySelector('.skip-link')?.addEventListener('click', event => {
    event.preventDefault(); hideSearchHistory();
    if (STATE.isMobile && (STATE.leftSidebarOpen || STATE.rightSidebarOpen)) {
      STATE.leftSidebarOpen = false; STATE.rightSidebarOpen = false;
      updateSidebarVisibility(); syncStateToURL();
    }
    DOM.resultsContainer.focus({ preventScroll: true });
  });
  document.addEventListener("keydown", function(e) {
    if (e.defaultPrevented || isSearchCompositionKey(e) || readerHost.overlay) return;
    const target = e.target instanceof Element ? e.target : document.activeElement;
    handleSearchShortcut(e, target);
  });
  DOM.searchInput.addEventListener("keydown", function(e) {
    if (isSearchCompositionKey(e)) return;
    if (e.key === "Enter") {
      e.preventDefault();
      submitSearchQuery(DOM.searchInput.value.trim(), { record: true, clearResults: true, blur: true });
    }
  });
}

function clearAllFilters() {
  STATE.filterRepos = [];
  STATE.filterExtensions = [];
  STATE.filterFolderSubtrees = [];
  STATE.filterFolderSelfs = [];
  STATE.folderFilterRepos = [];
  updateFilterCancelButtons();
  saveStoredExtensionFilters();
  STATE.filterMinSize = null;
  STATE.filterMaxSize = null;
  DOM.filterMinSize.value = "";
  DOM.filterMaxSize.value = "";
  renderFilters(routeRenderId);
  getSidebarFilters();
  sidebarFolderTree?.render();
  doFilterSearch(true);
  showToast("已清空所有筛选条件");
  syncStateToURL();
}

/** @type {ReturnType<typeof VoiceOfMLResultInteractions.create> | null} */
let resultInteractions = null;
function getResultInteractions() {
  if (!resultInteractions) resultInteractions = VoiceOfMLResultInteractions.create({
    elements: {
      resultsList: DOM.resultsList, sidebarContent: DOM.sidebarContent,
      multiSelectToggle: DOM.multiSelectToggle, multiCopyLinks: DOM.multiCopyLinks,
      multiBatchDownload: DOM.multiBatchDownload, multiDeselect: DOM.multiDeselect,
      multiSelectAll: DOM.multiSelectAll,
    },
    selection: {
      get indices() { return selectedIndices; }, set indices(value) { selectedIndices = value; },
      get lastIndex() { return lastSelectedIndex; }, set lastIndex(value) { lastSelectedIndex = value; },
    },
    hasRecord: index => !!(STATE.results[index] || resultSnapshots.cloneTask?.snapshot.results[index]),
    selectionRecords: () => resultSnapshots.cloneTask?.snapshot.results || STATE.results,
    resultCount: () => STATE.results.length,
    updateSelectionUI: () => updateSelectionUI(), getSelectedFiles: () => getSelectedFiles(),
    getCopyableLink: link => getCopyableLink(link), startDownloadBatch: items => startDownloadBatch(items),
    showToast: message => showToast(message),
    retryWindowPage(page) {
      if (!resultWindows.current) return false;
      if (resultWindows.current.invalid) restartResultWindow();
      else resultWindows.retryPage(page);
      return true;
    },
    recordForRow: row => row ? resultRowRecords.get(row) : undefined,
    freshReaderLink: record => getResultReaderLink(getResultReaderAction(record), true),
    downloadFile: (filename, link, options) => downloadFile(filename, link, options),
    navigateToReader: (url, fromSidebar) => { if (url) navigateToReader(url, undefined, fromSidebar); },
    navigateRepo: (repo, ...path) => {
      const folder = path.join("/");
      if (folder) ROUTER.navigate("repo", repo || null, folder);
      else ROUTER.navigate("repo", repo || null);
    },
    filterFolder: (repo, folder) => selectFolderFromResult(repo, folder),
    filterRepo: repo => selectRepoFromResult(repo),
    currentRepo: () => STATE.browserRepo,
    buildSearchURLParams: options => buildSearchURLParams(options),
    renderBrowser: folder => renderBrowser(folder, browserRenderId),
  });
  return resultInteractions;
}
function setupResultDelegation() { getResultInteractions().installDelegation(); }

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
    // Setting location.hash can emit popstate before the caller returns.
    // Ordinary hash navigation belongs to hashchange; only Reader exits need
    // immediate reconciliation here (including traversals across two entries).
    if (readerHost.overlay) reconcileSearchDestination();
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
  restoreReaderSearchHandoff();
  restoreReaderFromSession();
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
}
document.addEventListener("DOMContentLoaded", init);
