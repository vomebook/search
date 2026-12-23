const readerWorkerScope = /** @type {ServiceWorkerGlobalScope} */ (/** @type {unknown} */ (self));
importScripts("/search/static/reader-resources.js");
const CACHE_PREFIX = "vomebook-search-";
const CACHE_VERSION = "development"; // Replaced with a content digest by the static build.
const CACHE_NAME = CACHE_PREFIX + CACHE_VERSION;
const READER_SHELL_INTEGRITY = "development"; // Stamped from the rewritten Reader HTML.
const SEARCH_SHELL_INTEGRITY = "development"; // Installation only; online navigation stays network first.
const CORPUS_INTEGRITY = "development";
/** @type {Record<string, string>} */
const PDF_SUPPORT_INTEGRITY = {}; // Pinned support files keep their public URLs.
/** @type {string[]} */
const CURRENT_HASHED_ASSETS = []; // Filled by the static build.
const currentAssetPaths = new Set(CURRENT_HASHED_ASSETS);
const HASHED_ASSET_PATTERN = /\.[0-9a-f]{12}\.(?:js|mjs|css)$/;
/** @type {Promise<void> | null} */
let cachePruning = null;
let cachePruningDirty = false;
/** @typedef {{ sequence: number, cache: Promise<Cache | null>, key: Request | string, copy: Response }} MutableWrite */
/** @typedef {{ started: number, committed: number, pending: number, writes: Promise<void> | null, queued: MutableWrite | null }} MutableRequests */
/** @type {Map<string, MutableRequests>} */
const mutableRequests = new Map();
/** @param {Response} response */
function discardMutableCopy(response) {
  // Tee cancellation can wait for the client branch. Never await it here.
  try { if (response.body && typeof response.body.cancel === "function") void response.body.cancel().catch(() => {}); } catch (_) {}
}
/** @param {MutableRequests} state @param {number} sequence @param {Promise<Cache | null>} cache @param {Request | string} key @param {Response} response @returns {Promise<void>} */
function writeMutable(state, sequence, cache, key, response) {
  // Do not create an unread tee for an already obsolete response. While a put
  // is active, coalesce only eligible responses into the newest pending slot.
  if (sequence <= state.committed || (state.queued && sequence <= state.queued.sequence)) return state.writes || Promise.resolve();
  if (state.queued) {
    discardMutableCopy(state.queued.copy);
    state.queued = null;
  }
  state.queued = { sequence, cache, key, copy: response.clone() };
  if (!state.writes) state.writes = Promise.resolve().then(async () => {
    while (state.queued) {
      const write = state.queued;
      state.queued = null;
      if (write.sequence <= state.committed) {
        discardMutableCopy(write.copy);
        continue;
      }
      try {
        const cache = /** @type {Cache} */ (await write.cache);
        await cache.put(write.key, write.copy);
        state.committed = write.sequence;
      } catch (_) {
        discardMutableCopy(write.copy);
      }
    }
    // Clear synchronously with observing an empty slot: an arriving response
    // must either join this drain or start another, never land between them.
    state.writes = null;
  });
  return state.writes;
}
/** @param {string} pathname @returns {boolean} */
function isRemovedReaderAsset(pathname) {
  return /^\/search\/static\/(?:foliate-reader\/|vendor\/(?:(?:zip|ruffle)\.[0-9a-f]{12}\.js|LICENSE_zipjs\.[0-9a-f]{12}\.txt)$)/.test(pathname);
}
/** @param {string} pathname @returns {boolean} */
function isRetiredAsset(pathname) {
  return currentAssetPaths.size > 0 &&
    (isImmutableAssetPath(pathname) ||
      /^\/search\/static\/(?:(?:reader|search)\/[^?]+|[^/]+)\.(js|mjs|css)$/.test(pathname)) &&
    !currentAssetPaths.has(pathname);
}
// Retain a bounded history of serving generations for older open clients.
// Install never changes this pointer.
const RETAINED_GENERATIONS = 3;
const METADATA_CACHE = CACHE_PREFIX + "metadata";
const ACTIVE_KEY = "/search/.sw-active-generation";
/** @typedef {{ active: string, history: string[] }} GenerationState */
/** @param {unknown} name @returns {name is string} */
function isGenerationName(name) {
  return typeof name === "string" && name.startsWith(CACHE_PREFIX) && name !== METADATA_CACHE;
}
/** @returns {Promise<GenerationState | null>} */
async function activeGeneration() {
  const response = await (await caches.open(METADATA_CACHE)).match(ACTIVE_KEY);
  if (!response) return null;
  try {
    const state = await response.json();
    if (!state || !isGenerationName(state.active)) return null;
    const history = Array.isArray(state.history) ? state.history.filter(isGenerationName) : [];
    // Older stored metadata may have only the previous pointer.
    if (isGenerationName(state.previous)) history.unshift(state.previous);
    return { active: state.active,
      history: [...new Set(history)].filter(name => name !== state.active).slice(0, RETAINED_GENERATIONS) };
  } catch (_) { return null; }
}
/** @param {URL} url @returns {boolean} */
function isImmutableURL(url) {
  return url.origin === self.location.origin && !url.searchParams.has("sw-retained-generation") && url.pathname.startsWith("/search/static/") &&
    !isRemovedReaderAsset(url.pathname) && isImmutableAssetPath(url.pathname);
}
/** @param {URL} url @returns {Promise<Response | undefined>} */
async function previousAsset(url) {
  if (!isImmutableURL(url)) return undefined;
  try {
    const state = await activeGeneration();
    if (!state || state.active !== CACHE_NAME) return undefined;
    const names = await caches.keys();
    for (const name of state.history) {
      if (!names.includes(name)) continue;
      const response = await (await caches.open(name)).match(url.href, { ignoreVary: true });
      if (response && response.ok && response.status !== 206) return response;
    }
    return undefined;
  } catch (_) { return undefined; }
}
/** @param {string} path */
function reusableIntegrity(path) {
  if (path === "/search/data/search_data.json.gz" && CORPUS_INTEGRITY !== "development") return CORPUS_INTEGRITY;
  return PDF_SUPPORT_INTEGRITY[path];
}
/** @param {string | undefined} previous @returns {Promise<boolean>} */
async function reuseCurrentBytes(previous) {
  if (!previous) return true;
  const from = await caches.open(previous), to = await caches.open(CACHE_NAME);
  for (const key of await from.keys()) {
    const url = new URL(key.url), expected = reusableIntegrity(url.pathname);
    if (!expected || url.origin !== self.location.origin || url.search) continue;
    if (!self.crypto?.subtle) return false;
    const response = await from.match(key);
    if (!response?.ok || response.status === 206) continue;
    const bytes = await response.arrayBuffer();
    const digest = await self.crypto.subtle.digest("SHA-256", bytes);
    if (expected !== "sha256-" + btoa(String.fromCharCode(...new Uint8Array(digest)))) continue;
    await to.put(key, new Response(bytes, { headers: response.headers, status: response.status, statusText: response.statusText }));
  }
  return true;
}
/** @param {string} name @param {(url: URL) => boolean} shouldDelete @returns {Promise<void>} */
async function pruneGeneration(name, shouldDelete) {
  const cache = await caches.open(name);
  for (const request of await cache.keys()) {
    if (shouldDelete(new URL(request.url))) await cache.delete(request);
  }
}
/** @param {Cache} cache @returns {Promise<void>} */
function pruneHashedAssets(cache) {
  // All callers use CACHE_NAME, even when caches.open returns different handles.
  cachePruningDirty = true;
  if (!cachePruning) {
    cachePruning = Promise.resolve().then(async () => {
      try {
        while (cachePruningDirty) {
          cachePruningDirty = false;
          for (const request of await cache.keys()) {
            const url = new URL(request.url);
            if (isRemovedReaderAsset(url.pathname) || isRetiredAsset(url.pathname)) await cache.delete(request);
          }
        }
      } finally {
        // Release in this task: a later microtask must start a new scan, not
        // join a finished one. Rejections also leave the next call free to retry.
        cachePruning = null;
      }
    });
  }
  return cachePruning;
}

