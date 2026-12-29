// Corpus Worker, catalog metadata, search transport/page state and prefetch.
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

/** @param {SearchExecutionParams} params */
function canSearchStaticFolderResults(params) {
  if (String(params.q || "").trim()) return false;
  if (params.folderMatchMode !== "mixed") return false;
  const selfs = Array.isArray(params.folderSelfs) ? params.folderSelfs : [];
  const subtrees = Array.isArray(params.folderSubtrees) ? params.folderSubtrees : [];
  if (!selfs.length && !subtrees.length) return false;
  if ((params.sort || "relevance") !== "relevance") return false;
  if (!Array.isArray(params.repos) || params.repos.length !== 1 || !params.repos[0]) return false;
  if (params.anchorId !== undefined) return false;
  for (const value of selfs.concat(subtrees)) if (String(value || "").split("/")[0]) return true;
  return false;
}

/** @param {string} path @param {Set<string>} selfs @param {Set<string>} subtrees */
function matchesStaticFolders(path, selfs, subtrees) {
  if (selfs.has(path)) return true;
  if (!subtrees.size) return !selfs.size;
  if (!path) return false;
  const parts = path.split("/");
  for (let depth = 1; depth <= parts.length; depth++) {
    if (subtrees.has(parts.slice(0, depth).join("/"))) return true;
  }
  return false;
}

/** @param {SearchExecutionParams} params @returns {Promise<VoiceOfMLSearchWindowPageData>} */
async function runStaticFolderSearch(params) {
  const repo = /** @type {string} */ (params.repos && params.repos[0]);
  /** @param {unknown} value @returns {string} */
  const clean = value => String(value || "").replace(/^\/+|\/+$/g, "");
  const selfs = new Set((params.folderSelfs || []).map(clean));
  const subtrees = new Set((params.folderSubtrees || []).map(clean).filter(Boolean));
  const fallback = async () => {
    const ok = await ensureLocalDataLoaded(false, true);
    if (!ok) throw new Error("Local search data unavailable");
    return doSearchLocal(/** @type {PagesSearchParams} */ (params));
  };
  if (STATE.dataLoaded) return doSearchLocal(/** @type {PagesSearchParams} */ (params));
  if (selfs.has("")) return fallback();
  /** @type {Map<string, CatalogSidebarDirectoryRecord>} */
  const records = new Map();
  /** @type {Map<string, Promise<CatalogSidebarDirectoryRecord | null>>} */
  const recordRequests = new Map();
  /** @param {string} path */
  const loadRecord = path => {
    const existing = recordRequests.get(path);
    if (existing) return existing;
    const request = catalog.loadStaticDirectory(repo, path);
    recordRequests.set(path, request);
    return request;
  };
  /** @param {string} path @returns {Promise<boolean>} */
  const loadSubtree = async path => {
    const record = await loadRecord(path);
    if (!record) return false;
    if (!records.has(path)) records.set(path, record);
    for (const folder of record.folders) {
      const name = typeof folder.n === "string" ? folder.n : "";
      if (!name) continue;
      if (!await loadSubtree(path ? path + "/" + name : name)) return false;
    }
    return true;
  };
  for (const path of selfs) {
    const record = await loadRecord(path);
    if (!record) return fallback();
    if (!records.has(path)) records.set(path, record);
  }
  for (const path of subtrees) {
    if (!await loadSubtree(path)) return fallback();
  }
  const entries = Array.from(records.entries());
  let generation = "static";
  for (const [, entry] of entries) {
    if (entry.generation && entry.generation !== "static") generation = entry.generation;
  }
  const extSet = Array.isArray(params.extensions) && params.extensions.length
    ? new Set(params.extensions.map(item => String(item).toLowerCase())) : null;
  const minSize = params.minSize;
  const maxSize = params.maxSize;
  /** @type {{order: number, record: unknown}[]} */
  const matched = [];
  let missingOrder = false;
  for (const [path, entry] of entries) {
    if (!entry || typeof entry !== "object") continue;
    if (!matchesStaticFolders(path, selfs, subtrees)) continue;
    const folders = path ? path.split("/") : [];
    for (const rawFile of Array.isArray(entry.files) ? entry.files : []) {
      if (!rawFile || typeof rawFile !== "object") continue;
      const file = /** @type {{n?: unknown, e?: unknown, t?: unknown, s?: unknown, o?: unknown, p?: unknown}} */ (rawFile);
      if (extSet && !extSet.has(String(file.e || "").toLowerCase())) continue;
      if (typeof file.s === "number" && file.s >= 0) {
        if (file.s < /** @type {number} */ (minSize)) continue;
        if (maxSize !== null && file.s > /** @type {number} */ (maxSize)) continue;
      }
      if (typeof file.o !== "number") { missingOrder = true; break; }
      const record = { Repo: repo, File: file.n || "", Extension: file.e || "",
        Folder: folders, Size: file.s === undefined ? "" : file.s, HasTxt: !!file.t,
        ...(typeof file.p === "string" && file.p ? { Storage: file.p } : {}) };
      matched.push({ order: file.o, record });
    }
    if (missingOrder) break;
  }
  if (missingOrder) return fallback();
  matched.sort(function(a, b) { return a.order - b.order; });
  const page = Math.max(1, Number(params.page) || 1);
  const pageSize = Math.max(1, Math.min(500, Number(params.pageSize) || 100));
  const start = (page - 1) * pageSize;
  return cloneSearchData({
    results: matched.slice(start, start + pageSize).map(item => item.record),
    total: matched.length, page, page_size: pageSize, generation,
  });
}

