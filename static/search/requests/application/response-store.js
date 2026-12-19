// Memory-only response copies and deferred cache maintenance for one search host.
(function () {
  /** @param {SearchResponseStoreDependencies} deps */
  function create(deps) {
    /** @type {BoundedResponseCache<{time: number, data: VoiceOfMLSearchWindowPageData}>} */
    const cache = new BoundedResponseCache(deps.limit, deps.ttl);
    /** @type {Map<string, {data: VoiceOfMLSearchWindowPageData, viewKey: string, acquiredAt: number}>} */
    const pendingWrites = new Map();
    /** @type {WeakMap<object, object>} */
    const identities = new WeakMap();
    let writeFrame = 0;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let writeTimer = null;

    /** @template {VoiceOfMLSearchWindowPageData} T @param {T} data @returns {T} */
    function cloneSearchData(data) {
      const page = /** @type {T & {results?: unknown[], total?: unknown, page?: unknown, page_size?: unknown}} */ (data);
      if ((() => { const v = (!page); return /** @type {any} */ ([() => (!Array.isArray(page.results)), () => v][Number(Boolean(v))])(); })()) return data;
      deps.rememberSearchPageMetadata(data);
      const copy = {
        ...page,
        results: page.results.slice(),
        total: page.total,
        page: page.page,
        page_size: page.page_size,
      };
      const identity = (() => { const v = (identities.get(page)); return /** @type {any} */ ([() => ({}), () => v][Number(Boolean(v))])(); })();
      identities.set(page, identity);
      identities.set(copy, identity);
      return copy;
    }

    /** @param {string} key */
    function getCachedSearchResponse(key) {
      const pending = pendingWrites.get(key);
      if ((() => { const v = (pending); return /** @type {any} */ ([() => v, () => (/** @type {any} */ (pending).viewKey === deps.getSearchViewKey())][Number(Boolean(v))])(); })()) {
        if (Date.now() - /** @type {any} */ (pending).acquiredAt < deps.ttl) return cloneSearchData(/** @type {any} */ (pending).data);
        pendingWrites.delete(key);
      }
      const cached = cache.get(key);
      if (!cached) return null;
      if (Date.now() - cached.time >= deps.ttl) {
        cache.delete(key);
        return null;
      }
      return cloneSearchData(cached.data);
    }

    function cancelPendingSearchCacheWrites() {
      if (writeFrame) cancelAnimationFrame(writeFrame);
      if (writeTimer !== null) clearTimeout(writeTimer);
      writeFrame = 0;
      writeTimer = null;
      pendingWrites.clear();
    }

    /** @param {string} key @param {VoiceOfMLSearchWindowPageData} data @param {boolean} [defer] @param {number} [acquiredAt] */
    function setCachedSearchResponse(key, data, defer = false, acquiredAt = Date.now()) {
      const cached = cache.get(key)?.data;
      const identity = identities.get(data);
      if ((() => { const v = ((() => { const v = (cached); return /** @type {any} */ ([() => v, () => (identity)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (identities.get(/** @type {any} */ (cached)) === identity)][Number(Boolean(v))])(); })()) return;
      if (!defer) {
        pendingWrites.delete(key);
        cache.set(key, { time: acquiredAt, data: cloneSearchData(data) });
        return;
      }
      // Keep the existing lookahead's three pages in replacement insertion order.
      pendingWrites.delete(key);
      pendingWrites.set(key, { data: cloneSearchData(data), viewKey: deps.getSearchViewKey(), acquiredAt });
      while (pendingWrites.size > 3) pendingWrites.delete(/** @type {string} */ (pendingWrites.keys().next().value));
      if ((() => { const v = (writeFrame); return /** @type {any} */ ([() => (writeTimer !== null), () => v][Number(Boolean(v))])(); })()) return;
      writeFrame = requestAnimationFrame(() => {
        writeFrame = 0;
        writeTimer = setTimeout(() => {
          writeTimer = null;
          const writes = [...pendingWrites];
          pendingWrites.clear();
          for (const [cacheKey, entry] of writes) if (entry.viewKey === deps.getSearchViewKey()) {
            if (Date.now() - entry.acquiredAt < deps.ttl) setCachedSearchResponse(cacheKey, entry.data, false, entry.acquiredAt);
          }
        }, 0);
      });
    }

    return { cache, identities, cloneSearchData, getCachedSearchResponse,
      cancelPendingSearchCacheWrites, setCachedSearchResponse };
  }
  globalThis.VoiceOfMLSearchResponseStore = { create };
})();