// Unversioned shells/data must revalidate with the server: a browser HTTP-cache
// copy can predate the current deploy and reference hashes this worker prunes.
/** @param {Request | string} request @param {string} url @param {RequestInit} init @returns {Request} */
function revalidatedWithInit(request, url, init) {
  const source = /** @type {any} */ (request);
  if (source.mode !== "navigate") return new Request(request, init);
  return new Request(url, Object.assign(init, {
    method: source.method, headers: source.headers, credentials: source.credentials,
    redirect: source.redirect, referrerPolicy: source.referrerPolicy,
    integrity: init.integrity || source.integrity,
  }));
}

/** @param {Request | string} request @param {boolean} [lowPriority] @returns {Request | string} */
function revalidatedRequest(request, lowPriority = false) {
  const url = typeof request === "string" ? request : request.url;
  const { pathname } = new URL(url, self.location.origin);
  if (isImmutableAssetPath(pathname) || isGenerationScopedStaticPath(pathname) || typeof Request !== "function") return request;
  /** @type {{priority?: RequestPriority}} */
  const priority = lowPriority ? { priority: "low" } : {};
  // Pin both installation and background refresh: a concurrent deploy must
  // not put HTML that references a different graph into this generation.
  if (READER_SHELL_INTEGRITY !== "development" && pathname === "/search/static/reader.html") {
    const cache = typeof request !== "string" && request.cache !== "default" ? request.cache : "no-cache";
    return revalidatedWithInit(request, url, { cache, integrity: READER_SHELL_INTEGRITY, ...priority });
  }
  if (typeof request !== "string" && request.cache && request.cache !== "default") return request;
  try { return revalidatedWithInit(request, url, { cache: "no-cache", ...priority }); } catch (_) { return request; }
}