/** @param {SearchExecutionParams} params @returns {Promise<VoiceOfMLSearchWindowPageData> | null} */
function searchStaticFolderResults(params) {
  return canSearchStaticFolderResults(params) ? runStaticFolderSearch(params) : null;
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
    headersTimeout: typeof SEARCH_HEADERS_TIMEOUT === "number" ? SEARCH_HEADERS_TIMEOUT : undefined,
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
      return opening || fetchSearchPage(cacheKey, base, body, params.signal, append ? APPEND_REQUEST_TIMEOUT : SEARCH_REQUEST_TIMEOUT);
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
  if (typeof updateSelectionUI === "function" && DOM.multiSelectToggle?.checked) updateSelectionUI();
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
    resultWindows.prefetchAfter(findVirtualIndex(getResultScrollTop()), VSCROLL.scrollDirection || 1);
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
    const params = { ...buildLocalSearchParams(page), signal: controller.signal };
    const data = await (searchStaticFolderResults(params) || doSearchLocal(params));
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
/** @type {(() => void) | null} */
let localDataIntentCleanup = null;
function scheduleBackgroundLocalDataLoad() {
  if (localDataLoadTimer !== null) clearTimeout(localDataLoadTimer);
  if (localDataIdleCallback !== null && typeof window.cancelIdleCallback === "function")
    window.cancelIdleCallback(localDataIdleCallback);
  if (localDataIntentCleanup) localDataIntentCleanup();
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
  let sidebarActiveUntil = 0;
  /** @param {boolean} [urgent] */
  const start = function(urgent = false) {
    localDataIdleCallback = null;
    localDataLoadTimer = null;
    if (!urgent && Date.now() < sidebarActiveUntil) {
      localDataLoadTimer = setTimeout(start, Math.min(Math.max(sidebarActiveUntil - Date.now(), 100), 2000));
      return;
    }
    if (localDataIntentCleanup) {
      localDataIntentCleanup();
      localDataIntentCleanup = null;
    }
    if (canWarm()) ensureLocalDataLoaded(false, true);
  };
  const scheduleIdle = function() {
    if (!canWarm()) return;
    if (typeof window.requestIdleCallback === "function") {
      localDataIdleCallback = window.requestIdleCallback(() => start(), { timeout: 2500 });
    } else {
      localDataLoadTimer = setTimeout(start, 1000);
    }
  };
  // The full corpus is several megabytes. Keep it off the first-screen path,
  // but start immediately when the user shows intent to search or filter.
  if (typeof document !== "undefined" && typeof document.addEventListener === "function"
      && typeof Element !== "undefined") {
    /** @param {Event} event */
    const onSidebarActivity = event => {
      const target = event.target;
      if (target instanceof Element && target.closest("#left-sidebar"))
        sidebarActiveUntil = Date.now() + 2500;
    };
    const cleanup = () => {
      for (const type of ["pointerdown", "focusin", "keydown", "touchstart"])
        document.removeEventListener(type, onIntent, true);
      for (const type of ["pointerdown", "keydown", "touchstart"])
        document.removeEventListener(type, onSidebarActivity, true);
    };
    /** @param {Event} event */
    const onIntent = event => {
      const target = event.target;
      if (!(target instanceof Element) || !target.closest(
        "#search-input, #settings-btn, #filter-folder-tree, #filter-ext-list, #filter-min-size, #filter-max-size, #local-mode-toggle, #search-clear"
      )) return;
      cleanup();
      localDataIntentCleanup = null;
      if (localDataLoadTimer !== null) clearTimeout(localDataLoadTimer);
      if (localDataIdleCallback !== null && typeof window.cancelIdleCallback === "function")
        window.cancelIdleCallback(localDataIdleCallback);
      localDataLoadTimer = null;
      localDataIdleCallback = null;
      start(true);
    };
    for (const type of ["pointerdown", "focusin", "keydown", "touchstart"])
      document.addEventListener(type, onIntent, { capture: true, passive: type !== "keydown" });
    for (const type of ["pointerdown", "keydown", "touchstart"])
      document.addEventListener(type, onSidebarActivity, { capture: true, passive: type !== "keydown" });
    localDataIntentCleanup = cleanup;
  }
  const armDelay = function() {
    localDataLoadTimer = null;
    if (!canWarm()) return;
    scheduleIdle();
  };
  const armAfterLoad = function() {
    if (!canWarm()) return;
    if (localDataLoadTimer !== null) clearTimeout(localDataLoadTimer);
    localDataLoadTimer = setTimeout(armDelay, 1200);
  };
  if (typeof window.addEventListener !== "function" || typeof document === "undefined"
      || document.readyState === "complete") armAfterLoad();
  else window.addEventListener("load", armAfterLoad, { once: true });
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
// Search routes and local viewer navigation own independent render tokens, so
// browsing repositories never orphans an unfinished search/filter render.
let apiAvailable = true;
let apiFailureCount = 0;
/** @type {number | null} */
let apiProbeTimer = null;
let apiProbeInFlight = false;
const API_FAILURE_THRESHOLD = 3;
const API_RECOVERY_DELAY = 30000;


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

// Keep declarations visible to later classic host scripts under isolated type checking.
void { loadData, applyCorpusMetadata, corpusClient, getCorpusClient, corpusWorkerRequest, toMirrorURL, getCopyableLink, doSearchLocal, searchStaticFolderResults, canSearchStaticFolderResults, isValidSearchResponse, searchTransport, getSearchTransport, fetchSearchPage, expireSearchRequests, noteSearchApiFailure, doSearchAPI, appendSearchResults, deferSearchAppend, checkSearchPageAppend, recoverSearchPageAnchor, applySearchPage, consumeCachedAppendPage, cancelSearchPrefetch, cancelActiveSearch, searchPagePrefetch, prefetchSearchPages, prefetchNextPage, prefetchLocalSearchPage, localDataLoadTimer, localDataIdleCallback, localDataIntentCleanup, scheduleBackgroundLocalDataLoad, catalog, folderContentsCache, browserApiPending, fetchRepos, fetchExtensions, fetchFolderContents, loadSidebarInitial, getFolderContents, warmConnection, apiAvailable, apiFailureCount, apiProbeTimer, apiProbeInFlight, API_FAILURE_THRESHOLD, API_RECOVERY_DELAY, noteApiSuccess, scheduleApiProbe, noteApiFailure };
