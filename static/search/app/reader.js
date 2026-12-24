// Reader host bridge, asset sidecar warmup, return position and downloads.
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
      forgetSearchDrawerHistory();
      syncStateToURL();
    }
  },
  syncSearchURL: () => syncSearchURL(),
  applyTheme: theme => { STATE.isDark = theme === "dark"; applyTheme(); writeSearchPreference("theme", theme); },
  navigate: url => navigateToReader(url), handleMessage: event => handleReaderMessage(event),
  syncFolder: url => syncReaderFolderFilter(url), normalizeReturn: url => normalizeReaderReturnUrl(url),
  openOverlay: (url, addHistory, fromSidebar) => openReaderOverlay(url, addHistory, fromSidebar),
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
/** @param {URL} url @param {boolean} [addHistory] @param {boolean} [fromSidebar] */
function openReaderOverlay(url, addHistory = true, fromSidebar = false) {
  readerHost.openReaderOverlay(url, addHistory, fromSidebar);
}
/** @param {boolean} [fromTraversal] */
function reconcileSearchDestination(fromTraversal = false) {
  readerHost.reconcileSearchDestination(fromTraversal);
}
/** @param {{voiceReaderOverlay?: boolean, readerUrl?: string, searchBaseUrl?: string, searchBaseToken?: string, searchUrl?: string, navVersion?: number, navTabId?: string, navEntryId?: string} | null} state */
function restoreReaderOverlay(state) {
  return readerHost.restoreReaderOverlay(state);
}
function restoreReaderFromLocation() {
  return readerHost.restoreReaderFromLocation();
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

// Keep declarations visible to later classic host scripts under isolated type checking.
void { readerAssetController, loadReaderAssets, loadReaderAssetsAfterFirstPaint, applyReaderAsset, getConvertedReaderRecords, getRecordLink, getReaderFolderUrl, readerIntentWarming, cacheReaderMetadata, setupReaderIntentWarming, buildReaderSourceMetadata, getReaderLink, readerReturnPosition, readerHost, readerNavigation, syncSearchURL, syncReaderFolderFilter, currentReaderSearchParams, normalizeReaderReturnUrl, captureReaderReturnScroll, readerSearchHandoffReady, restoreReaderSearchHandoff, restoreReaderReturnScroll, closeReaderOverlay, openReaderOverlay, reconcileSearchDestination, restoreReaderOverlay, restoreReaderFromLocation, handleReaderMessage, navigateToReader, restoreReaderFromSession, isReadableRecord, isDefaultReadableRecord, buildDownloadUrl, triggerDownload, downloadBatches, downloadController, checkDownload, downloadFile, downloadFileDetailed, renderDownloadBatch, getSelectedFiles, startDownloadBatch, setupDownloadIntentWarming };