/** @param {string} pathname @returns {boolean} */
function isGenerationScopedStaticPath(pathname) {
  return pathname.startsWith("/search/static/sidebar-static/");
}

/** @param {string} pathname @returns {boolean} */
function isImmutableAssetPath(pathname) {
  return HASHED_ASSET_PATTERN.test(pathname) ||
    /^\/search\/static\/vendor\/djvu-rs-reader\/release-[0-9a-f]{12}-[0-9a-f]{12}\/(?:scalar|simd128)\/djvu_rs(?:_bg\.wasm|\.js)$/.test(pathname) ||
    /^\/search\/static\/vendor\/ruffle\/release-[0-9a-f]{12}\/(?:ruffle\.js|core\.ruffle\.[0-9a-f]{20}\.js|[0-9a-f]{20}\.wasm|ruffle_web(?:-wasm_mvp)?_bg\.[A-Za-z0-9_-]{8}\.wasm)$/.test(pathname);
}

const PRECACHE_URLS = [
  "/search/",
  "/search/static/style.css",
  "/search/static/reader-resources.js",
  "/search/static/reader/core/reader-contract.js",
  "/search/static/app.js",
  "/search/static/search/index-worker.js",
  "/search/static/search/worker/domain/text.js",
  "/search/static/search/worker/domain/intersection.js",
  "/search/data/initial/manifest.json",
  "/search/data/sidebar/manifest.json",
  "/search/data/initial/global.json",
  "/search/data/sidebar/global.json",
  "/search/manifest.json",
  "/search/icons/logo.svg",
  "/search/icons/logo-dark.svg",
  "/search/icons/icon.svg",
  "/search/icons/icon-192.png",
  "/search/icons/icon-512.png"
];
const READER_RUNTIME_PATHS = new Set(VoiceOfMLReaderResources.runtimePaths("/search/static/"));
const READER_SHELL_ASSETS = VoiceOfMLReaderResources.shellAssets("/search/static/");
/** @type {Set<string>} */
const LOW_PRIORITY_PRECACHE = new Set();
function addReaderPrecacheUrls() {
  if (READER_SHELL_INTEGRITY === "development") {
    // The production Search app bundles these classic scripts.
    PRECACHE_URLS.push(...VoiceOfMLReaderResources.searchHostFiles.map(file => "/search/static/" + file));
    // The production Reader entry bundles these static imports.
    READER_SHELL_ASSETS.push("/search/static/reader/reader-components.mjs",
      ...VoiceOfMLReaderResources.readerComponentFiles.map(file => "/search/static/" + file));
  }
  for (const url of READER_SHELL_ASSETS) {
    LOW_PRIORITY_PRECACHE.add(url);
    if (!PRECACHE_URLS.includes(url)) PRECACHE_URLS.push(url);
  }
  // Keep the chapter search graph across updates without warming or importing
  // these lazy modules when a document opens.
  if (READER_SHELL_INTEGRITY !== "development") for (const url of READER_RUNTIME_PATHS) {
    if (/\/reader\/search\/(?:workers\/)?reader-chapter-search(?:[.-]).*\.mjs$/.test(url)) {
      LOW_PRIORITY_PRECACHE.add(url);
      if (!PRECACHE_URLS.includes(url)) PRECACHE_URLS.push(url);
    }
  }
}
addReaderPrecacheUrls();

