/// <reference path="../../../typings/reader-search-controller-strict.d.ts" />

const RESULT_POSITION_ERROR = "搜索结果定位失败，请重试";

// Shared search presentation and task ownership; format matching stays in Reader.
/** @param {ReaderSearchController.Options} options */
export function createReaderSearchController({
  document, runtime, signal, nextGeneration, isCurrent, updateSearch,
  backend, navigation, panel
}) {
  const search = /** @type {{query: string, results: ReaderSearchController.Result[], index: number}} */ (runtime.state.search);
  /** @type {ReaderSearchController.State} */
  const state = {
    page: null, failedPage: null, complete: false, pageLoader: null, highlightsEnabled: false, nativePdfSearch: false
  };
  /** @type {{generation: number, mode: string | null} | null} */
  let initialSearch = null;
  /** @type {number | null} */
  let resultNavigation = null;
  /** @type {ReturnType<typeof setTimeout> | 0} */
  let inputTimer = 0;
  let disposed = false, confirmedNoText = false;
  let searchViewActive = false, closingFromResult = false, closingSearchView = false;
  /** @type {ReaderSearchController.Result[]} */
  let renderedResults = [];
  let renderedOffset = -1;
  /** @type {(() => void)[]} */
  const listeners = [];
  const active = () => !disposed && !signal.aborted;
  /** @param {number} generation */
  const current = generation => active() && isCurrent(generation);
  const busy = () => initialSearch !== null && current(initialSearch.generation);

  const view = document.createElement("section");
  view.id = "full-search-view";
  view.className = "reader-panel-view full-search-view";
  view.dataset.panelView = "full-search";
  view.setAttribute("role", "region");
  view.setAttribute("aria-label", "全文搜索");
  view.hidden = true;
  view.innerHTML =
    '<div class="full-search-bar"><input id="full-search-input" class="full-search-input" type="search" placeholder="搜索正文" aria-label="搜索正文"><button id="full-search-clear" class="icon-button" type="button" aria-label="清除全文搜索" title="清除"><svg class="close-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true" focusable="false"><path d="M6 6l12 12M18 6 6 18"/></svg></button></div><div id="full-search-status" class="full-search-status" role="status">输入关键词搜索正文</div><div class="full-search-nav"><button id="full-search-prev" type="button" disabled>上一个</button><button id="full-search-next" type="button" disabled>下一个</button></div><div id="full-search-results" class="full-search-results"></div>';
  /** @type {HTMLElement} */ (document.querySelector("#history-panel")).insertBefore(view, document.querySelector(".reader-panel-tabs"));
  const button = /** @type {HTMLButtonElement} */ (document.querySelector("#full-search-toggle"));
  button.textContent = "全文搜索";
  button.setAttribute("aria-label", "全文搜索");
  button.setAttribute("aria-controls", view.id);
  button.setAttribute("aria-expanded", "false");
  const input = /** @type {HTMLInputElement} */ (view.querySelector("#full-search-input"));
  const status = /** @type {HTMLElement} */ (view.querySelector("#full-search-status"));
  status.setAttribute("aria-atomic", "true");
  input.setAttribute("aria-describedby", status.id);
  const results = /** @type {HTMLElement} */ (view.querySelector("#full-search-results"));
  const clear = /** @type {HTMLButtonElement} */ (view.querySelector("#full-search-clear"));
  clear.hidden = true;
  const pagination = document.createElement("div");
  pagination.className = "full-search-pagination";
  pagination.hidden = true;
  pagination.innerHTML =
    '<button id="full-search-page-prev" type="button">上一页</button><label>第 <input id="full-search-page" type="number" min="1" value="1" aria-label="搜索结果页码"> 页 <span id="full-search-pages"></span></label><button id="full-search-page-next" type="button">下一页</button>';
  results.before(pagination);
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.id = "full-search-cancel";
  cancel.className = "text-action";
  cancel.textContent = "取消搜索";
  cancel.hidden = true;
  status.after(cancel);
  const retry = document.createElement("button");
  retry.type = "button";
  retry.id = "full-search-retry";
  retry.className = "text-action";
  retry.textContent = "重试搜索";
  retry.hidden = true;
  cancel.after(retry);

  /** @param {EventTarget} target @param {string} type @param {EventListener} callback */
  function listen(target, type, callback) {
    target.addEventListener(type, callback);
    listeners.push(() => target.removeEventListener(type, callback));
  }
  function clearInputTimer() {
    clearTimeout(inputTimer);
    inputTimer = 0;
  }
  /** @param {boolean} open */
  function updateButton(open) {
    button.textContent = open ? "关闭全文搜索" : "全文搜索";
    button.setAttribute("aria-label", button.textContent);
    button.setAttribute("aria-expanded", String(open));
  }
  function updateClear() {
    clear.hidden = !input.value;
  }
  /** @param {number} step */
  const nextResultIndex = step => search.index < 0 ? (step > 0 ? 0 : -1) : search.index + step;
  function updateNavigation() {
    const lockPage = !!state.page && busy();
    for (const [index, row] of Array.from(results.children).entries()) {
      if (index === search.index) row.setAttribute("aria-current", "true");
      else row.removeAttribute("aria-current");
    }
    for (const [selector, step] of /** @type {const} */ ([["#full-search-prev", -1], ["#full-search-next", 1]])) {
      const next = nextResultIndex(step);
      /** @type {HTMLButtonElement} */ (view.querySelector(selector)).disabled = !search.results.length ||
        (lockPage && (next < 0 || next >= search.results.length));
    }
  }
  function updatePagination() {
    const page = state.page;
    pagination.hidden = !page || !page.total;
    if (!page) return;
    const pages = Math.ceil(page.total / page.pageSize);
    const pageInput = /** @type {HTMLInputElement} */ (pagination.querySelector("#full-search-page"));
    pageInput.value = String(Math.floor(page.offset / page.pageSize) + 1);
    pageInput.max = String(Math.max(1, pages));
    pageInput.style.setProperty("--page-width", `${pageInput.max.length}ch`);
    /** @type {HTMLElement} */ (pagination.querySelector("#full-search-pages")).textContent = `/ ${pages}`;
    /** @type {HTMLButtonElement} */ (pagination.querySelector("#full-search-page-prev")).disabled = busy() || page.offset === 0;
    /** @type {HTMLButtonElement} */ (pagination.querySelector("#full-search-page-next")).disabled = busy() || page.offset + page.pageSize >= page.total;
    pageInput.disabled = busy();
  }
  /** @param {ReaderSearchController.Snippet} snippet */
  function snippetDom(snippet) {
    const node = document.createElement("span");
    node.className = "full-search-snippet";
    if (snippet.prefix) node.append(snippet.prefix);
    node.append(snippet.text.slice(0, snippet.matchStart));
    const mark = document.createElement("mark");
    mark.className = "search-match";
    mark.textContent = snippet.text.slice(snippet.matchStart, snippet.matchStart + snippet.matchLength);
    node.append(mark, snippet.text.slice(snippet.matchStart + snippet.matchLength));
    if (snippet.suffix) node.append(snippet.suffix);
    return node;
  }
  /** @param {number} offset */
  function sharedResultPrefix(offset) {
    if (renderedOffset !== offset) return 0;
    const sharedLength = Math.min(results.childElementCount, renderedResults.length, search.results.length);
    let firstChanged = 0;
    while (firstChanged < sharedLength && renderedResults[firstChanged] === search.results[firstChanged]) firstChanged++;
    return firstChanged;
  }
  function render() {
    updatePagination();
    updateNavigation();
    const offset = state.page?.offset || 0;
    if (renderedOffset === offset && results.childElementCount === search.results.length &&
        renderedResults.length === search.results.length &&
        search.results.every((result, index) => result === renderedResults[index])) return;
    // Progress appends rows. Leave the existing buttons attached so focus
    // and an in-flight activation survive a fresh Worker snapshot.
    const firstChanged = sharedResultPrefix(offset);
    while (results.childElementCount > firstChanged) results.lastElementChild?.remove();
    const fragment = document.createDocumentFragment();
    for (let index = firstChanged; index < search.results.length; index++) {
      const result = /** @type {ReaderSearchController.Result} */ (search.results[index]);
      const row = document.createElement("button");
      const location = document.createElement("small");
      row.type = "button";
      row.className = "full-search-result";
      location.className = "full-search-location";
      location.textContent = result.location;
      const rank = document.createElement("span");
      rank.className = "full-search-rank";
      rank.textContent = `${offset + index + 1}.`;
      row.append(rank, location, snippetDom(result.snippet));
      row.addEventListener("click", () => activate(index));
      fragment.appendChild(row);
    }
    results.appendChild(fragment);
    renderedResults = search.results.slice();
    renderedOffset = offset;
  }
  function clearResults(query = search.query) {
    state.page = state.failedPage = state.pageLoader = null;
    state.nativePdfSearch = false;
    updateSearch({ query, results: [], index: -1 });
    render();
  }
  function resetResults(query = search.query) {
    state.complete = false;
    initialSearch = null;
    clearResults(query);
  }
  function resetBackendResults() {
    // A failed OCR scan can have visible partial results and an active jump.
    // Discard those without cancelling the search that will scan native text.
    supersedeSearchNavigation();
    backend.clearMarks();
    clearResults();
    status.textContent = "正在搜索正文…";
  }
  function supersedeSearchNavigation(hasQuery = false) {
    // Blank input must leave restoration and other navigation alone, but may
    // still cancel an unfinished jump to a result that is being cleared.
    if (hasQuery || (resultNavigation !== null && navigation.current(resultNavigation))) navigation.begin();
  }
  function clearHighlights() {
    state.highlightsEnabled = false;
    backend.clearMarks();
  }
  function cancelPending(hasQuery = false) {
    clearInputTimer();
    nextGeneration();
    supersedeSearchNavigation(hasQuery);
    backend.chapterClient()?.cancel();
    backend.pdfClient()?.cancel();
    clearHighlights();
    resetResults();
  }
  function dismissSearch() {
    clearInputTimer();
    const interrupted = busy();
    const mode = initialSearch?.mode;
    const retain = state.complete && search.query === input.value.trim() && resultNavigation === null;
    nextGeneration();
    supersedeSearchNavigation();
    if (!retain) clearHighlights();
    initialSearch = null;
    if (interrupted) {
      if (mode === "epub-chapters") backend.chapterClient()?.cancel();
      else if (mode === "pdf" || mode === "pdf-pages") backend.pdfClient()?.cancel();
      resetResults();
    } else if (resultNavigation !== null) {
      updateSearch({ index: -1 });
      updateNavigation();
    }
    cancel.hidden = retry.hidden = true;
  }
  function close() {
    const restoreFocus = view.contains(document.activeElement);
    const closingButtonFocused = document.activeElement === button;
    dismissSearch();
    closingSearchView = true;
    try { panel.hide(); }
    finally { closingSearchView = false; }
    updateButton(false);
    const hiding = confirmedNoText || button.hidden;
    if ((restoreFocus || (hiding && closingButtonFocused)) && panel.isOpen())
      (hiding ? /** @type {HTMLElement} */ (document.querySelector("#history")) : button).focus({ preventScroll: true });
    if (confirmedNoText) button.hidden = true;
  }
  function resetAvailability() {
    confirmedNoText = false;
  }
  function completeSearch() {
    state.complete = true;
    render();
    const total = state.page?.total ?? search.results.length;
    status.textContent = total ? `${total}${!state.page && total === 100 ? "+" : ""} 个结果` : "未找到正文匹配";
  }
  /** @param {unknown} error */
  function reportSearchFailure(error) {
    const failure = /** @type {{code?: string, message?: string} | null | undefined} */ (error);
    const noText = failure?.code === "READER_NO_SEARCHABLE_TEXT";
    status.textContent = noText ? "此文件没有可搜索文字" : (failure?.message || "正文搜索不可用");
    retry.hidden = noText;
    if (noText) {
      confirmedNoText = true;
      if (!panel.isOpen() || view.hidden) button.hidden = true;
    }
  }
  async function run() {
    if (!active()) return;
    clearInputTimer();
    const query = input.value.trim();
    const generation = nextGeneration();
    backend.pdfClient()?.cancel();
    supersedeSearchNavigation(!!query);
    clearHighlights();
    resetResults(query);
    retry.hidden = true;
    retry.textContent = "重试搜索";
    cancel.hidden = !query;
    if (!query) {
      backend.chapterClient()?.cancel();
      status.textContent = "输入关键词搜索正文";
      return;
    }
    state.highlightsEnabled = true;
    const owner = { generation, mode: backend.mode() };
    initialSearch = owner;
    const ownsSearch = () => initialSearch === owner && current(generation);
    status.textContent = "正在搜索正文…";
    try {
      await backend.search(query, generation);
      if (!ownsSearch()) return;
      completeSearch();
      return generation;
    } catch (error) {
      if (ownsSearch()) reportSearchFailure(error);
    } finally {
      if (ownsSearch()) {
        initialSearch = null;
        updatePagination();
        cancel.hidden = true;
        updateNavigation();
      }
    }
    return undefined;
  }
  /** @param {ReaderSearchController.Page<ReaderSearchController.ChapterResult>} page */
  function applyChapterPage(page) {
    const previous = state.page;
    const selected = search.results[search.index];
    /** @param {ReaderSearchController.ChapterResult} hit */
    const key = hit => `${hit.chapterIndex}:${hit.start}:${hit.length}`;
    /** @type {Map<string, ReaderSearchController.Result>} */
    const existing = new Map();
    if (previous?.offset === page.offset) {
      for (const [index, hit] of previous.results.entries()) {
        const result = search.results[index];
        if ("chapterIndex" in hit && result) existing.set(key(hit), result);
      }
    }
    const results = page.results.map(hit => existing.get(key(hit)) ?? backend.chapterResult(hit));
    state.page = page;
    updateSearch({ results, index: selected ? results.indexOf(selected) : -1 });
  }
  function beginPageLoad() {
    if (!state.page || (!backend.chapterClient() && !state.pageLoader)) return null;
    state.failedPage = null;
    const generation = nextGeneration();
    navigation.begin();
    if (backend.mode() !== "epub-chapters") cancel.hidden = false;
    retry.hidden = true;
    status.textContent = `${state.page.total} 个结果`;
    return generation;
  }
  /** @param {number} offset @param {number} generation */
  function requestResultPage(offset, generation) {
    const loader = state.pageLoader;
    if (loader) return { response: loader(offset, generation), chapter: false };
    const client = backend.chapterClient();
    return client ? { response: client.page(offset), chapter: true } : null;
  }
  /** @param {ReaderSearchController.Page<ReaderSearchController.Result | ReaderSearchController.ChapterResult>} page @param {boolean} chapter */
  function displayLoadedPage(page, chapter) {
    if (chapter) applyChapterPage(/** @type {ReaderSearchController.Page<ReaderSearchController.ChapterResult>} */ (page));
    else {
      state.page = page;
      updateSearch({ results: /** @type {ReaderSearchController.Result[]} */ (page.results), index: -1 });
    }
    render();
    status.textContent = `${page.total} 个结果`;
  }
  /** @param {unknown} error @param {number} generation @param {number} offset @param {boolean | null} selectLast */
  function reportPageFailure(error, generation, offset, selectLast) {
    if (!current(generation)) return;
    status.textContent = /** @type {{message?: string} | null} */ (error)?.message || "搜索结果加载失败";
    state.failedPage = { offset, selectLast };
    retry.textContent = "重试本页";
    retry.hidden = false;
  }
  /** @param {number} offset @param {boolean | null} [selectLast] */
  async function loadPage(offset, selectLast = null) {
    if (!active()) return;
    if (busy()) { updatePagination(); return; }
    const generation = beginPageLoad();
    if (generation === null) return;
    try {
      const request = requestResultPage(offset, generation);
      if (!request) return;
      const page = await request.response;
      if (!current(generation)) return;
      displayLoadedPage(page, request.chapter);
      if (selectLast !== null) await activate(selectLast ? page.results.length - 1 : 0, false);
    } catch (error) {
      reportPageFailure(error, generation, offset, selectLast);
    } finally {
      if (current(generation)) cancel.hidden = true;
    }
  }
  /** @param {ReaderSearchController.Result | undefined} previous */
  function restoreResultSelection(previous) {
    updateSearch({ index: previous ? search.results.indexOf(previous) : -1 });
    updateNavigation();
  }
  /** @param {{message?: string} | null | undefined} failure */
  function resultFailureMessage(failure) {
    return backend.mode() === "epub-chapters" ? failure?.message || RESULT_POSITION_ERROR : RESULT_POSITION_ERROR;
  }
  /** @param {ReaderSearchController.Result} result @param {boolean} closePanel @param {number} panelSerial */
  function revealActivatedResult(result, closePanel, panelSerial) {
    if (status.textContent === RESULT_POSITION_ERROR)
      status.textContent = `${state.page?.total ?? search.results.length} 个结果`;
    if (closePanel && panelSerial === panel.serial()) {
      closingFromResult = true;
      try { panel.close(); }
      finally { closingFromResult = false; }
    } else if (!closePanel) results.children[search.results.indexOf(result)]?.scrollIntoView({ block: "nearest" });
  }
  /** @param {number} index @param {boolean} [closePanel] */
  async function activate(index, closePanel = true) {
    if (!active()) return;
    const result = search.results[index];
    if (!result) return;
    const previous = search.results[search.index];
    const panelSerial = panel.serial();
    const searchGeneration = runtime.currentGeneration("search");
    const generation = navigation.begin();
    resultNavigation = generation;
    const ownsResult = () => navigation.current(generation) && current(searchGeneration) && search.results.includes(result);
    updateSearch({ index });
    updateNavigation();
    try {
      const activated = await backend.activate(result, generation);
      if (!ownsResult()) return;
      if (activated === false) {
        restoreResultSelection(previous);
        status.textContent = RESULT_POSITION_ERROR;
        return;
      }
      revealActivatedResult(result, closePanel, panelSerial);
    } catch (error) {
      const failure = /** @type {{name?: string, message?: string} | null | undefined} */ (error);
      if (failure?.name !== "AbortError" && ownsResult()) {
        restoreResultSelection(previous);
        status.textContent = resultFailureMessage(failure);
      }
      navigation.reportError(error, generation);
    } finally {
      if (resultNavigation === generation) resultNavigation = null;
    }
  }
  /** @param {number} step */
  function move(step) {
    const page = state.page;
    if (page?.total) {
      const next = nextResultIndex(step);
      if (next < 0) return loadPage(page.offset ? page.offset - page.pageSize
        : Math.floor((page.total - 1) / page.pageSize) * page.pageSize, true);
      if (next >= search.results.length) return loadPage(
        page.offset + page.pageSize < page.total ? page.offset + page.pageSize : 0, false);
      return activate(next, false);
    }
    if (search.results.length) return activate((search.index + step + search.results.length) % search.results.length, false);
    return undefined;
  }
  function toggle() {
    if (!active()) return;
    if (panel.isOpen() && !view.hidden) return close();
    panel.show();
    updateButton(true);
    updateClear();
    input.focus();
    // Activating a partial row closes the panel, not the still-owned scan.
    if (search.query !== input.value.trim() || (!state.complete && !busy())) run();
    else if (state.failedPage) retry.hidden = false;
  }
  function queue() {
    if (!active()) return;
    const hasQuery = !!input.value.trim();
    cancelPending(hasQuery);
    cancel.hidden = retry.hidden = true;
    status.textContent = hasQuery ? "正在搜索正文…" : "输入关键词搜索正文";
    inputTimer = setTimeout(run, 180);
  }

  listeners.push(runtime.events.on("state:panel", event => {
    const { panel: state } = /** @type {{panel: {open: boolean, selected: string}}} */ (event);
    const activeView = state.open && state.selected === "full-search";
    if (searchViewActive && !activeView) {
      if (!closingFromResult && !closingSearchView) dismissSearch();
      if (confirmedNoText) button.hidden = true;
    }
    searchViewActive = activeView;
    updateButton(activeView);
  }));

  listen(retry, "click", async () => {
    const failed = state.failedPage;
    // Changing the committed query clears the failed page. Remember its query
    // only across a rebuild, where run() can commit different input.
    if (!failed) return run();
    const needsRebuild = state.pageLoader ? state.pageLoader.needsRebuild?.() : backend.chapterClient()?.failed;
    if (needsRebuild) {
      const query = search.query;
      const generation = await run();
      if (generation === undefined || !current(generation) || !state.complete || search.query !== query) return;
    }
    return loadPage(failed.offset, failed.selectLast);
  });
  listen(cancel, "click", () => {
    cancelPending();
    cancel.hidden = true;
    retry.hidden = false;
    retry.textContent = "重试搜索";
    status.textContent = "搜索已取消";
  });
  listen(/** @type {Element} */ (pagination.querySelector("#full-search-page-prev")), "click", () => {
    return state.page ? loadPage(state.page.offset - state.page.pageSize) : undefined;
  });
  listen(/** @type {Element} */ (pagination.querySelector("#full-search-page-next")), "click", () => {
    return state.page ? loadPage(state.page.offset + state.page.pageSize) : undefined;
  });
  listen(/** @type {Element} */ (pagination.querySelector("#full-search-page")), "change", event => {
    const target = /** @type {HTMLInputElement} */ (event.target);
    if (!state.page || !Number.isFinite(target.valueAsNumber)) return;
    const page = Math.max(1, Math.min(Math.ceil(state.page.total / state.page.pageSize), Math.floor(target.valueAsNumber)));
    const offset = (page - 1) * state.page.pageSize;
    if (offset !== state.page.offset) loadPage(offset);
  });
  listen(button, "click", toggle);
  listen(input, "input", event => { updateClear(); if (!/** @type {InputEvent} */ (event).isComposing) queue(); });
  listen(input, "focus", panel.focus);
  listen(input, "compositionend", queue);
  listen(clear, "click", () => { input.value = ""; updateClear(); run(); input.focus(); });
  listen(/** @type {Element} */ (view.querySelector("#full-search-prev")), "click", () => move(-1));
  listen(/** @type {Element} */ (view.querySelector("#full-search-next")), "click", () => move(1));

  function dispose() {
    if (disposed) return;
    disposed = true;
    initialSearch = null;
    clearInputTimer();
    for (const remove of listeners.splice(0)) remove();
    renderedResults = [];
    state.page = state.failedPage = state.pageLoader = null;
  }
  return Object.freeze({
    state, elements: Object.freeze({ view, button, input, status, results, cancel, retry }),
    render, applyChapterPage, run, close, resetAvailability, resetBackendResults, activate, move, dispose
  });
}
