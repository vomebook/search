// Owns backend selection, fallback and completion. Intent/cancellation and
// position navigation stay in the host before an attempt enters this module.
(function () {
  const LOCAL_STARTUP_API_FALLBACK_MS = 4000;
  // Interactive typing may fall back to the API quickly while the local corpus
  // keeps loading in the background; restored URL searches keep the longer
  // grace period so a quickly cached corpus still serves them locally.
  const LOCAL_INTERACTIVE_API_FALLBACK_MS = 300;
  /** @param {SearchExecutionDependencies} deps */
  function create(deps) {
    /** @param {number} id @param {number} intent */
    const current = (id, intent) => {
      const view = deps.readView();
      return id === view.searchId && intent === view.intent;
    };
    /** @param {number} id */
    const currentLocal = id => id === deps.readView().searchId;
    /** @param {boolean} waiting */
    function unavailable(waiting) {
      deps.update({ isLoading: waiting });
      deps.visualLoading(waiting);
      deps.clearUnavailableResults();
      deps.renderUnavailable(waiting);
    }
    /** @param {boolean | undefined} append @param {number} id @param {number} intent @param {boolean} allowFallback */
    function apiFailure(append, id, intent, allowFallback) {
      if (!current(id, intent)) return Promise.resolve();
      if (append) {
        deps.update({ page: Math.max(1, deps.readView()._loadedPage) });
        deps.notify("加载更多失败，请重试");
        return Promise.resolve();
      }
      if (!allowFallback) { unavailable(false); return Promise.resolve(); }
      deps.notify("在线搜索失败，正在切换本地搜索...");
      unavailable(true);
      return deps.loadLocal().then(ok => {
        if (!current(id, intent)) return;
        if (!ok) { unavailable(false); return; }
        deps.setLocalMode(true);
        deps.syncURL();
        deps.retry(undefined, false);
      });
    }
    /** @param {Error} err @param {boolean | undefined} append @param {number} id @param {boolean} allowFallback @param {{ pagingError: Error | null }} state */
    function localFailure(err, append, id, allowFallback, state) {
      console.error("Local Worker search failed:", err);
      if (!currentLocal(id)) return;
      if (err.name === "AbortError") return;
      state.pagingError = err;
      if (append) {
        deps.update({ page: Math.max(1, deps.readView()._loadedPage) });
        return;
      }
      deps.update({ dataLoaded: false });
      if (allowFallback && deps.readView().apiAvailable) {
        deps.setLocalMode(false);
        deps.syncURL();
        deps.notify("本地搜索不可用，正在切换在线搜索...");
        deps.update({ isLoading: false });
        deps.retry(undefined, false);
      } else {
        unavailable(false);
        deps.notify("本地搜索不可用");
      }
    }
    /** @param {boolean | undefined} append @param {number} id @param {{ pagingSucceeded: boolean, pagingError: Error | null }} state */
    function finishLocal(append, id, state) {
      if (!currentLocal(id)) return;
      deps.update({ isLoading: false, resultsSkeletonActive: false });
      if (!append) deps.visualLoading(false);
      else deps.updateStatus();
      if (append && (state.pagingSucceeded || state.pagingError)) deps.finishPaging(state.pagingSucceeded, state.pagingError);
      else deps.updatePaging();
    }
    /** @param {SearchExecutionParams} params @param {boolean | undefined} append @param {number} id @param {boolean} [allowFallback] @param {Promise<VoiceOfMLSearchWindowPageData> | null} [initialSearch] */
    async function local(params, append, id, allowFallback = true, initialSearch = null) {
      /** @type {{ pagingSucceeded: boolean, pagingError: Error | null }} */
      const state = { pagingSucceeded: false, pagingError: null };
      if (!currentLocal(id)) return;
      try {
        const data = await (initialSearch || deps.pendingLocal(params.page, append) || deps.searchLocal(params));
        if (!currentLocal(id)) return;
        if (append && !data.results.length && deps.readView().resultCount < data.total) throw new Error("EMPTY_LOCAL_PAGE");
        if (!deps.applyPage(data, append)) return;
        deps.update({ page: deps.readView()._loadedPage });
        state.pagingSucceeded = true;
        deps.renderPage(append);
        deps.prefetch();
        deps.syncURL();
      } catch (error) {
        localFailure(/** @type {Error} */ (error), append, id, allowFallback, state);
      } finally {
        finishLocal(append, id, state);
      }
    }
    /** @param {SearchExecutionParams} params @param {boolean | undefined} append @param {number} id @param {number} intent @param {boolean} allowFallback */
    function api(params, append, id, intent, allowFallback) {
      deps.update({ _resultBackend: "api" });
      const view = deps.readView();
      if (append && view._pendingPage === view.page) {
        deps.update({ isLoading: false });
        return;
      }
      deps.update({ _pendingPage: view.page });
      params.signal = deps.signal(true);
      const requestId = deps.readView().requestId;
      let pagingSucceeded = false;
      /** @type {Error | null} */
      let pagingError = null;
      deps.searchAPI(params, append, requestId).then(applied => {
        if (!applied || !current(id, intent)) return;
        if (deps.readView()._deferredAppendWhileDragging) return;
        deps.update({ page: deps.readView()._loadedPage });
        pagingSucceeded = true;
        deps.renderPage(append);
        deps.prefetch();
        deps.warmConnection();
        deps.syncURL();
      }).catch(err => {
        if (!current(id, intent)) return;
        pagingError = err.name === "AbortError" ? null : err;
        if (err.name === "AbortError") {
          deps.update({ isLoading: false });
          if (append) deps.update({ page: Math.max(1, deps.readView()._loadedPage) });
          if (!append) deps.visualLoading(false);
          return;
        }
        console.warn("API search failed:", err);
        return apiFailure(append, id, intent, allowFallback).then(() => {
          // A successful fallback transfers ownership. If local acquisition
          // failed, keep the original bounded first-page recovery.
          if (!append && allowFallback && current(id, intent) && !deps.readView()._loadedPage)
            deps.update({ hasMore: true });
        });
      }).finally(() => {
        if (current(id, intent)) {
          const deferred = deps.readView()._deferredAppendWhileDragging;
          deps.update({ _pendingPage: 0, isLoading: false, resultsSkeletonActive: false });
          if (!deferred && (pagingSucceeded || pagingError)) deps.finishPaging(pagingSucceeded, pagingError);
          else deps.updatePaging();
          // Keep the pending presentation across the automatic first-page retry
          // gap; the retry replaces the request in place instead of flashing old
          // results between two loading states.
          if (!append && pagingError && deps.retryPending?.()) return;
          if (!append) deps.visualLoading(false);
          else deps.updateStatus();
        }
      });
    }
    /** @param {SearchExecutionParams} params @param {boolean | undefined} append @param {number} id @param {number} intent @param {boolean} allowFallback @param {boolean | undefined} interactive */
    function waitForLocalCorpus(params, append, id, intent, allowFallback, interactive) {
      if (!append) unavailable(true);
      const view = deps.readView();
      let apiFallbackStarted = false;
      /** @type {number | null} */
      let fallbackTimer = null;
      const clearFallbackTimer = () => {
        if (fallbackTimer === null) return;
        clearTimeout(fallbackTimer);
        fallbackTimer = null;
      };
      const loadPromise = deps.loadLocal();
      if (!append && allowFallback && view.apiAvailable &&
          typeof setTimeout === "function" && typeof navigator !== "undefined" && navigator.onLine !== false) {
        // Keep local mode as the preference, but do not make the first search
        // wait indefinitely for a slow multi-megabyte corpus download.
        fallbackTimer = setTimeout(() => {
          fallbackTimer = null;
          if (!current(id, intent) || apiFallbackStarted || deps.readView().dataLoaded) return;
          apiFallbackStarted = true;
          deps.update({ isLoading: true });
          api(params, append, id, intent, true);
        }, interactive ? LOCAL_INTERACTIVE_API_FALLBACK_MS : LOCAL_STARTUP_API_FALLBACK_MS);
      }
      loadPromise.then(ok => {
        clearFallbackTimer();
        if (!current(id, intent) || apiFallbackStarted) return;
        deps.update({ isLoading: false });
        if (ok) deps.retry(append, allowFallback);
        else if (!append && allowFallback && deps.readView().apiAvailable) {
          deps.setLocalMode(false);
          deps.retry(undefined, false);
        } else if (!append) unavailable(false);
        else {
          deps.update({ page: Math.max(1, deps.readView()._loadedPage) });
          deps.finishPaging(false, new Error("LOCAL_UNAVAILABLE"));
        }
      });
    }
    /** @param {SearchExecutionParams} params @param {boolean | undefined} append @param {number} id @param {number} intent @param {boolean} [allowFallback] @param {boolean} [interactive] */
    function execute(params, append, id, intent, allowFallback = true, interactive = false) {
      const view = deps.readView();
      const backend = globalThis.VoiceOfMLSearchExecutionPolicy.backend(view, append);
      if (backend === "api") { api(params, append, id, intent, allowFallback); return; }
      if (backend === "unavailable") {
        deps.update({ isLoading: false, page: view._loadedPage });
        deps.finishPaging(false, new Error("API_UNAVAILABLE"));
        return;
      }
      if (!view.dataLoaded) {
        const staticSearch = deps.staticSearch?.(params) || null;
        if (staticSearch) {
          deps.update({ _resultBackend: "local" });
          void local({ ...params, signal: deps.signal(false) }, append, id, allowFallback, staticSearch);
          return;
        }
        // Interactive searches should not wait for or compete with a cold local corpus
        // download; use the API immediately when available, and fall back to the local
        // loader only if the API request fails.
        if (!append && interactive && allowFallback && view.apiAvailable &&
            (typeof navigator === "undefined" || navigator.onLine !== false)) {
          api(params, append, id, intent, allowFallback);
          return;
        }
        waitForLocalCorpus(params, append, id, intent, allowFallback, interactive);
        return;
      }
      if (view._resultBackend !== "local") deps.clearPrefetch();
      deps.update({ _resultBackend: "local" });
      void local({ ...params, signal: deps.signal(false) }, append, id, allowFallback);
    }
    return { execute, local };
  }
  globalThis.VoiceOfMLSearchExecution = { create };
})();
