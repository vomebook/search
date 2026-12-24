/// <reference path="./search-app.d.ts" />
declare const DATA_URL = "/search/data/search_data.json.gz";
declare const API_BASE: string;
declare const MIRROR_HOST = "hf-mirror.com";
/** @param {string} key */
declare function readSearchPreference(key: string): string | null;
/** @param {string} key @param {string} value */
declare function writeSearchPreference(key: string, value: string): void;
declare const HF_DATASET_BASE = "https://huggingface.co/datasets";
declare const WORKER_PROTOCOL_VERSION = 1;
declare const WORKER_REQUEST_TIMEOUT = 10000;
declare const WORKER_LOAD_TIMEOUT = 60000;
declare const SEARCH_REQUEST_TIMEOUT = 10000;
declare const SEARCH_HEADERS_TIMEOUT = 6000;
declare const APPEND_REQUEST_TIMEOUT = 5000;
declare const DOWNLOAD_CHECK_TIMEOUT = 8000;
declare const ORDERED_EXTENSIONS: string[];
declare const FILE_ICON_MAP: Record<string, string | object>;
declare const ICONS: {
    folder: string;
    pdf: string;
    doc: string;
    book: string;
    image: string;
    video: string;
    audio: string;
    archive: string;
    code: string;
    csv: string;
    markdown: string;
    text: string;
    ppt: string;
    xls: string;
    file: string;
    database: string;
};
/** @type {HTMLStyleElement | null} */
declare let sidebarIconStyleSheet: HTMLStyleElement | null;
declare function ensureSidebarIconStyles(): void;
/** @param {string} key */
declare function sidebarIconMarkup(key: string): string;
/** @type {Record<string, number>} */
declare let extensionCounts: Record<string, number>;
/** @type {VoiceOfMLFilterCount[]} */
declare let repoList: VoiceOfMLFilterCount[];
/** @type {string[]} */
declare let extensionList: string[];
/** @type {{available: boolean, count: number, byRepo: Record<string, number>}} */
declare let readerMetadata: {
    available: boolean;
    count: number;
    byRepo: Record<string, number>;
};
/** @type {Promise<Response | null> | null} */
declare let keepalivePending: Promise<Response | null> | null;
declare let lastKeepaliveAt: number;
declare const KEEPALIVE_INTERVAL_MS: number;
declare const KEEPALIVE_MIN_GAP_MS: number;
/** @param {boolean} visible @param {boolean} animate */
declare function setExactSearchSectionVisible(visible: boolean, animate: boolean): void;
/** @param {VoiceOfMLResultRecord} rec */
declare function buildRecordLink(rec: VoiceOfMLResultRecord): string;
/** @param {VoiceOfMLResultRecord} rec */
declare function buildRecordPath(rec: VoiceOfMLResultRecord): string;
declare const readerAssetController: ReaderAssetController;
/** @param {boolean} [deferDecode] */
declare function loadReaderAssets(deferDecode?: boolean): Promise<ReaderAssetMap>;
declare function loadReaderAssetsAfterFirstPaint(): Promise<ReaderAssetMap>;
/** @template {VoiceOfMLResultRecord} T @param {T} record @param {string} repo @param {string} relativePath @param {string} originalLink */
declare function applyReaderAsset<T extends VoiceOfMLResultRecord>(record: T, repo: string, relativePath: string, originalLink: string): T;
/** @param {string} [repo] */
declare function getConvertedReaderRecords(repo?: string): Promise<VoiceOfMLResultRecord[]>;
/** @param {PagesSearchRecord} rec */
declare function getRecordLink(rec: PagesSearchRecord): string;
/** @param {VoiceOfMLResultRecord} rec */
declare function getReaderFolderUrl(rec: VoiceOfMLResultRecord): string;
declare const readerIntentWarming: ReaderIntentWarming;
declare const { cacheReaderMetadata, setup: setupReaderIntentWarming }: ReaderIntentWarming;
/** @param {PagesSearchRecord & {Link: string}} record */
declare function buildReaderSourceMetadata(record: PagesSearchRecord & {
    Link: string;
}): {
    url: string;
    download: string;
    title: string | undefined;
    filename: string;
    extension: string | undefined;
    original_extension: string | undefined;
    repo: string | undefined;
    folder: string[] | null | undefined;
    chapter_manifest: string;
    pdf_document: string;
    ocr_manifest: string;
    ocr_mode: string;
};
/** @param {PagesSearchRecord} rec @param {string} [returnUrl] @param {boolean} [cacheMetadata] */
declare function getReaderLink(rec: PagesSearchRecord, returnUrl?: string, cacheMetadata?: boolean): string;
declare const readerReturnPosition: ReaderReturnController;
declare const readerHost: {
    readonly navigation: ReturnType<SearchReaderNavigationApi['createNavigation']>;
    readonly keys: readonly string[];
    readonly overlay: HTMLIFrameElement | null;
    readonly closing: boolean;
    readonly returnSnapshot: ReaderHostSnapshot | null;
    currentReaderSearchParams(): URLSearchParams;
    normalizeReaderReturnUrl(raw: string): string;
    syncReaderFolderFilter(raw: string): string;
    closeReaderOverlay(focus?: boolean, scroll?: boolean): boolean;
    openReaderOverlay(url: URL, addHistory?: boolean, fromSidebar?: boolean): void;
    reconcileSearchDestination(fromTraversal?: boolean): void;
    restoreReaderOverlay(state: {
        voiceReaderOverlay?: boolean;
        readerUrl?: string;
        searchBaseUrl?: string;
        searchBaseToken?: string;
        searchUrl?: string;
        navVersion?: number;
        navTabId?: string;
        navEntryId?: string;
    } | null): boolean;
    restoreReaderFromLocation(): boolean;
    handleReaderMessage(event: ReaderHostMessage): void;
    navigateToReader(raw: string, returnUrl?: string, fromSidebar?: boolean): boolean;
    restoreReaderFromSession(): void;
};
declare const readerNavigation: {
    parse(raw: string): URL;
    mergeSearchParams(target: string | URL, source: URLSearchParams | string, options?: {
        hashRoute?: boolean;
        keys?: readonly string[];
    }): URL;
    saved(): unknown;
    clear(url: URL): void;
    prepare(raw: string, returnUrl: string): URL;
    remember(url: URL, returnScroll: object, replace?: boolean, options?: {
        searchUrl?: string;
        searchBaseUrl?: string;
        searchBaseToken?: string | null;
    }): void;
    searchLocation(): URL | null;
    defaultSearchUrl(): string;
    stripReaderParam(rawUrl?: string): string;
    readerParamUrl(): URL | null;
    isOwnedReaderState(state: unknown): boolean;
    pruneStaleSession(entryId?: string): void;
    mount(url: URL, deferTitle?: boolean): HTMLIFrameElement | null;
    unmount(keepSpeech?: boolean): HTMLElement | null;
    dismiss(): void;
    showCloseRecovery(raw: string): void;
    replace(raw: string, returnScroll: object): HTMLIFrameElement | null;
    accepts(event: MessageEvent): boolean;
    persistProgress(progress: {
        url?: unknown;
        closeTime?: unknown;
    } | null | undefined): void;
    disposeBackground(): void;
    readonly backgroundReader: HTMLIFrameElement | null;
    readonly readerUrl: string | null;
    readonly reusedMount: boolean;
    readonly returnFocus: HTMLElement | null;
};
/** @param {string} rawUrl */
declare function syncReaderFolderFilter(rawUrl: string): string;
declare function currentReaderSearchParams(): URLSearchParams;
/** @param {string} rawUrl */
declare function normalizeReaderReturnUrl(rawUrl: string): string;
declare function captureReaderReturnScroll(): ReaderReturnPosition | null;
/** @param {ReaderReturnPosition} saved */
declare function readerSearchHandoffReady(saved: ReaderReturnPosition): boolean;
declare function restoreReaderSearchHandoff(): void;
declare function restoreReaderReturnScroll(windowRendered?: boolean, restoreTop?: boolean): void;
declare function closeReaderOverlay(restoreFocus?: boolean, restoreScroll?: boolean): boolean;
/** @param {URL} url @param {boolean} [addHistory] @param {boolean} [fromSidebar] */
declare function openReaderOverlay(url: URL, addHistory?: boolean, fromSidebar?: boolean): void;
/** @param {boolean} [fromTraversal] */
declare function reconcileSearchDestination(fromTraversal?: boolean): void;
/** @param {{voiceReaderOverlay?: boolean, readerUrl?: string, searchBaseUrl?: string, searchBaseToken?: string} | null} state */
declare function restoreReaderOverlay(state: {
    voiceReaderOverlay?: boolean;
    readerUrl?: string;
    searchBaseUrl?: string;
    searchBaseToken?: string;
    searchUrl?: string;
    navVersion?: number;
    navTabId?: string;
    navEntryId?: string;
} | null): boolean;
declare function restoreReaderFromLocation(): boolean;
/** @param {ReaderHostMessage} event */
declare function handleReaderMessage(event: ReaderHostMessage): void;
/** @param {string} rawUrl @param {string} [returnUrl] */
declare function navigateToReader(rawUrl: string, returnUrl?: string, fromSidebar?: boolean): boolean;
declare function restoreReaderFromSession(): void;
/** @param {PagesSearchRecord} rec */
declare function isReadableRecord(rec: PagesSearchRecord): boolean;
/** @param {PagesSearchRecord} rec */
declare function isDefaultReadableRecord(rec: PagesSearchRecord): boolean;
/** @param {PagesSearchRecord} rec */
declare function getRecordPath(rec: PagesSearchRecord): string;
/** @param {string} filename @param {string} link */
declare function buildDownloadUrl(filename: string, link: string): string;
/** @param {string} url */
declare function triggerDownload(url: string): void;
declare const downloadBatches: SearchDownloadBatches;
declare const downloadController: {
    downloadChecks: Map<string, unknown>;
    downloadCheckQueue: unknown[];
    pendingDownloads: Map<string, unknown>;
    checkDownload(link: string, speculative?: boolean, signal?: AbortSignal): Promise<unknown>;
    downloadFile(filename: string, link: string, options?: {
        button?: HTMLElement;
        quiet?: boolean;
        skipCheck?: boolean;
        batch?: {
            cancelled?: boolean;
            abortController?: AbortController;
        };
    }): Promise<boolean>;
    downloadFileDetailed(filename: string, link: string, options?: {
        button?: HTMLElement;
        quiet?: boolean;
        skipCheck?: boolean;
        batch?: {
            cancelled?: boolean;
            abortController?: AbortController;
        };
    }): Promise<"started" | "failed" | "uncertain" | "cancelled">;
    readonly activeDownloadChecks: number;
};
declare const { checkDownload, downloadFile, downloadFileDetailed }: {
    downloadChecks: Map<string, unknown>;
    downloadCheckQueue: unknown[];
    pendingDownloads: Map<string, unknown>;
    checkDownload(link: string, speculative?: boolean, signal?: AbortSignal): Promise<unknown>;
    downloadFile(filename: string, link: string, options?: {
        button?: HTMLElement;
        quiet?: boolean;
        skipCheck?: boolean;
        batch?: {
            cancelled?: boolean;
            abortController?: AbortController;
        };
    }): Promise<boolean>;
    downloadFileDetailed(filename: string, link: string, options?: {
        button?: HTMLElement;
        quiet?: boolean;
        skipCheck?: boolean;
        batch?: {
            cancelled?: boolean;
            abortController?: AbortController;
        };
    }): Promise<"started" | "failed" | "uncertain" | "cancelled">;
    readonly activeDownloadChecks: number;
};
declare function renderDownloadBatch(): void;
declare function getSelectedFiles(): {
    filename: string;
    link: string;
}[];
/** @param {SearchDownloadItem[]} items @param {boolean} [retry] */
declare function startDownloadBatch(items: SearchDownloadItem[], retry?: boolean): void;
declare function setupDownloadIntentWarming(): void;
/** @param {VoiceOfMLSidebarFile} file */
declare function getBrowserFileName(file: VoiceOfMLSidebarFile): string;
/** @param {string} repo @param {string} folderPath @param {PagesSidebarFile} file */
declare function getBrowserFileLink(repo: string, folderPath: string, file: PagesSidebarFile): string;
/** @param {string} url */
declare function openExternalWindow(url: string): Window | null;
declare var EXT_FILTER_STORAGE_KEY: string;
declare const searchHistoryStore: VoiceOfMLSearchHistoryStorePort;
/** @type {ReturnType<typeof VoiceOfMLSearchHistory.create> | undefined} */
declare let searchHistory: ReturnType<typeof VoiceOfMLSearchHistory.create> | undefined;
declare function getSearchHistoryController(): {
    addHistoryItem(query: string): void;
    renderDropdown(): void;
    refreshDropdown(query: string): void;
    hideSearchHistory(restoreFocus?: boolean): void;
    setupSearchHistory(): void;
};
/** @param {string[]} list */
declare function saveHistory(list: string[]): void;
/** @param {string} path */
declare function rawFolderFilterPath(path: string): string;
/** @param {string[] | null | undefined} paths @returns {string[]} */
declare function rawFolderFilterPaths(paths: string[] | null | undefined): string[];
/** @param {string[] | null | undefined} paths @returns {string[]} */
declare function rawFolderSubtreePaths(paths: string[] | null | undefined): string[];
/** @param {string[]} selfs @param {string[]} subtrees */
declare function mergeFolderFilters(selfs: string[], subtrees: string[]): string[];
declare function loadStoredExtensionFilters(): any;
declare function saveStoredExtensionFilters(): void;
/** @param {string} q */
declare function addHistoryItem(q: string): void;
declare function hideSearchHistory(restoreFocus?: boolean): void;
declare function setupSearchHistory(): void;
declare function updateSelectionUI(): void;
/** @param {number} count */
declare function updateMobileSelectedCount(count: number): void;
declare function updateVisibleSelection(): void;
declare function loadData(): Promise<boolean>;
/** @param {PagesCorpusMetadata} metadata */
declare function applyCorpusMetadata(metadata: PagesCorpusMetadata): void;
/** @type {VoiceOfMLCorpusClient | undefined} */
declare var corpusClient: VoiceOfMLCorpusClient | undefined;
declare function getCorpusClient(): VoiceOfMLCorpusClient;
/** @param {string} type @param {Record<string, unknown>} [payload] @param {number} [timeoutMs] @param {AbortSignal | null} [signal] */
declare function corpusWorkerRequest(type: string, payload?: Record<string, unknown>, timeoutMs?: number, signal?: AbortSignal | null): Promise<unknown>;
/** @param {string} url */
declare function toMirrorURL(url: string): string;
/** @param {string} link */
declare function getCopyableLink(link: string): string;
/** @param {PagesSearchParams} params */
declare function doSearchLocal(params: PagesSearchParams): Promise<{
    results: unknown[];
    total: number;
    page: number;
    page_size: number;
    generation: string;
    anchor_index: number | undefined;
}>;
/** @param {unknown} data @param {number} expectedPage @param {number} expectedPageSize */
declare function canSearchStaticFolderResults(params: SearchExecutionParams): boolean;
declare function searchStaticFolderResults(params: SearchExecutionParams): Promise<VoiceOfMLSearchWindowPageData> | null;
declare function isValidSearchResponse(data: unknown, expectedPage: number, expectedPageSize: number): unknown;
/** @type {VoiceOfMLSearchTransport | undefined} */
declare var searchTransport: VoiceOfMLSearchTransport | undefined;
declare function getSearchTransport(): VoiceOfMLSearchTransport;
/** @param {string} cacheKey @param {string} url @param {VoiceOfMLSearchRequestBody} body @param {AbortSignal | null | undefined} signal @param {number} timeoutMs */
declare function fetchSearchPage(cacheKey: string, url: string, body: VoiceOfMLSearchRequestBody, signal: AbortSignal | null | undefined, timeoutMs: number): Promise<VoiceOfMLSearchWindowPageData>;
declare function expireSearchRequests(): void;
/** @param {unknown} error */
declare function noteSearchApiFailure(error: unknown): void;
/** @param {PagesSearchParams} params @param {boolean | undefined} append @param {number} requestId */
declare function doSearchAPI(params: PagesSearchParams, append: boolean | undefined, requestId: number): Promise<boolean>;
/** @param {number} page @param {(VoiceOfMLResultRecord | null | undefined)[]} [results] */
declare function appendSearchResults(page: number, results?: (VoiceOfMLResultRecord | null | undefined)[]): boolean;
declare function deferSearchAppend(): boolean;
/** @param {{results: unknown[], total: number, generation?: string | undefined}} data */
declare function checkSearchPageAppend(data: {
    results: unknown[];
    total: number;
    generation?: string | undefined;
}): boolean;
declare function recoverSearchPageAnchor(): void;
/** @param {{results: unknown[], total: number, page: number, page_size?: number, generation?: string | undefined}} data @param {boolean | undefined} append */
declare function applySearchPage(data: {
    results: unknown[];
    total: number;
    page: number;
    page_size?: number;
    generation?: string | undefined;
}, append: boolean | undefined): boolean;
declare function consumeCachedAppendPage(): boolean;
declare function cancelSearchPrefetch(): void;
declare function cancelActiveSearch(): boolean;
/** @type {ReturnType<typeof VoiceOfMLSearchPrefetch.create> | undefined} */
declare var searchPagePrefetch: ReturnType<typeof VoiceOfMLSearchPrefetch.create> | undefined;
/** @param {string} base @param {VoiceOfMLSearchRequestBody} template */
declare function prefetchSearchPages(base: string, template: VoiceOfMLSearchRequestBody): Promise<void>;
declare function prefetchNextPage(): Promise<void> | Promise<VoiceOfMLSearchWindowPageData> | undefined;
declare function prefetchLocalSearchPage(): Promise<void> | Promise<VoiceOfMLSearchWindowPageData> | undefined;
/** @type {number | null} */
declare let localDataLoadTimer: number | null;
/** @type {number | null} */
declare let localDataIdleCallback: number | null;
declare function scheduleBackgroundLocalDataLoad(): void;
declare const catalog: {
    fetchRepos(): Promise<VoiceOfMLFilterCount[] | null>;
    fetchExtensions(repo: string | null): Promise<VoiceOfMLFilterCount[] | null>;
    fetchFolderTree(repo: string | null, cacheKey?: string | null): Promise<VoiceOfMLFilterFolder[] | null>;
    fetchFolderContents(repo: string | null, path: string): Promise<VoiceOfMLSidebarEntries | null | undefined>;
    loadSidebarInitial(repo: string | null): Promise<VoiceOfMLSidebarEntries | null>;
    loadStaticDirectory(repo: string, path: string): Promise<CatalogSidebarDirectoryRecord | null>;
    loadStaticContents(repo: string, path: string): Promise<VoiceOfMLSidebarEntries | null>;
    loadStaticTree(repo: string, path: string): Promise<CatalogSidebarTreeNode | null>;
    browserContents(repo: string, path: string): VoiceOfMLSidebarEntries | null;
    prefetchStaticDirectory(repo: string, path: string): void;
    prefetchStaticChildren(repo: string, path: string, folders: unknown): void;
    prefetchStaticRepositoryRoots(repos: unknown): void;
    hasStaticDirectory(repo: string, path: string): boolean;
    getFolderContents(repo: string | null, path: string): Promise<VoiceOfMLSidebarEntries | undefined>;
    folderTreeCache: Map<string, VoiceOfMLFilterFolder[]>;
    folderContentsCache: BoundedResponseCache<VoiceOfMLSidebarEntries>;
    sidebarDirectoryCache: BoundedResponseCache<CatalogSidebarDirectoryRecord>;
    sidebarDirectoryPending: Map<string, Promise<CatalogSidebarDirectoryRecord | null>>;
    browserApiPending: Map<string, Promise<VoiceOfMLSidebarEntries | null>>;
    extensionApiCache: Map<string, VoiceOfMLFilterCount[]>;
    extensionApiPending: Map<string, Promise<VoiceOfMLFilterCount[] | null>>;
    repoApiCache: VoiceOfMLFilterCount[] | null;
    repoApiPending: Promise<VoiceOfMLFilterCount[] | null> | null;
};
declare const { folderContentsCache, browserApiPending }: {
    fetchRepos(): Promise<VoiceOfMLFilterCount[] | null>;
    fetchExtensions(repo: string | null): Promise<VoiceOfMLFilterCount[] | null>;
    fetchFolderTree(repo: string | null, cacheKey?: string | null): Promise<VoiceOfMLFilterFolder[] | null>;
    fetchFolderContents(repo: string | null, path: string): Promise<VoiceOfMLSidebarEntries | null | undefined>;
    loadSidebarInitial(repo: string | null): Promise<VoiceOfMLSidebarEntries | null>;
    loadStaticDirectory(repo: string, path: string): Promise<CatalogSidebarDirectoryRecord | null>;
    loadStaticContents(repo: string, path: string): Promise<VoiceOfMLSidebarEntries | null>;
    loadStaticTree(repo: string, path: string): Promise<CatalogSidebarTreeNode | null>;
    browserContents(repo: string, path: string): VoiceOfMLSidebarEntries | null;
    prefetchStaticDirectory(repo: string, path: string): void;
    prefetchStaticChildren(repo: string, path: string, folders: unknown): void;
    prefetchStaticRepositoryRoots(repos: unknown): void;
    hasStaticDirectory(repo: string, path: string): boolean;
    getFolderContents(repo: string | null, path: string): Promise<VoiceOfMLSidebarEntries | undefined>;
    folderTreeCache: Map<string, VoiceOfMLFilterFolder[]>;
    folderContentsCache: BoundedResponseCache<VoiceOfMLSidebarEntries>;
    sidebarDirectoryCache: BoundedResponseCache<CatalogSidebarDirectoryRecord>;
    sidebarDirectoryPending: Map<string, Promise<CatalogSidebarDirectoryRecord | null>>;
    browserApiPending: Map<string, Promise<VoiceOfMLSidebarEntries | null>>;
    extensionApiCache: Map<string, VoiceOfMLFilterCount[]>;
    extensionApiPending: Map<string, Promise<VoiceOfMLFilterCount[] | null>>;
    repoApiCache: VoiceOfMLFilterCount[] | null;
    repoApiPending: Promise<VoiceOfMLFilterCount[] | null> | null;
};
declare function fetchRepos(): Promise<VoiceOfMLFilterCount[] | null>;
/** @param {string | null} repo */
declare function fetchExtensions(repo: string | null): Promise<VoiceOfMLFilterCount[] | null>;
/** @param {string | null} repo @param {string | null} [cacheKey] */
/** @param {string | null} repo @param {string} path */
declare function fetchFolderContents(repo: string | null, path: string): Promise<VoiceOfMLSidebarEntries | null | undefined>;
/** @param {string | null} repo */
declare function loadSidebarInitial(repo: string | null): Promise<VoiceOfMLSidebarEntries | null>;
/** @param {string | null} repo @param {string} path */
declare function getFolderContents(repo: string | null, path: string): Promise<VoiceOfMLSidebarEntries | undefined>;
/** @type {VoiceOfMLSidebarScrollController | undefined} */
declare let sidebarScroll: VoiceOfMLSidebarScrollController | undefined;
declare function getSidebarScroll(): VoiceOfMLSidebarScrollController;
/** @param {string} url @param {number} timeoutMs @param {boolean} [requireOK] */
declare function fetchJsonWithTimeout(url: string, timeoutMs: number, requireOK?: boolean): Promise<any>;
/** @param {string} url @param {number} timeoutMs */
declare function fetchWithTimeout(url: string, timeoutMs: number): Promise<Response>;
/** @param {boolean} [force] */
declare function warmConnection(force?: boolean): Promise<Response | null> | null;
/** @type {PagesSearchState} */
declare const STATE: PagesSearchState;
declare const searchSession: {
    openSearchSessionDB(): Promise<IDBDatabase>;
    persistSearchSession(): Promise<void>;
    restoreSearchSession(): Promise<boolean>;
};
declare const { persistSearchSession, restoreSearchSession }: {
    openSearchSessionDB(): Promise<IDBDatabase>;
    persistSearchSession(): Promise<void>;
    restoreSearchSession(): Promise<boolean>;
};
declare const VSCROLL: SearchVirtualState;
declare let pendingResultEntrance: boolean;
/**
 * The page shell supplies these elements before cacheDOM runs. Two legacy
 * controls are optional and declared nullable in PagesSearchDOM.
 * @template {Element} T
 * @param {string} sel
 * @returns {T}
 */
