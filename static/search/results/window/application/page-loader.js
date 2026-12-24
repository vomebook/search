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
        if (elapsed && !document.hidden && (local || navigator.onLine)) { cleanup(); resolve(); }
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
        if (signal.aborted || attempt >= 2 || !demanded() || !deps.isRecoverable(error)) throw error;
        await deps.wait(signal, (attempt + 1) * 750, deps.isLocal(query));
      }
    }
  }

  /** @param {VoiceOfMLWindowRequest | Promise<VoiceOfMLSearchWindowPageData | null>} pending
   * @param {boolean} prefetch */
  function promotePendingRequest(pending, prefetch) {
    // A preview only reads disk; it has no transport or retry to promote.
    if (!prefetch && "demanded" in pending && !pending.demanded) {
      pending.demanded = true;
      pending.diskWait.abort();
    }
    return pending;
  }

  /** @param {VoiceOfMLResultWindow} window @param {number} page @param {boolean} prefetch */
  function pageRequestBlocked(window, page, prefetch) {
    if (prefetch && window.prefetchFailures?.has(page)) return true;
    return window.pending.size >= MAX_PENDING || window.failures.has(page) || window.invalid;
  }

  /** @param {VoiceOfMLResultWindow} window */
  function evictPendingPage(window) {
    for (const [page, pending] of window.pending) {
      if (window.visiblePages?.has(page) || !("evict" in pending)) continue;
      pending.evict?.();
      window.pending.delete(page);
      return;
    }
  }

  /** @param {VoiceOfMLWindowRequestDependencies} deps @param {VoiceOfMLResultWindow} window
   * @param {number} page @param {boolean} prefetch @param {boolean} [skipRecent] @param {boolean} [urgent] */
  function requestPage(deps, window, page, prefetch = false, skipRecent = false, urgent = false) {
    if (window.prefetched?.has(page)) return Promise.resolve(window.prefetched.get(page));
    const pending = window.pending.get(page);
    if (pending) return promotePendingRequest(pending, prefetch);
    if (window.pending.size >= MAX_PENDING && urgent) evictPendingPage(window);
    if (pageRequestBlocked(window, page, prefetch)) return Promise.resolve(null);
    const diskWait = new AbortController();
    const network = new AbortController();
    const release = () => {
      diskWait.abort();
      network.abort();
    };
    window.controller.signal.addEventListener("abort", release, { once: true });
    if (window.controller.signal.aborted) release();
    let evicted = false;
    const operation = (async () => {
      const cached = skipRecent ? null : await deps.readRecent(window.key, page, window, prefetch ? 150 : 25, diskWait.signal);
      if (!deps.isCurrent(window)) return null;
      return cached || deps.fetchPage(window.query, page, network.signal, undefined, () => request.demanded);
    })();
    const request = /** @type {VoiceOfMLWindowRequest} */ (operation.then(data => {
      if (!data) return null;
      deps.validate(data, page, window.query.pageSize, window);
      return data;
    }, error => {
      if (evicted) return null;
      throw error;
    }).finally(() => {
      window.controller.signal.removeEventListener("abort", release);
      if (window.pending.get(page) === request) window.pending.delete(page);
      if (deps.isCurrent(window)) deps.scheduleRender();
    }));
    window.pending.set(page, request);
    request.demanded = !prefetch;
    request.diskWait = diskWait;
    request.evict = () => {
      evicted = true;
      release();
    };
    return request;
  }

  /** @param {VoiceOfMLResultWindow} window @param {() => boolean} current
   * @param {(page: number) => Promise<boolean>} load @param {() => void} update */
  async function retryFailed(window, current, load, update) {
    if (window.retrying) return;
    window.retrying = true;
    try {
      for (const page of [...window.failures.keys()]) {
        while (window.pending.size >= MAX_PENDING && current() && !window.invalid)
          await Promise.race([...window.pending.values()].map(request => request.catch(() => null)));
        if (!current() || window.invalid) break;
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
    const isCurrent = owner => owner === current && current.results === host.results() &&
      owner.key === host.currentKey() && !owner.controller.signal.aborted;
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
      return current === next && next.results === host.results();
    }

    /** @param {VoiceOfMLManagedResultWindow} owner @param {number} page */
    function canRequest(owner, page) {
      return isCurrent(owner) && !owner.invalid && !owner.pages.has(page) &&
        page >= 1 && page <= Math.ceil(owner.total / owner.query.pageSize);
    }

    /** @param {VoiceOfMLManagedResultWindow} owner @param {number} page
     * @param {unknown[]} records @param {VoiceOfMLCachedWindowPage} [preview]
     * @param {VoiceOfMLSearchWindowPageData} [previewData] */
    function acceptPage(owner, page, records, preview, previewData) {
      const { pageSize } = owner.query;
      const start = (page - 1) * pageSize;
      // Preview pages can fill holes in the displayed prefix, never replace it.
      if (preview && start + records.length > owner.results.length) return false;
      /** @type {number[]} */
      const indices = [];
      records.forEach((record, offset) => {
        const index = start + offset;
        if (preview && owner.results[index]) return;
        owner.results[index] = record;
        indices.push(index);
      });
      owner.pages.add(page);
      if (!preview) {
        owner.prefetched?.delete(page);
        owner.failures.delete(page);
      }
      owner.count += preview ? indices.length : records.length;
      host.accepted({ page, indices, pageSize,
        ...(preview ? {preview} : previewData ? {previewWindow: previewData} : {}) });
      return true;
    }

    /** @param {VoiceOfMLManagedResultWindow} owner @param {number} page */
    function canPreviewPage(owner, page) {
      return canRequest(owner, page) && owner.total > 0 && !owner.pending.has(page) &&
        owner.pending.size < MAX_PENDING && !owner.missingPages?.has(page) && !owner.failures.has(page);
    }

    /** @param {VoiceOfMLManagedResultWindow} owner @param {number} page */
    function canFetchPreview(owner, page) {
      return owner.total > 0 && !host.restoreClaimsPage?.(page) &&
        (owner.query.resultBackend === "api" || owner.query.resultBackend === "local");
    }

    /** @param {VoiceOfMLManagedResultWindow} owner @param {number} page @param {boolean} [allowFetch] */
    async function loadPreview(owner, page, allowFetch = false) {
      if (!canRequest(owner, page) || owner.failures.has(page)) return;
      if (allowFetch && owner.prefetched?.has(page)) { void load(page, false, true, true); return; }
      if (owner.pending.has(page)) return;
      if (owner.pending.size >= MAX_PENDING) {
        if (!allowFetch) return;
        evictPendingPage(owner);
        if (owner.pending.size >= MAX_PENDING) return;
      }
      if (owner.missingPages?.has(page)) {
        if (allowFetch && owner.visiblePages?.has(page) && canFetchPreview(owner, page)) void load(page, false, true, true);
        return;
      }
      if (!canPreviewPage(owner, page)) return;
      const read = host.readRecent(owner.key, page, owner, 150, owner.controller.signal);
      const request = /** @type {VoiceOfMLWindowRequest} */ (/** @type {unknown} */ (read));
      let evicted = false;
      request.evict = () => { evicted = true; };
      owner.pending.set(page, request);
      let fetchMissing = false;
      try {
        const data = await read;
        if (evicted || !canRequest(owner, page) || !host.isPreview() || host.isDragging()) return;
        if (data && acceptPage(owner, page, data.results, data)) return;
        fetchMissing = true;
      } finally {
        if (owner.pending.get(page) === request) owner.pending.delete(page);
        if (isCurrent(owner)) host.scheduleRender();
      }
      if (!fetchMissing) return;
      (owner.missingPages ||= new Set()).add(page);
      if (allowFetch && owner.visiblePages?.has(page) && canFetchPreview(owner, page)) void load(page, false, true, true);
    }

    /** @param {VoiceOfMLManagedResultWindow} owner @param {number} page
     * @param {unknown} error @param {boolean} prefetch */
    function recordLoadFailure(owner, page, error, prefetch) {
      const changed = error != null && Reflect.get(Object(error), "message") === "RESTORE_PAGE_CHANGED";
      if (prefetch && !changed) {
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

    /** @param {number} page @param {boolean} [prefetch] @param {boolean} [skipRecent] @param {boolean} [urgent] */
    async function load(page, prefetch = false, skipRecent = false, urgent = false) {
      const owner = current;
      if (!owner || (host.isRestoring() && !owner.preview) || !canRequest(owner, page)) return false;
      /** @type {VoiceOfMLSearchWindowPageData | null | undefined} */
      let data;
      try {
        data = await requestPage(requestHost, owner, page, prefetch, skipRecent, urgent);
      } catch (error) {
        if (!canRequest(owner, page)) return false;
        return recordLoadFailure(owner, page, error, prefetch);
      }
      if (!data || !canRequest(owner, page)) return false;
      if (prefetch || host.isDragging()) {
        storePrefetchedPage(owner, page, data);
        return true;
      }
      const previewData = owner.preview ? {...data, resultBackend: owner.query.resultBackend} : undefined;
      acceptPage(owner, page, data.results, undefined, previewData);
      return true;
    }

    /** @param {number} start @param {number} end @param {number} visibleStart @param {number} visibleEnd @param {number} direction */
    function demandRange(start, end, visibleStart, visibleEnd, direction) {
      const owner = current;
      if (!owner || !isCurrent(owner) || host.isDragging()) return;
      const size = owner.query.pageSize;
      const first = Math.floor(start / size) + 1, last = Math.ceil(end / size);
      const preview = !!owner.preview;
      const visibleFirst = Math.floor(visibleStart / size) + 1;
      const visibleLast = Math.floor(visibleEnd / size) + 1;
      const visiblePages = new Set();
      for (let page = Math.max(first, visibleFirst); page <= Math.min(last, visibleLast); page++) visiblePages.add(page);
      owner.visiblePages = visiblePages;
      const pages = new Set();
      // Demand the viewport before directional lookahead and remaining overscan.
      if (preview) {
        for (const page of visiblePages) pages.add(page);
        for (let page = first; page <= last; page++) pages.add(page);
      } else {
        for (let page = visibleFirst; page <= visibleLast; page++) pages.add(page);
        for (let distance = 1; distance <= 4; distance++) pages.add(direction >= 0 ? visibleLast + distance : visibleFirst - distance);
        for (let page = first; page <= last; page++) pages.add(page);
      }
      for (const page of pages) {
        if (!isCurrent(owner)) break;
        if (preview) void loadPreview(owner, page, visiblePages.has(page));
        else void load(page, false, false, visiblePages.has(page));
      }
    }

    /** @param {number} index @param {number} [direction] */
    function prefetchAfter(index, direction = 1) {
      const owner = current;
      if (!owner) return;
      const page = Math.floor(index / owner.query.pageSize) + 1;
      const last = Math.ceil(owner.total / owner.query.pageSize);
      for (let distance = 1; distance <= 2; distance++) {
        const next = direction < 0 ? page - distance : page + distance;
        if (next < 1 || next > last) continue;
        if (!isCurrent(owner) || owner.pending.size >= 2) break;
        void load(next, true);
      }
    }

    /** @param {number} start @param {number} end */
    function clearRecoverable(start, end) {
      const owner = current;
      if (!owner || !isCurrent(owner) || owner.invalid) return false;
      for (const [page, error] of owner.failures) {
        if (page >= start && page <= end && host.isRecoverable(error)) owner.failures.delete(page);
      }
      owner.prefetchFailures?.clear();
      return true;
    }

    /** @param {() => void} update */
    function retry(update) {
      const owner = current;
      if (!owner || !isCurrent(owner) || owner.invalid) return undefined;
      return retryFailed(owner, () => isCurrent(owner), page => isCurrent(owner) ? load(page) : Promise.resolve(false), update);
    }

    /** @param {number} page */
    function retryPage(page) {
      if (!current || !isCurrent(current) || current.invalid) return;
      current.failures.delete(page);
      void load(page);
    }

    return { get current() { return current; }, detach, open, load, demandRange, prefetchAfter, clearRecoverable, retry, retryPage };
  }

  globalThis.VoiceOfMLResultWindowLoader = { create, waitForRecovery, fetchWithRecovery, requestPage, retryFailed };
})();