readerWorkerScope.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const existed = (await caches.keys()).includes(CACHE_NAME);
    try {
      const state = await activeGeneration();
      // Reinstalling the serving generation must not replace its shell/data.
      // Rollback to a retained cache still refreshes the complete core atomically.
      if (!existed || (state && state.active !== CACHE_NAME)) {
        const cache = await caches.open(CACHE_NAME);
        const entries = PRECACHE_URLS.map(url => {
          const lowPriority = LOW_PRIORITY_PRECACHE.has(url);
          const request = revalidatedRequest(url, lowPriority);
          // Reader shell bytes warm the offline cache behind the first screen.
          if (lowPriority && typeof request === "string" && typeof Request === "function") {
            try { return new Request(new URL(request, self.location.origin).href, { priority: "low" }); }
            catch (_) { return request; }
          }
          return request;
        });
        if (SEARCH_SHELL_INTEGRITY !== "development")
          entries[PRECACHE_URLS.indexOf("/search/")] = new Request("/search/", { cache: "no-cache", integrity: SEARCH_SHELL_INTEGRITY });
        await cache.addAll(entries);
      }
    } catch (error) {
      // A failed candidate must not leave a cache that looks like a release.
      // Preserve an existing generation when reinstalling or rolling back.
      if (!existed) await caches.delete(CACHE_NAME);
      throw error;
    }
    await readerWorkerScope.skipWaiting();
  })());
});
readerWorkerScope.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    const state = await activeGeneration();
    // With unreadable/missing metadata we cannot identify the serving worker.
    // Preserve existing caches during recovery rather than guessing and deleting it.
    const history = state
      ? [...new Set([...(state.active === CACHE_NAME ? [] : [state.active]), ...state.history])]
          .filter(name => name !== CACHE_NAME && names.includes(name)).slice(0, RETAINED_GENERATIONS)
      : names.filter(name => isGenerationName(name) && name !== CACHE_NAME)
          .slice(-RETAINED_GENERATIONS).reverse();
    await (await caches.open(METADATA_CACHE)).put(ACTIVE_KEY,
      new Response(JSON.stringify({ active: CACHE_NAME, previous: history[0] || null, history })));
    if (names.includes(CACHE_NAME)) await pruneGeneration(CACHE_NAME, url => isRemovedReaderAsset(url.pathname)).catch(() => {});
    const reusable = await Promise.all(history.map(name =>
      reuseCurrentBytes(name).catch(() => false)));
    // Only immutable, eligible assets may remain as fallbacks. If reusing a
    // previous generation failed, keep its mutable entries so activation cannot
    // lose the cached corpus. Do not prune during metadata recovery.
    if (state) {
      for (const [index, name] of history.entries())
        if (reusable[index]) await pruneGeneration(name,
          url => !isImmutableURL(url)).catch(() => {});
      const oldNames = names.filter(name => isGenerationName(name) && name !== CACHE_NAME && !history.includes(name));
      await Promise.all(oldNames.map(name => caches.delete(name).catch(() => false)));
    }
    await readerWorkerScope.clients.claim();
  })());
});
readerWorkerScope.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || (event.request.method || "GET") !== "GET") {
    return;
  }
  // Removed Reader assets never use Cache Storage or the browser HTTP cache.
  if (isRemovedReaderAsset(url.pathname)) {
    event.respondWith(fetch(event.request, { cache: "no-store" }));
    return;
  }
  // Other retired URLs try the network first and fall back to retained generations.
  if (isRetiredAsset(url.pathname)) {
    const retained = () => previousAsset(url);
    event.respondWith(fetch(event.request).then(response =>
      response.ok ? response : retained().then(cached => cached || response),
      error => retained().then(cached => { if (cached) return cached; throw error; })));
    return;
  }
  handleCacheFetch(event, url);
});

/** @param {FetchEvent} event @param {URL} url */
function handleCacheFetch(event, url) {
  const readerShell = url.pathname === "/search/static/reader.html";
  const searchNavigation = event.request.mode === "navigate" && ["/search/", "/search/index.html"].includes(url.pathname);
  // Catalog HTML and its manifest/sitemap must not inherit the SPA shell cache.
  if ((event.request.mode === "navigate" && !searchNavigation && !readerShell) ||
      ["/search/sitemap.xml", "/search/seo-publication.json"].includes(url.pathname)) return;
  const generatedData = url.pathname.startsWith("/search/data/");
  const networkFirst = !readerShell && (searchNavigation || generatedData || READER_RUNTIME_PATHS.has(url.pathname));
  const cacheKey = readerShell ? "/search/static/reader.html" : searchNavigation ? "/search/" : event.request;
  respondWithCacheStrategy(event, url, networkFirst, cacheKey);
}

