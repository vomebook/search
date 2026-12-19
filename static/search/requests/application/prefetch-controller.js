// Owns an API prefetch group's queue, disk waits and concurrency. The host
// shares only its cancellation slot with local prefetch and commits page data.
(function () {
  /** @param {VoiceOfMLSearchPrefetchDependencies} deps */
  function create(deps) {
    /** @type {WeakMap<VoiceOfMLSearchPrefetchGroup, "waiting" | "ready">} */
    const firstPaint = new WeakMap();
    /** @param {VoiceOfMLSearchPrefetchGroup} controller @param {{loadedPage: number}} view */
    function promoteNextPage(controller, view) {
      const promoted = controller.cacheWaits.get(view.loadedPage + 1);
      if ((() => { const v = (promoted); return /** @type {any} */ ([() => v, () => (!/** @type {any} */ (promoted).urgent)][Number(Boolean(v))])(); })()) /** @type {any} */ (promoted).controller.abort();
    }
    /** @param {VoiceOfMLSearchPrefetchGroup} controller @param {number} loadedPage */
    function pruneAttemptedPages(controller, loadedPage) {
      for (const page of controller.attempted) if (page <= loadedPage) controller.attempted.delete(page);
    }
    /** @param {VoiceOfMLSearchPrefetchGroup} controller @param {() => void} pump */
    function scheduleFirstPaint(controller, pump) {
      if (firstPaint.has(controller)) return;
      firstPaint.set(controller, "waiting");
      requestAnimationFrame(() => setTimeout(() => {
        firstPaint.set(controller, "ready");
        pump();
      }, 0));
    }
    /** @param {string} base @param {VoiceOfMLSearchRequestBody} template */
    function prefetch(base, template) {
      const key = deps.readView().key, groupKey = base + "|" + deps.stringify(template);
      let controller = deps.getGroup();
      if ((() => { const v = ((() => { const v = (!controller); return /** @type {any} */ ([() => (/** @type {any} */ (controller).signal.aborted), () => v][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => (/** @type {any} */ (controller).groupKey !== groupKey), () => v][Number(Boolean(v))])(); })()) {
        controller?.abort();
        controller = Object.assign(new AbortController(), {
          groupKey, active: new Map(), attempted: new Set(), cacheWaits: new Map(),
        });
        deps.setGroup(controller);
      }
      const current = () => (() => { const v = ((() => { const v = (deps.getGroup() === controller); return /** @type {any} */ ([() => v, () => (!/** @type {any} */ (controller).signal.aborted)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (key === deps.readView().key)][Number(Boolean(v))])(); })();
      const pump = () => {
        const view = deps.readView();
        if ((() => { const v = (!current()); return /** @type {any} */ ([() => (view.inactive), () => v][Number(Boolean(v))])(); })()) return;
        promoteNextPage(/** @type {any} */ (controller), view);
        const last = Math.min(Math.ceil(view.total / view.pageSize), view.loadedPage + 3);
        pruneAttemptedPages(/** @type {any} */ (controller), view.loadedPage);
        for (let page = view.loadedPage + 1; (() => { const v = (page <= last); return /** @type {any} */ ([() => v, () => (/** @type {any} */ (controller).active.size < 2)][Number(Boolean(v))])(); })(); page++) {
          if ((() => { const v = (deps.hasPage(page)); return /** @type {any} */ ([() => (/** @type {any} */ (controller).attempted.has(page)), () => v][Number(Boolean(v))])(); })()) continue;
          // Keep page 2 in the first turn. Open the extra slot after the
          // foreground frame, or immediately if foreground has reached page 2.
          if ((() => { const v = ((() => { const v = (view.loadedPage === 1); return /** @type {any} */ ([() => v, () => (page > 2)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (firstPaint.get(/** @type {any} */ (controller)) !== "ready")][Number(Boolean(v))])(); })()) {
            scheduleFirstPaint(/** @type {any} */ (controller), pump);
            break;
          }
          /** @type {any} */ (controller).attempted.add(page);
          const body = Object.assign({}, template, {page});
          const cacheKey = base + "|" + deps.stringify(body);
          const expected = (() => { const v = (view.generation); return /** @type {any} */ ([() => (null), () => ({generation: view.generation, total: view.total, query: {pageSize: view.pageSize}})][Number(Boolean(v))])(); })();
          const task = (async () => {
            let data = deps.getCached(cacheKey);
            if ((() => { const v = ((() => { const v = (data); return /** @type {any} */ ([() => v, () => (expected)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => ((() => { const v = (/** @type {any} */ (data).generation !== expected.generation); return /** @type {any} */ ([() => (/** @type {any} */ (data).total !== expected.total), () => v][Number(Boolean(v))])(); })())][Number(Boolean(v))])(); })()) {
              deps.evictCached(cacheKey); data = null;
            }
            if ((() => { const v = (!data); return /** @type {any} */ ([() => v, () => (expected)][Number(Boolean(v))])(); })()) {
              const wait = { controller: new AbortController(), urgent: page === deps.readView().loadedPage + 1 };
              /** @type {any} */ (controller).cacheWaits.set(page, wait);
              try { data = await deps.readRecent(key, page, expected, (() => { const v = (wait.urgent); return /** @type {any} */ ([() => (150), () => (25)][Number(Boolean(v))])(); })(), wait.controller.signal); }
              finally { /** @type {any} */ (controller).cacheWaits.delete(page); }
            }
            if (!current()) return;
            if (!data) data = await deps.fetchPage(cacheKey, base, body, /** @type {any} */ (controller).signal);
            if (!current()) return;
            deps.validate(data, page, body.page_size, expected);
            deps.acceptPage(page, data);
            deps.scheduleReady(page);
            deps.writeCached(cacheKey, data);
          })().catch(error => {
            if (current()) deps.onFailure(error);
          }).finally(() => { /** @type {any} */ (controller).active.delete(page); pump(); });
          /** @type {any} */ (controller).active.set(page, task);
        }
      };
      pump();
      return (() => { const v = (/** @type {any} */ (controller).active.get(deps.readView().loadedPage + 1)); return /** @type {any} */ ([() => (Promise.resolve()), () => v][Number(Boolean(v))])(); })();
    }
    return { prefetch };
  }
  globalThis.VoiceOfMLSearchPrefetch = { create };
})();