declare const $: <T extends Element>(sel: string) => T;
/** @type {PagesSearchDOM} */
declare const DOM: PagesSearchDOM;
declare function cacheDOM(): void;
declare function syncSearchInputState(): void;
/** @param {string} value */
declare function setSearchInputValue(value: string): void;
/** @param {string | undefined} ext */
declare function getFileIconType(ext: string | undefined): string | object;
declare let routeInitialized: boolean;
declare let appliedRouteHash: string;
declare let appliedSearchPath: string;
declare function updateSidebarExpandButton(): void;
declare function updateSidebarHeader(): void;
/** @param {string | null | undefined} repo @param {string | undefined} path */
declare function applyBrowserState(repo: string | null | undefined, path: string | undefined): void;
/** @param {string | null} repo @param {string} [path] @param {boolean} [openSidebar] */
declare function navigateFileViewer(repo: string | null, path?: string, openSidebar?: boolean): void | Promise<void>;
declare function closeLeftSidebar(): void;
declare function closeRightSidebar(): void;
/** @param {ReturnType<typeof VoiceOfMLRoute.parse>} route @param {string} previousMode @param {string | null} previousRepo */
declare function applyRouteScope(route: ReturnType<typeof VoiceOfMLRoute.parse>, previousMode: string, previousRepo: string | null): void;
/** @param {VoiceOfMLRouteProjection} projected */
declare function applyRouteToggles(projected: VoiceOfMLRouteProjection): void;
/** @param {VoiceOfMLRouteParams} params */
declare function applyRouteSearchParams(params: VoiceOfMLRouteParams): VoiceOfMLRouteProjection;
/** @param {ReturnType<typeof VoiceOfMLRoute.parse>} route @param {VoiceOfMLRouteProjection} projected @param {string} prevMode */
declare function applyRouteSidebarVisibility(route: ReturnType<typeof VoiceOfMLRoute.parse>, projected: VoiceOfMLRouteProjection, prevMode: string): void;
/** @param {boolean} sameSearchView @param {string} previousPath */
declare function syncAppliedRouteInput(sameSearchView: boolean, previousPath: string): void;
/** @param {boolean} sameSearchView @param {string} previousPath @param {boolean} preserveSameView */
declare function reconcileAppliedRouteSearch(sameSearchView: boolean, previousPath: string, preserveSameView: boolean): boolean;
declare const ROUTER: {
    parse: () => {
        mode: string;
        repo: string | null;
        params: VoiceOfMLRouteParams;
    };
    /** @param {string} mode @param {string | null} [repo] @param {string} [folder] */
    navigate: (mode: string, repo?: string | null, folder?: string) => void;
    apply(preserveSameView?: boolean): void;
    /** @param {{prevMode: string, prevRepo: string | null, previousPath: string, previousBrowserRepo: string | null, sameSearchView: boolean, preserveSameView: boolean, wasSidebarExpanded: boolean, params: VoiceOfMLRouteParams}} view */
    renderAppliedRoute({ prevMode, prevRepo, previousPath, previousBrowserRepo, sameSearchView, preserveSameView, wasSidebarExpanded, params }: {
        prevMode: string;
        prevRepo: string | null;
        previousPath: string;
        previousBrowserRepo: string | null;
        sameSearchView: boolean;
        preserveSameView: boolean;
        wasSidebarExpanded: boolean;
        params: VoiceOfMLRouteParams;
    }): void;
    /** @param {boolean} directoryChanged */
    renderRetainedRoute(directoryChanged: boolean): void;
    updateUI: () => void;
    onModeChanged: () => void;
};
/** @param {unknown} value */
declare function normalizeSearchSort(value: unknown): "name" | "relevance" | "size";
declare function buildSearchURLParams(options?: {}): URLSearchParams;
declare function buildReaderSearchParams(): URLSearchParams;
declare function readRouteState(): {
    mode: string;
    repo: string | null;
    browserRepo: string | null;
    browserPath: string;
    query: string;
    sort: string;
    filterRepos: string[];
    filterExtensions: string[];
    filterFolderSelfs: string[];
    filterFolderSubtrees: string[];
    filterMinSize: number | null;
    filterMaxSize: number | null;
    searchFolders: boolean;
    exact: boolean;
    useLocalMode: boolean;
    recordHistory: boolean;
    useMirrorLinks: boolean;
    leftSidebarOpen: boolean;
    rightSidebarOpen: boolean;
    wide: boolean;
};
/** @type {ReturnType<typeof VoiceOfMLRouter.create> | undefined} */
declare let routeNavigation: ReturnType<typeof VoiceOfMLRouter.create> | undefined;
declare function getRouteNavigation(): {
    sync(): void;
};
declare function syncStateToURL(): void;
/** @param {"left" | "right" | ""} side */
declare function searchDrawerURL(side: "left" | "right" | ""): string;
/** @param {"left" | "right"} side */
declare function rememberSearchDrawerOpen(side: "left" | "right"): void;
declare function closeSearchDrawerHistory(): boolean;
declare function forgetSearchDrawerHistory(): void;
/** @param {PopStateEvent} event */
declare function handleSearchDrawerPopState(event: PopStateEvent): boolean;
declare function restoreSearchDrawerHistory(): void;
declare function adoptSearchHistoryLocation(): void;
declare function syncSearchURL(): void;
/** @param {number} routeId */
declare function renderSidebarAndFiltersDeferred(routeId: number): void;
/** @type {number | null} */
declare let searchTimer: number | null;
declare let searchComposing: boolean;
declare let initialSearchDraft: boolean;
/** @type {VoiceOfMLInputController | undefined} */
declare let searchInputController: VoiceOfMLInputController | undefined;
declare let searchId: number;
declare let searchIntentId: number;
/** @type {AbortController | null} */
declare let searchAbortController: AbortController | null;
/** @type {PagesPrefetchGroup | null} */
declare let searchPrefetchAbortController: PagesPrefetchGroup | null;
declare let searchRequestId: number;
/** @type {number | null} */
declare let filterSearchTimer: number | null;
/** @type {number | null} */
declare let sizeFilterTimer: number | null;
declare let routeRenderId: number;
declare let browserRenderId: number;
declare let apiAvailable: boolean;
declare let apiFailureCount: number;
/** @type {number | null} */
declare let apiProbeTimer: number | null;
declare let apiProbeInFlight: boolean;
declare const API_FAILURE_THRESHOLD = 3;
declare const API_RECOVERY_DELAY = 30000;
/** @type {Promise<boolean> | null} */
declare let localDataPromise: Promise<boolean> | null;
declare const SEARCH_CACHE_TTL: number;
declare const SEARCH_CACHE_MAX = 60;
declare const searchResponseStore: SearchResponseStore;
declare const INITIAL_BASE_URL = "data/initial";
/** @type {BoundedResponseCache<{data: SearchInitialPayload, time: number}>} */
declare const initialPayloadCache: BoundedResponseCache<{
    data: SearchInitialPayload;
    time: number;
}>;
declare function noteApiSuccess(): void;
declare function scheduleApiProbe(): void;
declare function noteApiFailure(): void;
declare function updateRandomTxtVisibility(): Promise<void>;
/** @param {unknown} value */
declare function stableSearchStringify(value: unknown): string | undefined;
declare const resultSnapshots: SearchSnapshotStore;
declare const positionStorage: SearchPositionStorage;
declare const positionPersistence: SearchPositionPersistence;
declare const resultWindows: VoiceOfMLResultWindows;
declare const searchPositionControls: SearchPositionControls;
declare const { setReturnPositionTarget, prepareReturnPosition, updateSearchPositionControls, setup: setupSearchPositionControls }: SearchPositionControls;
/** @param {string} [key] */
declare function getReturnPositionTarget(key?: string): SearchPosition | null;
/** @param {{fromStart: boolean, restorePosition: boolean}} options */
declare function prepareSearchPositionNavigation({ fromStart, restorePosition }: {
    fromStart: boolean;
    restorePosition: boolean;
}): boolean;
declare function snapshotMatchesReturnTarget(snapshot: SearchResultSnapshot | undefined, position: SearchPosition): boolean;
declare function returnToSavedPosition(): boolean;
declare function backToSearchTop(): void;
/** @param {string} value */
declare function jumpToSearchResult(value: string): void;
/** @param {number} requested */
declare function jumpToResult(requested: number): void;
declare let measuredHeightRevision: number;
declare const resultRowRecords: WeakMap<WeakKey, any>;
/** @type {WeakMap<object, {generation?: string, total: number, page: number, page_size?: number | undefined, unverifiedInitial?: boolean}>} */
declare const searchPageMetadata: WeakMap<object, {
    generation?: string;
    total: number;
    page: number;
    page_size?: number | undefined;
    unverifiedInitial?: boolean;
}>;
/** @param {unknown} record */
declare function getSearchPageMetadata(record: unknown): {
    generation?: string;
    total: number;
    page: number;
    page_size?: number | undefined;
    unverifiedInitial?: boolean;
} | undefined;
/** @param {{results: unknown[], total: number, page: number, page_size?: number, generation?: string | undefined}} data */
declare function rememberSearchPageMetadata(data: {
    results: unknown[];
    total: number;
    page: number;
    page_size?: number;
    generation?: string | undefined;
}): void;
/** @param {string} key @param {number} page @param {SearchRecentPageExpected} expected @param {number} [timeoutMs] @param {AbortSignal | null} [signal] */
declare function readRecentSearchPage(key: string, page: number, expected: SearchRecentPageExpected, timeoutMs?: number, signal?: AbortSignal | null): Promise<SearchRecentPage | null>;
/** @param {SearchPosition} position @param {SearchPositionView} view */
declare function saveSearchViewport(position: SearchPosition, view: SearchPositionView): void;
/** @param {string} key */
declare function readSearchViewport(key: string): Promise<SearchPositionViewport | null>;
/** @param {unknown} viewport @param {SearchPosition | null | undefined} position @returns {viewport is SearchPositionViewport} */
declare function validSearchViewport(viewport: unknown, position: SearchPosition | null | undefined): viewport is SearchPositionViewport;
declare function initSearchPositions(): Promise<void>;
declare function rememberDisplayedSearchView(): void;
/** @param {SearchDisplayedView} view */
declare function canCaptureSearchPosition(view: SearchDisplayedView): boolean;
declare function saveSearchPosition(): SearchPosition | null;
declare function setupSearchPositionSaving(): void;
/** @param {string} message @param {boolean} [retry] */
declare function showPositionRestoreStatus(message: string, retry?: boolean): void;
declare const positionRestoration: {
    readonly current: Readonly<SearchPositionRestoreTask> | null;
    readonly entry: number;
    start(key: string, options?: SearchPositionRestoreOptions): boolean;
    cancel(): void;
    resume(canRetry: (key: string, backend: SearchResultBackend | undefined) => boolean): boolean;
    rememberPreviewPage(page: number, data: SearchRecentPage): void;
    claimsPage(page: number): boolean;
};
declare const { cancel: cancelPositionRestore, start: tryRestoreSearchPosition }: {
    readonly current: Readonly<SearchPositionRestoreTask> | null;
    readonly entry: number;
    start(key: string, options?: SearchPositionRestoreOptions): boolean;
    cancel(): void;
    resume(canRetry: (key: string, backend: SearchResultBackend | undefined) => boolean): boolean;
    rememberPreviewPage(page: number, data: SearchRecentPage): void;
    claimsPage(page: number): boolean;
};
/** @param {SearchResultSnapshot["results"]} results */
declare function reconcileValidatedSearchRows(results: SearchResultSnapshot["results"]): void;
/** @param {SearchResultSnapshot} snapshot */
declare function applyValidatedSearchViewport(snapshot: SearchResultSnapshot): void;
/** @param {VoiceOfMLSearchWindowPageData | null | undefined} data @param {number} page @param {number} pageSize @param {VoiceOfMLSearchWindowExpected | null} [expected] */
declare function validatePositionWindowPage(data: VoiceOfMLSearchWindowPageData | null | undefined, page: number, pageSize: number, expected?: VoiceOfMLSearchWindowExpected | null): void;
/** @param {SearchResultSnapshot} snapshot */
declare function openResultWindow(snapshot: SearchResultSnapshot): boolean;
declare function restartResultWindow(): void;
declare function updateResultWindowStatus(): void;
/** @param {unknown} error */
declare function isRecoverableSearchError(error: unknown): boolean;
/** @param {AbortSignal} signal @param {number} delay @param {boolean | number | undefined} local */
declare function waitForSearchRecovery(signal: AbortSignal, delay: number, local: boolean | number | undefined): Promise<void>;
/** @param {PagesWindowQuery} query @param {number} page @param {AbortSignal} signal @param {string | undefined} anchorId @param {() => boolean} [demanded] */
declare function fetchPositionPageWithRecovery(query: PagesWindowQuery, page: number, signal: AbortSignal, anchorId: string | undefined, demanded?: () => boolean): Promise<VoiceOfMLSearchWindowPageData>;
/** @param {VoiceOfMLSearchViewProjection} query */
declare function preferredPositionBackend(query: VoiceOfMLSearchViewProjection): "api" | "local";
/** @param {VoiceOfMLSearchViewProjection} query @param {AbortSignal} signal @param {string} anchorId @param {SearchResultBackend} [backend] */
declare function lookupPositionPage(query: VoiceOfMLSearchViewProjection, signal: AbortSignal, anchorId: string, backend?: SearchResultBackend): Promise<{
    data: VoiceOfMLSearchWindowPageData;
    backend: SearchResultBackend;
}>;
declare function resumeResultRecovery(): void;
declare function refreshResultWindowPlaceholders(): void;
/** @param {string} key @param {boolean} changed */
declare function presentResultWindowFailure(key: string, changed: boolean): void;
/** @param {VoiceOfMLWindowPageAccepted} event */
declare function presentResultWindowPage({ page, indices, pageSize, preview, previewWindow }: VoiceOfMLWindowPageAccepted): void;
/** @param {number} start @param {number} end */
declare function ensureResultWindowPages(start: number, end: number): void;
/** @param {number} index */
declare function createResultWindowPlaceholder(index: number): HTMLDivElement;
/** @param {PagesWindowQuery} query @param {number} page @param {string | undefined} anchorId */
declare function buildPositionPageParams(query: PagesWindowQuery, page: number, anchorId: string | undefined): {
    q: string;
    repos: string[];
    extensions: string[];
    folders: string[];
    folderMatchMode: string;
    folderSelfs: string[];
    folderSubtrees: string[];
    minSize: number | null;
    maxSize: number | null;
    sort: string;
    searchFolders: boolean;
    exact: boolean;
    page: number;
    pageSize: number;
    anchorId?: string | undefined;
};
/** @param {PagesWindowQuery} query @param {number} page @param {AbortSignal} signal @param {string | undefined} anchorId */
declare function fetchPositionPage(query: PagesWindowQuery, page: number, signal: AbortSignal, anchorId: string | undefined): Promise<VoiceOfMLSearchWindowPageData>;
/** @type {VoiceOfMLSearchViewMemo | null} */
declare let searchViewKeyMemo: VoiceOfMLSearchViewMemo | null;
/** @param {readonly (string | number | boolean | null | undefined)[]} current @param {readonly (string | number | boolean | null | undefined)[] | null | undefined} saved */
declare function sameSearchFilterValues(current: readonly (string | number | boolean | null | undefined)[], saved: readonly (string | number | boolean | null | undefined)[] | null | undefined): boolean;
declare function getSearchViewKey(): string;
declare function getHeightMeasurementKey(): string;
/** @param {unknown} result */
declare function getResultStableId(result: unknown): string;
/** @param {unknown} result */
declare function cloneSearchResult(result: unknown): unknown;
/** @param {unknown[]} results @param {unknown[]} page */
declare function extendSearchSnapshotBudget(results: unknown[], page: unknown[]): void;
/** @param {string} [key] */
declare function saveSearchViewSnapshot(key?: string): SearchResultSnapshot | null;
declare function activateSearchView(key?: string): void;
/** @param {SearchSnapshotCloneTask} task @param {number} start @param {number} end @param {boolean} [deferHeights] */
declare function materializeSnapshotRange(task: SearchSnapshotCloneTask, start: number, end: number, deferHeights?: boolean): void;
/** @param {SearchSnapshotCloneTask} task @param {number} index @param {string} measurementKey */
declare function materializedSnapshotRow(task: SearchSnapshotCloneTask, index: number, measurementKey: string): void;
/** @param {SearchSnapshotCloneTask} task */
declare function applySnapshotCloneHeights(task: SearchSnapshotCloneTask): void;
/** @param {boolean} preserveRestore @param {boolean} preserveQueryDraft */
declare function prepareSnapshotReplacement(preserveRestore: boolean, preserveQueryDraft: boolean): boolean;
/** @param {SearchResultSnapshot} snapshot @param {string} key @param {boolean} restoreScroll */
declare function restoreSnapshotGeometry(snapshot: SearchResultSnapshot, key: string, restoreScroll: boolean): void;
/** @param {string} key @param {boolean} [restoreScroll] @param {{preserveRestore?: boolean, preserveQueryDraft?: boolean}} [options] */
declare function restoreSearchViewSnapshot(key: string, restoreScroll?: boolean, { preserveRestore, preserveQueryDraft }?: {
    preserveRestore?: boolean;
    preserveQueryDraft?: boolean;
}): boolean;
/**
 * The store returns the input unchanged or a shallow page clone. Bootstrap also
 * passes partial legacy payloads; the assertion is not field validation.
 * @template T
 * @param {T} data
 * @returns {T}
 */
