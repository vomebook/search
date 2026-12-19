// Owns the displayed sparse window and its page lifecycle. The host supplies
// transport, persistence and the presentation of accepted pages.
(function () {
  const MAX_PENDING = 3;

  /** @param {AbortSignal} signal @param {number} delay @param {boolean | number | undefined} local */
  function waitForRecovery(signal, delay, local) {
    return /** @type {Promise<void>} */ (new Promise((resolve, reject) => {
      let elapsed = false;
      const cleanup = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        document.removeEventListener("visibilitychange", ready);
        window.removeEventListener("online", ready);
        window.removeEventListener("pageshow", ready);
      };
      const abort = () => { cleanup(); reject(new DOMException("Cancelled", "AbortError")); };
      const ready = () => {
        if ((() => { const v = ((() => { const v = (elapsed); return /** @type {any} */ ([() => v, () => (!document.hidden)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => ((() => { const v = (local); return /** @type {any} */ ([() => (navigator.onLine), () => v][Number(Boolean(v))])(); })())][Number(Boolean(v))])(); })()) { cleanup(); resolve(); }
      };
      const timer = setTimeout(() => { elapsed = true; ready(); }, delay);
      signal.addEventListener("abort", abort, { once: true });
      document.addEventListener("visibilitychange", ready);
      window.addEventListener("online", ready);
      window.addEventListener("pageshow", ready);
      if (signal.aborted) abort();
    }));
  }

  /** @param {VoiceOfMLWindowRecoveryDependencies} deps @param {VoiceOfMLSearchViewProjection} query
   * @param {number} page @param {AbortSignal} signal @param {string | undefined} anchorId @param {() => boolean} demanded */
  async function fetchWithRecovery(deps, query, page, signal, anchorId, demanded = () => true) {
    for (let attempt = 0; ; attempt++) {
      if (signal.aborted) throw new DOMException("Cancelled", "AbortError");
      try { return await deps.fetchPage(query, page, signal, anchorId); }
      catch (error) {
        if ((() => { const v = ((() => { const v = ((() => { const v = (signal.aborted); return /** @type {any} */ ([() => (attempt >= 2), () => v][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => (!demanded()), () => v][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => (!deps.isRecoverable(error)), () => v][Number(Boolean(v))])(); })()) throw error;
        await deps.wait(signal, (attempt + 1) * 750, deps.isLocal(query));
      }
    }
  }

  /** @param {VoiceOfMLWindowRequest | Promise<VoiceOfMLSearchWindowPageData | null>} pending
   * @param {boolean} prefetch */
  function promotePendingRequest(pending, prefetch) {
    // A preview only reads disk; it has no transport or retry to promote.
    if ((() => { const v = ((() => { const v = (!prefetch); return /** @type {any} */ ([() => v, () => ("demanded" in pending)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (!/** @type {any} */ (pending).demanded)][Number(Boolean(v))])(); })()) {
      /** @type {any} */ (pending).demanded = true;
      /** @type {any} */ (pending).diskWait.abort();
    }
    return pending;
  }

  /** @param {VoiceOfMLResultWindow} window @param {number} page @param {boolean} prefetch */
  function pageRequestBlocked(window, page, prefetch) {
    if ((() => { const v = (prefetch); return /** @type {any} */ ([() => v, () => (window.prefetchFailures?.has(page))][Number(Boolean(v))])(); })()) return true;
    return (() => { const v = ((() => { const v = (window.pending.size >= MAX_PENDING); return /** @type {any} */ ([() => (window.failures.has(page)), () => v][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => (window.invalid), () => v][Number(Boolean(v))])(); })();
  }

  /** @param {VoiceOfMLWindowRequestDependencies} deps @param {VoiceOfMLResultWindow} window
   * @param {number} page @param {boolean} prefetch */
  function requestPage(deps, window, page, prefetch = false) {
    if (window.prefetched?.has(page)) return Promise.resolve(window.prefetched.get(page));
    const pending = window.pending.get(page);
    if (pending) return promotePendingRequest(pending, prefetch);
    if (pageRequestBlocked(window, page, prefetch)) return Promise.resolve(null);
    const diskWait = new AbortController();
    const releaseDisk = () => diskWait.abort();
    window.controller.signal.addEventListener("abort", releaseDisk, { once: true });
    if (window.controller.signal.aborted) releaseDisk();
    const request = /** @type {VoiceOfMLWindowRequest} */ ((async () => {
      const cached = await deps.readRecent(window.key, page, window, (() => { const v = (prefetch); return /** @type {any} */ ([() => (25), () => (150)][Number(Boolean(v))])(); })(), diskWait.signal);
      if (!deps.isCurrent(window)) return null;
      return (() => { const v = (cached); return /** @type {any} */ ([() => (deps.fetchPage(window.query, page, window.controller.signal, undefined, () => request.demanded)), () => v][Number(Boolean(v))])(); })();
    })().then(data => {
      if (!data) return null;
      deps.validate(data, page, window.query.pageSize, window);
      return data;
    }).finally(() => {
      window.controller.signal.removeEventListener("abort", releaseDisk);
      window.pending.delete(page);
      if (deps.isCurrent(window)) deps.scheduleRender();
    }));
    window.pending.set(page, request);
    request.demanded = !prefetch;
    request.diskWait = diskWait;
    return request;
  }

  /** @param {VoiceOfMLResultWindow} window @param {() => boolean} current
   * @param {(page: number) => Promise<boolean>} load @param {() => void} update */
  async function retryFailed(window, current, load, update) {
    if (window.retrying) return;
    window.retrying = true;
    try {
      for (const page of [...window.failures.keys()]) {
        while ((() => { const v = ((() => { const v = (window.pending.size >= MAX_PENDING); return /** @type {any} */ ([() => v, () => (current())][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (!window.invalid)][Number(Boolean(v))])(); })())
          await Promise.race([...window.pending.values()].map(request => request.catch(() => null)));
        if ((() => { const v = (!current()); return /** @type {any} */ ([() => (window.invalid), () => v][Number(Boolean(v))])(); })()) break;
        if (!window.failures.delete(page)) continue;
        await load(page);
      }
    } finally {
      window.retrying = false;
      if (current()) update();
    }
  }

  /** @param {VoiceOfMLResultWindowHost} host */
  function create(host) {
    /** @type {VoiceOfMLManagedResultWindow | null} */
    let current = null;

    /** @param {VoiceOfMLResultWindow} owner */
    const isCurrent = owner => (() => { const v = ((() => { const v = ((() => { const v = (owner === current); return /** @type {any} */ ([() => v, () => (/** @type {any} */ (current).results === host.results())][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (owner.key === host.currentKey())][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (!owner.controller.signal.aborted)][Number(Boolean(v))])(); })();
    const requestHost = { readRecent: host.readRecent, fetchPage: host.fetchPage, validate: host.validate,
      scheduleRender: host.scheduleRender, isCurrent };

    // The restoration owner clears both lifetimes before aborting either one.
    function detach() {
      const previous = current;
      current = null;
      return previous?.controller;
    }

    /** @param {VoiceOfMLWindowSavedState} saved @param {string} key @param {number} total @param {VoiceOfMLWindowQuery} query */
    function open(saved, key, total, query) {
      const previous = current;
      const next = { ...saved, key, total, query, results: host.results(), pages: new Set(saved.pages),
        pending: new Map(), failures: new Map(), controller: new AbortController() };
      current = next;
      previous?.controller.abort();
      // Abort listeners may synchronously install another window. A route can
      // also be transitioning, so the key check belongs at page admission.
      return (() => { const v = (current === next); return /** @type {any} */ ([() => v, () => (next.results === host.results())][Number(Boolean(v))])(); })();
    }

    /** @param {VoiceOfMLManagedResultWindow} owner @param {number} page */
    function canRequest(owner, page) {
      return (() => { const v = ((() => { const v = ((() => { const v = ((() => { const v = (isCurrent(owner)); return /** @type {any} */ ([() => v, () => (!owner.invalid)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (!owner.pages.has(page))][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (page >= 1)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (page <= Math.ceil(owner.total / owner.query.pageSize))][Number(Boolean(v))])(); })();
    }

    /** @param {VoiceOfMLManagedResultWindow} owner @param {number} page
     * @param {unknown[]} records @param {VoiceOfMLCachedWindowPage} [preview] */
    function acceptPage(owner, page, records, preview) {
      const { pageSize } = owner.query;
      const start = (page - 1) * pageSize;
      // Preview pages can fill holes in the displayed prefix, never replace it.
      if ((() => { const v = (preview); return /** @type {any} */ ([() => v, () => (start + records.length > owner.results.length)][Number(Boolean(v))])(); })()) return;
      /** @type {number[]} */
      const indices = [];
      records.forEach((record, offset) => {
        const index = start + offset;
        if ((() => { const v = (preview); return /** @type {any} */ ([() => v, () => (owner.results[index])][Number(Boolean(v))])(); })()) return;
        owner.results[index] = record;
        indices.push(index);
      });
      owner.pages.add(page);
      if (!preview) {
        owner.prefetched?.delete(page);
        owner.failures.delete(page);
      }
      owner.count += (() => { const v = (preview); return /** @type {any} */ ([() => (records.length), () => (indices.length)][Number(Boolean(v))])(); })();
      host.accepted({ page, indices, pageSize, ...((() => { const v = (preview); return /** @type {any} */ ([() => ({}), () => ({preview})][Number(Boolean(v))])(); })()) });
    }

    /** @param {VoiceOfMLManagedResultWindow} owner @param {number} page */
    function canPreviewPage(owner, page) {
      return (() => { const v = ((() => { const v = ((() => { const v = ((() => { const v = (canRequest(owner, page)); return /** @type {any} */ ([() => v, () => (owner.generation)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (!owner.pending.has(page))][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (owner.pending.size < MAX_PENDING)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (!owner.missingPages?.has(page))][Number(Boolean(v))])(); })();
    }

    /** @param {VoiceOfMLManagedResultWindow} owner @param {number} first @param {number} last */
    function loadPreviewRange(owner, first, last) {
      for (let page = first; page <= last; page++) void loadPreview(owner, page);
    }

    /** @param {VoiceOfMLManagedResultWindow} owner @param {number} page */
    async function loadPreview(owner, page) {
      if (!canPreviewPage(owner, page)) return;
      const request = host.readRecent(owner.key, page, owner, 150, owner.controller.signal);
      owner.pending.set(page, request);
      try {
        const data = await request;
        if ((() => { const v = ((() => { const v = (!canRequest(owner, page)); return /** @type {any} */ ([() => (!host.isPreview()), () => v][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => (host.isDragging()), () => v][Number(Boolean(v))])(); })()) return;
        if (!data) { (owner.missingPages ||= new Set()).add(page); return; }
        acceptPage(owner, page, data.results, data);
      } finally {
        owner.pending.delete(page);
        if (isCurrent(owner)) host.scheduleRender();
      }
    }

    /** @param {VoiceOfMLManagedResultWindow} owner @param {number} page
     * @param {unknown} error @param {boolean} prefetch */
    function recordLoadFailure(owner, page, error, prefetch) {
      const changed = (() => { const v = (error != null); return /** @type {any} */ ([() => v, () => (Reflect.get(Object(error), "message") === "RESTORE_PAGE_CHANGED")][Number(Boolean(v))])(); })();
      if ((() => { const v = (prefetch); return /** @type {any} */ ([() => v, () => (!changed)][Number(Boolean(v))])(); })()) {
        const failures = owner.prefetchFailures ||= new Set();
        failures.add(page);
        for (const oldest of failures) { if (failures.size <= 64) break; failures.delete(oldest); }
        return false;
      }
      owner.failures.set(page, error);
      if (changed) owner.invalid = true;
      host.failed(owner.key, changed);
      return false;
    }

    /** @param {VoiceOfMLManagedResultWindow} owner @param {number} page
     * @param {VoiceOfMLSearchWindowPageData} data */
    function storePrefetchedPage(owner, page, data) {
      const prefetched = owner.prefetched ||= new Map();
      prefetched.set(page, data);
      for (const oldest of prefetched.keys()) { if (prefetched.size <= 3) break; prefetched.delete(oldest); }
    }

    /** @param {number} page @param {boolean} [prefetch] */
    async function load(page, prefetch = false) {
      const owner = current;
      if ((() => { const v = ((() => { const v = (!owner); return /** @type {any} */ ([() => (host.isRestoring()), () => v][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => (!canRequest(/** @type {any} */ (owner), page)), () => v][Number(Boolean(v))])(); })()) return false;
      /** @type {VoiceOfMLSearchWindowPageData | null | undefined} */
      let data;
      try {
        data = await requestPage(requestHost, /** @type {any} */ (owner), page, prefetch);
      } catch (error) {
        if (!canRequest(/** @type {any} */ (owner), page)) return false;
        return recordLoadFailure(/** @type {any} */ (owner), page, error, prefetch);
      }
      if ((() => { const v = (!data); return /** @type {any} */ ([() => (!canRequest(/** @type {any} */ (owner), page)), () => v][Number(Boolean(v))])(); })()) return false;
      if ((() => { const v = (prefetch); return /** @type {any} */ ([() => (host.isDragging()), () => v][Number(Boolean(v))])(); })()) {
        storePrefetchedPage(/** @type {any} */ (owner), page, /** @type {any} */ (data));
        return true;
      }
      acceptPage(/** @type {any} */ (owner), page, /** @type {any} */ (data).results);
      return true;
    }

    /** @param {number} start @param {number} end @param {number} visibleStart @param {number} visibleEnd @param {number} direction */
    function demandRange(start, end, visibleStart, visibleEnd, direction) {
      const owner = current;
      if ((() => { const v = ((() => { const v = (!owner); return /** @type {any} */ ([() => (!isCurrent(/** @type {any} */ (owner))), () => v][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => (host.isDragging()), () => v][Number(Boolean(v))])(); })()) return;
      const size = /** @type {any} */ (owner).query.pageSize;
      const first = Math.floor(start / size) + 1, last = Math.ceil(end / size);
      if (host.isRestoring()) {
        if (host.isPreview()) loadPreviewRange(/** @type {any} */ (owner), first, last);
        return;
      }
      const visibleFirst = Math.floor(visibleStart / size) + 1;
      const visibleLast = Math.floor(visibleEnd / size) + 1;
      const pages = new Set();
      // Demand the viewport before directional lookahead and remaining overscan.
      for (let page = visibleFirst; page <= visibleLast; page++) pages.add(page);
      for (let distance = 1; distance <= 4; distance++) pages.add(direction >= 0 ? visibleLast + distance : visibleFirst - distance);
      for (let page = first; page <= last; page++) pages.add(page);
      for (const page of pages) {
        if (!isCurrent(/** @type {any} */ (owner))) break;
        void load(page);
      }
    }

    /** @param {number} index */
    function prefetchAfter(index) {
      const owner = current;
      if (!owner) return;
      const page = Math.floor(index / owner.query.pageSize) + 1;
      for (let next = page + 1; (() => { const v = ((() => { const v = (next <= page + 2); return /** @type {any} */ ([() => v, () => (isCurrent(owner))][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (owner.pending.size < 2)][Number(Boolean(v))])(); })(); next++) void load(next, true);
    }

    /** @param {number} start @param {number} end */
    function clearRecoverable(start, end) {
      const owner = current;
      if ((() => { const v = ((() => { const v = (!owner); return /** @type {any} */ ([() => (!isCurrent(/** @type {any} */ (owner))), () => v][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => (/** @type {any} */ (owner).invalid), () => v][Number(Boolean(v))])(); })()) return false;
      for (const [page, error] of /** @type {any} */ (owner).failures) {
        if ((() => { const v = ((() => { const v = (page >= start); return /** @type {any} */ ([() => v, () => (page <= end)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (host.isRecoverable(error))][Number(Boolean(v))])(); })()) /** @type {any} */ (owner).failures.delete(page);
      }
      /** @type {any} */ (owner).prefetchFailures?.clear();
      return true;
    }

    /** @param {() => void} update */
    function retry(update) {
      const owner = current;
      if ((() => { const v = ((() => { const v = (!owner); return /** @type {any} */ ([() => (!isCurrent(/** @type {any} */ (owner))), () => v][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => (/** @type {any} */ (owner).invalid), () => v][Number(Boolean(v))])(); })()) return undefined;
      return retryFailed(/** @type {any} */ (owner), () => isCurrent(/** @type {any} */ (owner)), page => (() => { const v = (isCurrent(/** @type {any} */ (owner))); return /** @type {any} */ ([() => (Promise.resolve(false)), () => (load(page))][Number(Boolean(v))])(); })(), update);
    }

    /** @param {number} page */
    function retryPage(page) {
      if ((() => { const v = ((() => { const v = (!current); return /** @type {any} */ ([() => (!isCurrent(/** @type {any} */ (current))), () => v][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => (/** @type {any} */ (current).invalid), () => v][Number(Boolean(v))])(); })()) return;
      /** @type {any} */ (current).failures.delete(page);
      void load(page);
    }

    return { get current() { return current; }, detach, open, load, demandRange, prefetchAfter, clearRecoverable, retry, retryPage };
  }

  globalThis.VoiceOfMLResultWindowLoader = { create, waitForRecovery, fetchWithRecovery, requestPage, retryFailed };
})();
