// Result rendering, row templates and Reader action presentation.
const resultRowRecords = new WeakMap();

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
        '<div class="result-skeleton-btn skeleton-shimmer short"></div>' +
      '</div>' +
    '</div>';
  }
  DOM.resultsList.innerHTML = html;
}

function clearResultsSkeleton() {
  DOM.resultsList.querySelectorAll(".result-skeleton-item").forEach((row) => row.remove());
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
  if (typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  // Compact rows can put more than a dozen results in one viewport; stagger
  // every rendered row instead of leaving lower rows static.
  let order = 0;
  DOM.resultsList.querySelectorAll(".result-item[data-index]").forEach(function(element) {
    const row = /** @type {HTMLElement} */ (element);
    row.style.setProperty("--result-enter-delay", Math.round(24 * Math.sqrt(order)) + "ms");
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
    const actions = row.querySelector(".result-actions");
    if (actions) actions.insertBefore(button, actions.firstChild);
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

// Keep declarations visible to later classic host scripts under isolated type checking.
void { resultRowRecords, renderResultsSkeleton, clearResultsSkeleton, renderSearchPage, renderResults, redrawResults, animateVisibleResultRows, resultRows, getResultRows, refreshedReaderAssets, resultReaderRecord, selectResultReaderRecord, resultReaderLabel, getResultReaderAction, getResultReaderLink, syncResultReaderButton, invalidateOffscreenReaderActionHeights, refreshResultReaderActions, getResultsHTMLCacheKey, clearResultTemplateCache, ensureResultTemplateCache, createResultRow };