declare function cloneSearchData<T>(data: T): T;
/** @param {string} key */
declare function getCachedSearchResponse(key: string): VoiceOfMLSearchWindowPageData | null;
declare function cancelPendingSearchCacheWrites(): void;
/** @param {string} key @param {VoiceOfMLSearchWindowPageData} data @param {boolean} [defer] @param {number} [acquiredAt] @param {boolean} [fromInitial] */
declare function setCachedSearchResponse(key: string, data: VoiceOfMLSearchWindowPageData, defer?: boolean, acquiredAt?: number, fromInitial?: boolean): void;
/** @param {number} page */
declare function buildCurrentSearchBody(page: number): VoiceOfMLSearchRequestBody;
/** @param {number} page */
declare function getCurrentSearchCacheKey(page: number): string;
declare function getSearchApiBase(): string;
/** @param {string[] | null | undefined} paths @param {boolean | undefined} foldersNormalized @param {(paths: string[] | null | undefined) => string[]} normalizeRaw @returns {string[]} */
declare function normalizedFolderPaths(paths: string[] | null | undefined, foldersNormalized: boolean | undefined, normalizeRaw: (paths: string[] | null | undefined) => string[]): string[];
/** @param {VoiceOfMLSearchRequestBody} body @param {PagesSearchParams} params @param {boolean} repoScoped @param {boolean | undefined} foldersNormalized */
declare function applySearchBodyCollectionFilters(body: VoiceOfMLSearchRequestBody, params: PagesSearchParams, repoScoped: boolean, foldersNormalized: boolean | undefined): void;
/** @param {PagesSearchParams} params @param {boolean} [repoScoped] @param {boolean} [foldersNormalized] */
declare function buildSearchApiBody(params: PagesSearchParams, repoScoped?: boolean, foldersNormalized?: boolean): VoiceOfMLSearchRequestBody;
declare function readInitialSearchView(): {
    pageSize: number;
    page: number;
    query: string;
    sort: string;
    searchFolders: boolean;
    exact: boolean;
    repoFilters: number;
    extensionFilters: number;
    repoFilterNames: string[];
    folderSelfFilters: number;
    folderSubtreeFilters: number;
    folderSubtreePaths: string[];
    minSize: number | null;
    maxSize: number | null;
    mode: string;
    repo: string | null;
    repoFull: string | null;
};
/** @type {ReturnType<typeof VoiceOfMLSearchBootstrap.create> | undefined} */
declare var searchBootstrap: ReturnType<typeof VoiceOfMLSearchBootstrap.create> | undefined;
/** @returns {ReturnType<typeof VoiceOfMLSearchBootstrap.create>} */
declare function getSearchBootstrap(): ReturnType<typeof VoiceOfMLSearchBootstrap.create>;
/** @type {{key: string, response: Promise<VoiceOfMLSearchWindowPageData>, controller: AbortController, cleanup: () => void} | null} */
declare let startupSearchPage: {
    key: string;
    response: Promise<VoiceOfMLSearchWindowPageData>;
    controller: AbortController;
    cleanup: () => void;
} | null;
declare function cancelStartupSearchPage(): void;
declare function canWarmStartupSearch(): boolean;
declare function startStartupSearchWork(): void;
declare function warmStartupSearchWorker(): void;
/** @param {VoiceOfMLRouteParams} params @param {ReturnType<typeof VoiceOfMLRoute.project>} view */
declare function startStartupSearchPage(params: VoiceOfMLRouteParams, view: ReturnType<typeof VoiceOfMLRoute.project>): void;
/** @param {string} key @param {AbortSignal | undefined} signal */
declare function takeStartupSearchPage(key: string, signal: AbortSignal | undefined): Promise<VoiceOfMLSearchWindowPageData> | null;
declare function canUseInitialSearchPayload(): boolean;
declare function getInitialPayloadUrl(): string;
/** @param {SearchInitialPayload | null} data @param {number} [intent] @param {number | null} [acquiredAt] @returns {boolean} */
declare function applyInitialSearchPayload(data: SearchInitialPayload | null, intent?: number, acquiredAt?: number | null): boolean;
/** @param {SearchInitialPayload} data */
declare function commitInitialSearchPage(data: SearchInitialPayload): {
    results: (PagesSearchRecord | null | undefined)[];
    total: number;
    page: number;
    page_size: number;
    generation: unknown;
};
declare function renderInitialSearchPage(): void;
/** @param {string} searchMode @param {string | null} searchRepo @param {number} [intent] @returns {Promise<boolean>} */
declare function tryInitialSearchPayload(searchMode: string, searchRepo: string | null, intent?: number): Promise<boolean>;
declare function searchWithInitialFallback(): Promise<boolean>;
declare function searchWithInitialFallbackFresh(intent?: number): Promise<boolean>;
/** @param {boolean} triggerSearchAfterLoad @param {boolean} background */
declare function ensureLocalDataLoaded(triggerSearchAfterLoad: boolean, background: boolean): Promise<boolean>;
declare function clearUnavailableSearchResults(): void;
/** @param {boolean} waiting */
declare function renderSearchBackendUnavailable(waiting: boolean): void;
/** @param {string} query @param {{restore?: boolean, record?: boolean, refreshHistory?: boolean, clearResults?: boolean, blur?: boolean, updateInput?: boolean}} [options] */
declare function submitSearchQuery(query: string, { restore, record, refreshHistory, clearResults, blur, updateInput }?: {
    restore?: boolean;
    record?: boolean;
    refreshHistory?: boolean;
    clearResults?: boolean;
    blur?: boolean;
    updateInput?: boolean;
}): void;
/** @param {string} query @param {{updateInput: boolean, clearResults: boolean, record: boolean, refreshHistory: boolean}} options */
declare function applySubmittedQuery(query: string, { updateInput, clearResults, record, refreshHistory }: {
    updateInput: boolean;
    clearResults: boolean;
    record: boolean;
    refreshHistory: boolean;
}): void;
declare function prepareReaderSearch(): void;
declare function initialSearchDraftIsCurrent(): boolean;
/** @param {boolean} current */
declare function finishInitialSearchInput(current: boolean): void;
declare function setupSearchInput(): void;
/** @param {number} [count] */
declare function renderResultsSkeleton(count?: number): void;
declare function clearResultsSkeleton(): void;
/** @param {number} page @returns {PagesSearchParams} */
declare function buildLocalSearchParams(page: number): PagesSearchParams;
declare function ownsAppliedSearchRoute(): boolean;
declare function ownsDisplayedSearchResults(): boolean;
/** @param {boolean} [append] */
declare function classifySearchPage(append?: boolean): "append" | "recover" | "replace" | null;
/** @param {boolean} fromStart @param {boolean} restorePosition */
declare function prepareReplacementSearch(fromStart: boolean, restorePosition: boolean): boolean;
declare function useCachedSearchAppend(): boolean;
declare function clearSearchSelection(): void;
/** @param {boolean} recoveringFirstPage */
declare function resetReplacementSearchResults(recoveringFirstPage: boolean): void;
/** @param {boolean | undefined} append @param {boolean} fromStart @param {boolean} restorePosition */
declare function admitSearchPage(append: boolean | undefined, fromStart: boolean, restorePosition: boolean): boolean;
/** @param {boolean} [append] @param {boolean} [fromStart] @param {boolean} [restorePosition] @param {boolean} [allowFallback] */
declare function doSearch(append?: boolean, fromStart?: boolean, restorePosition?: boolean, allowFallback?: boolean, interactive?: boolean): void;
/** @type {ReturnType<typeof VoiceOfMLSearchExecution.create> | undefined} */
declare var searchExecution: ReturnType<typeof VoiceOfMLSearchExecution.create> | undefined;
declare function getSearchExecution(): {
    execute(params: SearchExecutionParams, append: boolean | undefined, id: number, intent: number, allowFallback?: boolean): void;
    local(params: SearchExecutionParams, append: boolean | undefined, id: number, allowFallback?: boolean): Promise<void>;
};
/** @param {boolean} [append] */
declare function renderSearchPage(append?: boolean): void;
declare function renderResults(animate?: boolean): void;
declare function redrawResults(animate?: boolean): void;
declare function animateVisibleResultRows(): void;
/** @type {ReturnType<typeof VoiceOfMLResultRows.create> | null} */
declare let resultRows: ReturnType<typeof VoiceOfMLResultRows.create> | null;
declare function getResultRows(): {
    buildHTML(record: VoiceOfMLResultRecord, index: number): string;
    createRow(record: VoiceOfMLResultRecord | null | undefined, index: number): HTMLDivElement;
};
/** @type {ReaderAssetMap | null} */
declare let refreshedReaderAssets: ReaderAssetMap | null;
/** @param {PagesSearchRecord} original @param {string} link @param {string} extension @param {ReaderAssetMap | null} assets */
declare function resultReaderRecord(original: PagesSearchRecord, link: string, extension: string, assets: ReaderAssetMap | null): any;
/** @param {PagesSearchRecord} candidate @param {string} link @param {boolean} native */
declare function selectResultReaderRecord(candidate: PagesSearchRecord, link: string, native: boolean): PagesSearchRecord | null;
/** @param {PagesSearchRecord} record @param {boolean} pending */
declare function resultReaderLabel(record: PagesSearchRecord, pending: boolean): "在线播放" | "在线阅读";
/** @param {PagesSearchRecord} original @param {string} [link] @param {ReaderAssetMap | null} [assets] */
declare function getResultReaderAction(original: PagesSearchRecord, link?: string, assets?: ReaderAssetMap | null): {
    record: PagesSearchRecord;
    label: string;
    pending: boolean;
} | {
    record: null;
    label: string;
    pending: boolean;
};
/** @param {ReturnType<typeof getResultReaderAction>} action @param {boolean} [cacheMetadata] */
declare function getResultReaderLink({ record, pending }: ReturnType<typeof getResultReaderAction>, cacheMetadata?: boolean): string;
/** @param {HTMLElement} row @param {PagesSearchRecord} record @param {HTMLElement | null} button @param {ReturnType<typeof getResultReaderAction>} action */
declare function syncResultReaderButton(row: HTMLElement, record: PagesSearchRecord, button: HTMLElement | null, action: ReturnType<typeof getResultReaderAction>): void;
/** @param {Map<number, HTMLElement>} rows @param {(index: number, record: PagesSearchRecord) => void} invalidateHeight */
declare function invalidateOffscreenReaderActionHeights(rows: Map<number, HTMLElement>, invalidateHeight: (index: number, record: PagesSearchRecord) => void): void;
declare function refreshResultReaderActions(): void;
declare function getResultsHTMLCacheKey(): string;
declare function clearResultTemplateCache(key?: string): void;
declare function ensureResultTemplateCache(): void;
/** @param {VoiceOfMLResultRecord | null | undefined} rec @param {number} idx */
declare function createResultRow(rec: VoiceOfMLResultRecord | null | undefined, idx: number): HTMLDivElement;
/** @type {SearchVirtualController | undefined} */
declare let virtualResults: SearchVirtualController | undefined;
declare function getVirtualResults(): SearchVirtualController;
declare function getResultScrollTop(): number;
/** @param {number} value @param {boolean} [restoreWindow] */
declare function setResultScrollTop(value: number, restoreWindow?: boolean): void;
declare function scheduleVirtualRender(scrollIntent?: boolean): void;
declare function renderVisible(): boolean;
declare function ensureHeightTree(): void;
declare function getVirtualTotalHeight(): number;
/** @param {number} index */
declare function getVirtualOffset(index: number): number;
/** @param {number} offset */
declare function findVirtualIndex(offset: number): number;
declare function resetVirtualScrollState(): void;
/** @param {number} len */
declare function ensureVirtualHeights(len: number): void;
declare function refreshVirtualAfterAppend(updateView?: boolean): void;
declare function ensureVirtualViewportCovered(): void;
declare function prepareRouteTransitionResults(): void;
declare let searchAnnouncementTimer: number;
/** @param {string} message @param {string} [resultKey] */
declare function announceSearchStatus(message: string, resultKey?: string): void;
declare function showSettledSearchStatus(): void;
declare function announceSettledSearch(): void;
declare function hasActiveSearchFilters(): number | boolean;
declare function updateStatusBar(): void;
declare function updateFilterCancelButtons(): void;
/** @param {boolean} loading */
declare function setSearchVisualLoading(loading: boolean): void;
/** @param {boolean} clearResults */
declare function prepareFilterChange(clearResults: boolean): void;
declare function doFilterSearch(clearResults?: boolean): void | Promise<boolean>;
declare function scheduleFilterSearch(clearResults?: boolean): void;
declare function updateCurrentResultPosition(): void;
declare function updateLoadInfo(): void;
/** @type {VoiceOfMLSidebarDirectoryController | undefined} */
declare let sidebarDirectory: VoiceOfMLSidebarDirectoryController | undefined;
/** @type {VoiceOfMLSidebarDirectoryPresentation | undefined} */
declare let sidebarDirectoryView: VoiceOfMLSidebarDirectoryPresentation | undefined;
declare function getSidebarDirectoryView(): VoiceOfMLSidebarDirectoryPresentation;
declare function getSidebarDirectory(): VoiceOfMLSidebarDirectoryController;
/** @param {HTMLElement} list @param {string} currentRepo @param {string} path @param {number | undefined} routeId @param {() => VoiceOfMLSidebarEntries | null} readDisplayed */
declare function refreshSidebarReaderAssets(list: HTMLElement, currentRepo: string, path: string, routeId: number | undefined, readDisplayed: () => VoiceOfMLSidebarEntries | null): void;
/** @param {number} [routeId] */
declare function renderSidebar(routeId?: number): void | Promise<void>;
/** @param {VoiceOfMLFilterCount[]} repos */
declare function renderRepoListItems(repos: VoiceOfMLFilterCount[]): void;
/** @param {PagesSidebarFile} file @param {string} repo @param {string} path */
declare function getBrowserReaderUrl(file: PagesSidebarFile, repo: string, path: string): string;
declare function cacheBrowserReaderMetadata(rawUrl: string): void;
/** @param {string} path @param {number} [routeId] */
declare function renderBrowser(path: string, routeId?: number): Promise<void>;
/** @type {VoiceOfMLFilterController | undefined} */
declare let sidebarFilters: VoiceOfMLFilterController | undefined;
/** @type {VoiceOfMLFilterList | undefined} */
declare let sidebarFilterLists: VoiceOfMLFilterList | undefined;
/** @type {VoiceOfMLFolderTree | undefined} */
declare let sidebarFolderTree: VoiceOfMLFolderTree | undefined;
/** @param {string} repoShort */
declare function fullRepoName(repoShort: string): string;
/** @param {string} path */
declare function folderFilterRepoShort(path: string): string;
/** @param {string[]} repos @returns {string[]} */
declare function folderSubtreesForRepos(repos: string[]): string[];
declare function syncFolderFilterRepos(): void;
/** @param {VoiceOfMLFilterFolder[] | null | undefined} nodes @param {string} repoShort @returns {VoiceOfMLFilterFolder[]} */
declare function decorateFilterFolderTree(nodes: VoiceOfMLFilterFolder[] | null | undefined, repoShort: string): VoiceOfMLFilterFolder[];
/** @param {string} repoFull */
declare function loadLocalFilterTree(repoFull: string): Promise<VoiceOfMLFilterFolder[]>;
/** @param {VoiceOfMLFilterFolder} node */
declare function loadFilterRepoTree(node: VoiceOfMLFilterFolder): Promise<VoiceOfMLFilterFolder[] | null>;
declare function decorateLazyFilterFolderTree(nodes: CatalogSidebarTreeNode[] | null | undefined, repoShort: string): VoiceOfMLFilterFolder[];
declare function rawTreeChildrenAt(node: VoiceOfMLFilterFolder, relativePath: string): VoiceOfMLFilterFolder[] | null;
declare function loadStaticFilterTree(repoFull: string, path: string): Promise<CatalogSidebarTreeNode | null>;
/** @param {string | undefined} repoShort @param {string | undefined} folder */
declare function selectFolderFromResult(repoShort: string | undefined, folder: string | undefined): void;
/** @param {string | undefined} repoShort */
declare function selectRepoFromResult(repoShort: string | undefined): void;
declare function clearFolderFilters(): void;
declare function getSidebarFilters(): VoiceOfMLFilterController;
/** @param {number} [routeId] */
declare function renderFilters(routeId?: number): Promise<void>;
/** @param {number} routeId */
declare function retainFilterRenderingForRoute(routeId: number): void;
/** @param {number} [routeId] */
declare function renderRepoFilter(routeId?: number): Promise<void>;
/** @param {number} [routeId] */
declare function renderExtensionFilter(routeId?: number): void | Promise<void>;
declare function setupExtensionBulkSelection(): void;
declare const quotation: {
    setup(): void;
};
declare function setupHitokoto(): void;
/** @type {ReturnType<typeof VoiceOfMLRandomDiscovery.create> | undefined} */
declare let randomDiscovery: ReturnType<typeof VoiceOfMLRandomDiscovery.create> | undefined;
declare var randomReaderRequestId: number;
/** @returns {ReturnType<typeof VoiceOfMLRandomDiscovery.create>} */
declare function getRandomDiscovery(): ReturnType<typeof VoiceOfMLRandomDiscovery.create>;
/** @param {boolean} readerOnly @returns {Promise<VoiceOfMLDiscoveryRecord | null>} */
declare function getRandomLocal(readerOnly: boolean): Promise<VoiceOfMLDiscoveryRecord | null>;
declare function randomBook(): Promise<void>;
/** @param {string} url @param {number} requestId @param {string} returnUrl @returns {Promise<VoiceOfMLDiscoveryRecord | null | undefined>} */
declare function fetchRandomReaderRecord(url: string, requestId: number, returnUrl: string): Promise<VoiceOfMLDiscoveryRecord | null | undefined>;
/** @param {VoiceOfMLDiscoveryRecord | null | undefined} rec @param {string} [returnUrl] @returns {boolean} */
declare function openReaderRecord(rec: VoiceOfMLDiscoveryRecord | null | undefined, returnUrl?: string): boolean;
declare function randomTxt(): Promise<void>;
/** @type {number | undefined} */
declare let toastTimer: number | undefined;
/** @type {number | null} */
declare let scrollLoadTimer: number | null;
/** @type {number | null} */
declare let scrollRecoveryTimer: number | null;
/** @type {Record<number, boolean>} */
declare var selectedIndices: Record<number, boolean>;
declare var lastSelectedIndex: number;
declare function readPagingView(): {
    generation: number;
    loadedPage: number;
    page: number;
    resultCount: number;
    hasMore: boolean;
    loading: boolean;
    suspended: boolean;
    inactive: boolean;
    dragging: boolean;
    scrollTop: number;
    loadedHeight: number;
    viewportHeight: number;
    appendScrollTop: number | null | undefined;
};
declare const pagingStatus: {
    render(view: VoiceOfMLPagingView, recovery: VoiceOfMLPagingRecovery): void;
};
declare const pagingController: VoiceOfMLPagingController;
declare function updatePagingStatus(): void;
declare function resetPagingRecovery(): void;
declare function scheduleBottomLoad(delay?: number, readyPage?: number): void;
/** @param {boolean} success @param {unknown} [error] */
declare function finishPagingAttempt(success: boolean, error?: unknown): void;
declare function retryBottomPage(): void;
declare function maybeLoadNextPage(bottomOnly?: boolean, retry?: boolean): void;
declare function consumeDeferredSearchAppend(): boolean;
declare function recoverScrollState(): void;
declare function recoverSidebarState(): void;
/** @param {number} [delay] */
declare function scheduleScrollRecovery(delay?: number): void;
/** @param {number} [delay] */
declare function scheduleScrollLoad(delay?: number): void;
declare const searchScrollbar: SearchScrollbar;
declare const { updateScrollTrack, updateScrollThumb, setup: setupQuickScroll, cancel: cancelQuickScroll }: SearchScrollbar;
declare function setupVirtualScroll(): void;
/** @type {ReturnType<typeof VoiceOfMLShell.create> | null} */
declare let shell: ReturnType<typeof VoiceOfMLShell.create> | null;
declare function getShell(): {
    toggleTheme(): void;
    applyTheme(): void;
    toggleMobile(): void;
    applyMobileMode(): void;
    toggleLeftSidebar(event?: VoiceOfMLShellEvent): void;
    toggleRightSidebar(event?: VoiceOfMLShellEvent): void;
    closeLeftSidebar(): void;
    closeRightSidebar(): void;
    updateSidebarVisibility(): void;
};
declare function toggleTheme(): void;
declare function applyTheme(): void;
declare function toggleMobile(): void;
declare function applyMobileMode(): void;
declare function autoDetectMobile(): boolean;
/** @param {VoiceOfMLShellEvent} [event] */
declare function toggleLeftSidebar(event?: VoiceOfMLShellEvent): void;
/** @param {VoiceOfMLShellEvent} [event] */
declare function toggleRightSidebar(event?: VoiceOfMLShellEvent): void;
declare function updateSidebarVisibility(): void;
declare let keyboardResultIndex: number;
/** @param {number} index */
declare function focusKeyboardResult(index: number): void;
/** @param {KeyboardEvent} event */
declare function isSearchCompositionKey(event: KeyboardEvent): boolean;
declare function escapeSearch(): void;
/** @param {KeyboardEvent} event @param {Element | null} target */
declare function escapeFocusedSidebar(event: KeyboardEvent, target: Element | null): boolean;
/** @param {Element | null} target */
declare function isSearchEditingTarget(target: Element | null): boolean;
/** @param {KeyboardEvent} event @param {Element | null} target */
declare function handleSearchShortcut(event: KeyboardEvent, target: Element | null): void;
/** @param {KeyboardEvent} event @param {Element | null} target */
declare function handleResultShortcut(event: KeyboardEvent, target: Element | null): void;
/** @param {KeyboardEvent} event */
declare function moveKeyboardResult(event: KeyboardEvent): void;
declare function openKeyboardResult(): void;
declare function setupKeyboard(): void;
declare function clearAllFilters(): void;
/** @type {ReturnType<typeof VoiceOfMLResultInteractions.create> | null} */
declare let resultInteractions: ReturnType<typeof VoiceOfMLResultInteractions.create> | null;
declare function getResultInteractions(): {
    installSelection(): void;
    installDelegation(): void;
};
declare function setupResultDelegation(): void;
declare function init(): Promise<void>;
