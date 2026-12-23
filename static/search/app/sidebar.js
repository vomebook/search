// Sidebar directory, filters, history, random discovery and quotation.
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
  var relativePath = file && typeof file.storage === "string" && file.storage
    ? file.storage : (folderPath ? folderPath + "/" + fullName : fullName);
  return HF_DATASET_BASE + "/" + repo + "/resolve/main/" + relativePath.split("/").map(encodeURIComponent).join("/");
}

/** @type {Map<string, PagesSearchRecord & {Link: string}>} */
const browserReaderMetadataRecords = new Map();
/** @param {string} url @param {PagesSearchRecord & {Link: string}} record */
function rememberBrowserReaderMetadata(url, record) {
  try {
    const id = new URL(url, location.origin).searchParams.get("id");
    if (!id) return;
    browserReaderMetadataRecords.delete(id);
    browserReaderMetadataRecords.set(id, record);
    while (browserReaderMetadataRecords.size > 256) {
      const oldest = browserReaderMetadataRecords.keys().next().value;
      if (oldest === undefined) break;
      browserReaderMetadataRecords.delete(oldest);
    }
  } catch (_) {}
}

/** @param {string} rawUrl */
function cacheBrowserReaderMetadata(rawUrl) {
  try {
    const id = new URL(rawUrl, location.origin).searchParams.get("id");
    const record = id ? browserReaderMetadataRecords.get(id) : null;
    if (id && record) cacheReaderMetadata(id, buildReaderSourceMetadata(record), true);
  } catch (_) {}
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
/** @type {VoiceOfMLSidebarScrollController | undefined} */
let sidebarScroll;
function getSidebarScroll() {
  return sidebarScroll || (sidebarScroll = VoiceOfMLSidebarScroll.create({
    content: () => DOM.sidebarContent, storageKey: "vomebook-search-sidebar-scroll-v1"
  }));
}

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

async function updateRandomTxtVisibility() {
  return getRandomDiscovery().updateRandomTxtVisibility();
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
    prefetchFolder: (repo, folderPath) => {
      if (!folderPath || (typeof navigator !== "undefined" && navigator.onLine === false)) return;
      const short = String(repo || "").split("/").pop() || "";
      if (!short) return;
      const repoFull = String(repo || "").includes("/") ? String(repo) : "VoiceOfML/" + short;
      catalog.loadStaticContents(repoFull, folderPath).catch(() => {});
    },
    prefetchChildren: (repo, path, folders) => {
      catalog.prefetchStaticChildren(repo, path, folders);
    },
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
    staticContents: (repo, path) => catalog.loadStaticContents(repo, path),
    browserContents: (repo, path) => catalog.browserContents(repo, path),
    localContents: (repo, path) => getFolderContents(repo, path), ensureLocal: (force, silent) => ensureLocalDataLoaded(force, silent),
    cache: folderContentsCache,
    prefetchRepoRoots: repos => {
      catalog.prefetchStaticRepositoryRoots(repos);
    },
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
  const storage = file && typeof file.storage === "string" && file.storage ? file.storage : "";
  const assetPath = storage || (path ? path + "/" + name : name);
  /** @type {PagesSearchRecord & {Link: string}} */
  let record = {
    File: file.name, ...(file.ext === undefined ? {} : { Extension: file.ext }),
    Repo: repo, Folder: path ? path.split("/").filter(Boolean) : [], Link: link,
  };
  record = applyReaderAsset(record, repo, assetPath, link);
  const converted = !!(record.ReaderLink && record.ReaderLink !== link);
  if (["tif", "tiff"].includes(String(record.Extension || "").toLowerCase()) && !converted) return "";
  const readerUrl = VoiceOfMLReader.readerUrl(record, "/search/static/reader.html");
  rememberBrowserReaderMetadata(readerUrl, record);
  return readerUrl;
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
/** @param {string} repoFull @param {string} path */
async function loadStaticFilterTree(repoFull, path) {
  return catalog.loadStaticTree(repoFull, path);
}
/** @param {CatalogSidebarTreeNode[] | null | undefined} nodes @param {string} repoShort */
function decorateLazyFilterFolderTree(nodes, repoShort) {
  return (nodes || []).map(node => {
    const raw = typeof node.path === "string" ? node.path : "";
    const hasChildren = node.hasChildren === true || (Array.isArray(node.children) && node.children.length > 0);
    return /** @type {VoiceOfMLFilterFolder} */ ({
      name: String(node.name || ""),
      path: "@" + repoShort + (raw ? "/" + raw : ""),
      displayPath: raw, repoShort,
      count: typeof node.count === "number" ? node.count : 0,
      hasDirectFiles: node.hasDirectFiles === true,
      hasChildren,
      showSelfToggle: node.showSelfToggle === true,
      children: [],
      lazy: hasChildren,
    });
  });
}
/** @param {VoiceOfMLFilterFolder} node @param {string} relativePath @returns {VoiceOfMLFilterFolder[] | null} */
function rawTreeChildrenAt(node, relativePath) {
  const queue = [node];
  while (queue.length) {
    const current = queue.shift();
    if (!current) continue;
    if ((current.path || "") === relativePath) return current.children || [];
    for (const child of current.children || []) queue.push(child);
  }
  return null;
}
/** @param {VoiceOfMLFilterFolder} node */
async function loadFilterRepoTree(node) {
  const repoShort = /** @type {string} */ (node.repoShort);
  const repoFull = node.repoFull || fullRepoName(repoShort);
  const path = node.isRepoNode ? "" : String(node.displayPath || rawFolderFilterPath(node.path || "") || "");
  let data = null;
  if (STATE.useLocalMode && STATE.dataLoaded) {
    data = await loadLocalFilterTree(repoFull);
  }
  if (!data?.length && (typeof navigator === "undefined" || navigator.onLine !== false)) {
    let staticRoot = null;
    try { staticRoot = await loadStaticFilterTree(repoFull, path); } catch (e) {}
    if (staticRoot) {
      if (node.isRepoNode || !path) {
        node.hasDirectFiles = !!staticRoot.hasDirectFiles;
        node.hasChildren = !!staticRoot.hasChildren;
        node.count = staticRoot.count;
      }
      return decorateLazyFilterFolderTree(staticRoot.children || [], repoShort);
    }
  }
  if (!data?.length) {
    try { data = await catalog.fetchFolderTree(repoShort, repoFull); } catch (e) {}
  }
  if (!data?.length && STATE.useLocalMode && !STATE.dataLoaded) {
    await ensureLocalDataLoaded(false, true);
    if (STATE.dataLoaded) data = await loadLocalFilterTree(repoFull);
  }
  if (!data?.length) {
    try {
      const initial = await loadSidebarInitial(repoShort);
      if (initial && Array.isArray(initial.tree) && initial.tree.length) data = initial.tree;
    } catch (e) {}
  }
  if (!Array.isArray(data)) return null;
  const root = data[0];
  if (node.isRepoNode || !path) node.hasDirectFiles = !!root?.hasDirectFiles;
  const rawChildren = path ? (root ? rawTreeChildrenAt(root, path) : null) : (root?.children || []);
  if (!Array.isArray(rawChildren)) return null;
  return decorateFilterFolderTree(rawChildren, repoShort);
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
    readView: () => ({ routeId: routeRenderId, rightSidebarOpen: STATE.rightSidebarOpen,
      repos: repoList || [], tree: STATE.folderTree || [],
      selectedExtensions: STATE.filterExtensions, apiAvailable: apiAvailable, dataLoaded: STATE.dataLoaded }),
    elements: {extList: DOM.filterExtList},
    tree: sidebarFolderTree,
    publishTree: tree => { STATE.folderTree = tree; STATE.folderTreeCollapsed = STATE.folderTreeCollapsed || {}; },
    lists: sidebarFilterLists, orderedExtensions: ORDERED_EXTENSIONS,
    initial: repo => loadSidebarInitial(repo), loadRootTree: repo => catalog.loadStaticTree(repo, ""), fetchRepos: () => fetchRepos(),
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
    readView: () => ({ dataLoaded: STATE.dataLoaded, useLocalMode: STATE.useLocalMode, repoFull: STATE.repoFull, repo: STATE.repo, mode: STATE.mode }),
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
    showToast: (message, duration) => showToast(message, duration),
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

// Keep declarations visible to later classic host scripts under isolated type checking.
void { getBrowserFileName, getBrowserFileLink, EXT_FILTER_STORAGE_KEY, searchHistoryStore, searchHistory, getSearchHistoryController, saveHistory, rawFolderFilterPath, rawFolderFilterPaths, rawFolderSubtreePaths, mergeFolderFilters, loadStoredExtensionFilters, saveStoredExtensionFilters, addHistoryItem, hideSearchHistory, setupSearchHistory, sidebarScroll, getSidebarScroll, updateSidebarExpandButton, updateSidebarHeader, updateRandomTxtVisibility, sidebarDirectory, sidebarDirectoryView, getSidebarDirectoryView, getSidebarDirectory, refreshSidebarReaderAssets, renderSidebar, renderRepoListItems, getBrowserReaderUrl, cacheBrowserReaderMetadata, renderBrowser, sidebarFilters, sidebarFilterLists, sidebarFolderTree, fullRepoName, folderFilterRepoShort, folderSubtreesForRepos, syncFolderFilterRepos, decorateFilterFolderTree, decorateLazyFilterFolderTree, rawTreeChildrenAt, loadLocalFilterTree, loadStaticFilterTree, loadFilterRepoTree, selectFolderFromResult, selectRepoFromResult, clearFolderFilters, getSidebarFilters, renderFilters, retainFilterRenderingForRoute, renderRepoFilter, renderExtensionFilter, setupExtensionBulkSelection, quotation, setupHitokoto, randomDiscovery, randomReaderRequestId, getRandomDiscovery, getRandomLocal, randomBook, fetchRandomReaderRecord, openReaderRecord, randomTxt, clearAllFilters };
