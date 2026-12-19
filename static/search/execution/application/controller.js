// Owns backend selection, fallback and completion. Intent/cancellation and
// position navigation stay in the host before an attempt enters this module.
(function () {
  /** @param {SearchExecutionDependencies} deps */
  function create(deps) {
    /** @param {number} id @param {number} intent */
    const current = (id, intent) => {
      const view = deps.readView();
      return (() => { const v = (id === view.searchId); return /** @type {any} */ ([() => v, () => (intent === view.intent)][Number(Boolean(v))])(); })();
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
      if ((() => { const v = (allowFallback); return /** @type {any} */ ([() => v, () => (deps.readView().apiAvailable)][Number(Boolean(v))])(); })()) {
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
      if ((() => { const v = (append); return /** @type {any} */ ([() => v, () => ((() => { const v = (state.pagingSucceeded); return /** @type {any} */ ([() => (state.pagingError), () => v][Number(Boolean(v))])(); })())][Number(Boolean(v))])(); })()) deps.finishPaging(state.pagingSucceeded, state.pagingError);
      else deps.updatePaging();
    }
    /** @param {SearchExecutionParams} params @param {boolean | undefined} append @param {number} id @param {boolean} [allowFallback] */
    async function local(params, append, id, allowFallback = true) {
      /** @type {{ pagingSucceeded: boolean, pagingError: Error | null }} */
      const state = { pagingSucceeded: false, pagingError: null };
      if (!currentLocal(id)) return;
      try {
        const data = await ((() => { const v = (deps.pendingLocal(params.page, append)); return /** @type {any} */ ([() => (deps.searchLocal(params)), () => v][Number(Boolean(v))])(); })());
        if (!currentLocal(id)) return;
        if ((() => { const v = ((() => { const v = (append); return /** @type {any} */ ([() => v, () => (!data.results.length)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (deps.readView().resultCount < data.total)][Number(Boolean(v))])(); })()) throw new Error("EMPTY_LOCAL_PAGE");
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
      if ((() => { const v = (append); return /** @type {any} */ ([() => v, () => (view._pendingPage === view.page)][Number(Boolean(v))])(); })()) {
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
        if ((() => { const v = (!applied); return /** @type {any} */ ([() => (!current(id, intent)), () => v][Number(Boolean(v))])(); })()) return;
        if (deps.readView()._deferredAppendWhileDragging) return;
        deps.update({ page: deps.readView()._loadedPage });
        pagingSucceeded = true;
        deps.renderPage(append);
        deps.prefetch();
        deps.warmConnection();
        deps.syncURL();
      }).catch(err => {
        if (!current(id, intent)) return;
        pagingError = (() => { const v = (err.name === "AbortError"); return /** @type {any} */ ([() => (err), () => (null)][Number(Boolean(v))])(); })();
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
          if ((() => { const v = ((() => { const v = ((() => { const v = (!append); return /** @type {any} */ ([() => v, () => (allowFallback)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (current(id, intent))][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (!deps.readView()._loadedPage)][Number(Boolean(v))])(); })())
            deps.update({ hasMore: true });
        });
      }).finally(() => {
        if (current(id, intent)) {
          deps.update({ _pendingPage: 0, isLoading: false, resultsSkeletonActive: false });
          if (!append) deps.visualLoading(false);
          else deps.updateStatus();
          if ((() => { const v = (!deps.readView()._deferredAppendWhileDragging); return /** @type {any} */ ([() => v, () => ((() => { const v = (pagingSucceeded); return /** @type {any} */ ([() => (pagingError), () => v][Number(Boolean(v))])(); })())][Number(Boolean(v))])(); })()) deps.finishPaging(pagingSucceeded, pagingError);
          else deps.updatePaging();
        }
      });
    }
    /** @param {SearchExecutionParams} params @param {boolean | undefined} append @param {number} id @param {number} intent @param {boolean} [allowFallback] */
    function execute(params, append, id, intent, allowFallback = true) {
      const view = deps.readView();
      const backend = globalThis.VoiceOfMLSearchExecutionPolicy.backend(view, append);
      if (backend === "api") { api(params, append, id, intent, allowFallback); return; }
      if (backend === "unavailable") {
        deps.update({ isLoading: false, page: view._loadedPage });
        deps.finishPaging(false, new Error("API_UNAVAILABLE"));
        return;
      }
      if (!view.dataLoaded) {
        if (!append) unavailable(true);
        deps.loadLocal().then(ok => {
          if (!current(id, intent)) return;
          deps.update({ isLoading: false });
          if (ok) deps.retry(append, allowFallback);
          else if ((() => { const v = ((() => { const v = (!append); return /** @type {any} */ ([() => v, () => (allowFallback)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (deps.readView().apiAvailable)][Number(Boolean(v))])(); })()) {
            deps.setLocalMode(false);
            deps.retry(undefined, false);
          } else if (!append) unavailable(false);
          else {
            deps.update({ page: Math.max(1, deps.readView()._loadedPage) });
            deps.finishPaging(false, new Error("LOCAL_UNAVAILABLE"));
          }
        });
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