/** @param {FetchEvent} event @param {URL} url @param {boolean} networkFirst @param {Request | string} cacheKey */
function respondWithCacheStrategy(event, url, networkFirst, cacheKey) {
  const immutable = isImmutableAssetPath(url.pathname);
  // Assign order before any asynchronous work, using the actual normalized key.
  const mutableKey = new URL(typeof cacheKey === "string" ? cacheKey : cacheKey.url, self.location.origin).href;
  // Online navigations may see the next release before its worker activates.
  // In a hashed build only precache owns the offline Search shell; development
  // still refreshes its unversioned shell. Protect the key, not just navigations.
  const precachedSearchShell = currentAssetPaths.size > 0 && mutableKey.replace(/#.*$/, "") === self.location.origin + "/search/";
  const mutable = immutable || precachedSearchShell ? null : mutableRequests.get(mutableKey) || { started: 0, committed: 0, pending: 0, writes: null, queued: null };
  const sequence = mutable ? ++mutable.started : 0;
  if (mutable) {
    ++mutable.pending;
    mutableRequests.set(mutableKey, mutable);
  }
  const cachePromise = caches.open(CACHE_NAME).catch(() => null);
  /** @type {Promise<void> | undefined} */
  let cacheWrite;
  // Pinned same-origin assets are identical across classic/module Origin headers.
  const cachedPromise = cachePromise.then(async cache => {
    const cached = cache ? await cache.match(cacheKey, { ignoreVary: immutable }) : undefined;
    if (cached || !immutable) return cached;
    const previous = await previousAsset(url);
    if (cache && previous) {
      // Promote only requested current assets so the next release can retain
      // them. The event lifetime covers persistence without delaying delivery.
      cacheWrite = cache.put(cacheKey, previous.clone()).then(() => pruneHashedAssets(cache)).catch(() => {});
    }
    return previous;
  }).catch(() => undefined);
  /** @param {Response} response @returns {Response} */
  const storeNetworkResponse = response => {
    cacheWrite = cacheNetworkResponse(cachePromise, precachedSearchShell, mutable, sequence, cacheKey, response);
    return response;
  };
  const networkPromise = immutable
    ? Promise.all([cachePromise, cachedPromise]).then(([, cached]) => cached || fetch(revalidatedRequest(event.request)).then(storeNetworkResponse))
    : fetch(revalidatedRequest(event.request)).then(storeNetworkResponse);
  // A cached response can finish immediately; keep revalidation and the entire
  // cache write alive independently, without delaying streaming cache misses.
  event.waitUntil(networkPromise.then(() => cacheWrite).catch(() => {}).finally(() => {
    // Each request owns its queued write; retain ordering until all have settled.
    if (mutable && --mutable.pending === 0) mutableRequests.delete(mutableKey);
  }));
  const responsePromise = networkFirst
    ? networkPromise.then(response => response.ok ? response : cachedPromise.then(cached => cached || response)).catch(() => cachedPromise)
    : cachedPromise.then(cached => cached || networkPromise.catch(() => cached));
  event.respondWith(responsePromise.then(response => {
    // respondWith requires a Response; reject on a true offline cache miss
    // so the browser reports a network failure instead of receiving undefined.
    if (!response) throw new TypeError("Network unavailable and no cached response");
    return response;
  }));
}

/** @param {Promise<Cache | null>} cachePromise @param {boolean} precachedSearchShell @param {MutableRequests | null} mutable @param {number} sequence @param {Request | string} cacheKey @param {Response} response @returns {Promise<void> | undefined} */
function cacheNetworkResponse(cachePromise, precachedSearchShell, mutable, sequence, cacheKey, response) {
  if (!precachedSearchShell && response.ok && response.status !== 206) {
    if (mutable) return writeMutable(mutable, sequence, cachePromise, cacheKey, response);
    return cachePromise.then(cache => {
      if (!cache) return;
      return cache.put(cacheKey, response.clone()).then(() => pruneHashedAssets(cache)).catch(() => {});
    }).catch(() => {});
  }
  return undefined;
}
