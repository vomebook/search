// Catalog metadata requests and caches; route publication remains with the host.
(function () {
  /** @param {PagesCatalogDependencies} deps */
  function create(deps) {
    const folderTreeCache = new Map();
    const sidebarInitialCache = new Map();
    const sidebarInitialPending = new Map();
    /** @type {BoundedResponseCache<CatalogSidebarDirectoryRecord>} */
    const sidebarDirectoryCache = new BoundedResponseCache(128, 5 * 60 * 1000);
    /** @type {Map<string, Promise<CatalogSidebarDirectoryRecord | null>>} */
    const sidebarDirectoryPending = new Map();
    const SIDEBAR_BUNDLE_CACHE_LIMIT = 24;
    /** @type {Map<string, {repo: string, generation: string, entries: Record<string, unknown>}>} */
    const sidebarBundleCache = new Map();
    /** @param {string} key @returns {{repo: string, generation: string, entries: Record<string, unknown>} | undefined} */
    function cachedSidebarBundle(key) {
      const bundle = sidebarBundleCache.get(key);
      if (!bundle) return undefined;
      sidebarBundleCache.delete(key);
      sidebarBundleCache.set(key, bundle);
      return bundle;
    }
    /** @param {string} key @param {{repo: string, generation: string, entries: Record<string, unknown>}} bundle */
    function storeSidebarBundle(key, bundle) {
      sidebarBundleCache.delete(key);
      sidebarBundleCache.set(key, bundle);
      while (sidebarBundleCache.size > SIDEBAR_BUNDLE_CACHE_LIMIT) {
        const oldest = sidebarBundleCache.keys().next().value;
        if (oldest === undefined) break;
        sidebarBundleCache.delete(oldest);
      }
    }
    /** @type {Map<string, Promise<boolean>>} */
    const sidebarBundlePending = new Map();
    /** @type {Set<string>} */
    const sidebarPrefetchQueued = new Set();
    /** @type {Set<string>} */
    const sidebarPrefetchDone = new Set();
    /** @type {Array<{key: string, repo: string, path: string, bundle?: boolean}>} */
    const sidebarPrefetchQueue = [];
    let sidebarPrefetchActive = 0;
    /** @type {VoiceOfMLFilterCount[] | null} */
    let repoApiCache = null;
    /** @type {Promise<VoiceOfMLFilterCount[] | null> | null} */
    let repoApiPending = null;
    const extensionApiCache = new Map();
    const extensionApiPending = new Map();

    async function fetchRepos() {
      if (repoApiCache) return repoApiCache;
      if (repoApiPending) return repoApiPending;
      if (!deps.apiAvailable()) return null;
      repoApiPending = fetchMetadataList(deps.apiBase + "/api/repos")
        .then(function(data) {
          deps.noteApiSuccess();
          repoApiCache = data;
          return data;
        })
        .catch(function(error) {
          if (!error || error.name !== "AbortError") deps.noteApiFailure();
          return null;
        })
        .finally(function() { repoApiPending = null; });
      return repoApiPending;
    }

    /** @param {string | null} repo */
    async function fetchExtensions(repo) {
      var key = repo || "__global__";
      // The renderer augments its result with selected-only types. Keep that
      // mutable array separate from the reusable API inventory.
      if (extensionApiCache.has(key)) return extensionApiCache.get(key).slice();
      if (extensionApiPending.has(key)) return extensionApiPending.get(key);
      if (!deps.apiAvailable()) return null;
      var url = repo ? deps.apiBase + "/api/extensions?repo=" + encodeURIComponent(repo) : deps.apiBase + "/api/extensions";
      var pending = fetchMetadataList(url)
        .then(function(data) { deps.noteApiSuccess(); extensionApiCache.set(key, data.slice()); return data; })
        .catch(function(error) { if (!error || error.name !== "AbortError") deps.noteApiFailure(); return null; })
        .finally(function() { extensionApiPending.delete(key); });
      extensionApiPending.set(key, pending);
      return pending;
    }

    /** @param {string} repo @param {string | null} [cacheKey] */
    async function fetchFolderTree(repo, cacheKey) {
      cacheKey = cacheKey || repo;
      if (cacheKey && folderTreeCache.has(cacheKey)) return folderTreeCache.get(cacheKey);
      if (!deps.apiAvailable()) return null;
      try {
        var data = await fetchMetadataList(deps.apiBase + "/api/folders/" + encodeURIComponent(repo));
        deps.noteApiSuccess();
        if (cacheKey && data) folderTreeCache.set(cacheKey, data);
        return data;
      } catch (e) { if (!e || /** @type {{name?: string}} */ (e).name !== "AbortError") deps.noteApiFailure(); return null; }
    }
    const BROWSER_API_CACHE_MAX = 200;
    /** @type {BoundedResponseCache<VoiceOfMLSidebarEntries>} */
    const browserApiCache = new BoundedResponseCache(BROWSER_API_CACHE_MAX, 5 * 60 * 1000);
    const browserApiPending = new Map();
    /** @param {string} url */
    async function fetchMetadataList(url) {
      const data = await deps.fetchJSON(url, 15000, true);
      if (!Array.isArray(data)) throw new Error("Invalid metadata response");
      return data;
    }

    /** @param {string | null} repo @param {string} path */
    async function fetchFolderContents(repo, path) {
      const local = browserContents(repo || "", path);
      if (local) return local;
      if (!deps.apiAvailable()) return null;
      var cacheKey = repo + "|" + (path || "");
      if (browserApiCache.has(cacheKey)) return browserApiCache.get(cacheKey);
      if (browserApiPending.has(cacheKey)) return browserApiPending.get(cacheKey);
      try {
        var qs = path ? "?path=" + encodeURIComponent(path) : "";
        var controller = new AbortController();
        var timeoutId = setTimeout(function() { controller.abort(); }, 12000);
        /** @type {Promise<VoiceOfMLSidebarEntries | null>} */
        let promise;
        promise = fetch(deps.apiBase + "/api/folders/" + encodeURIComponent(/** @type {string} */ (repo)) + "/contents" + qs, { signal: controller.signal })
          .then(function(resp) {
            if (!resp.ok) throw new Error("HTTP " + resp.status);
            return resp.json();
          })
          .then(function(data) {
            if (browserApiPending.get(cacheKey) !== promise) return null;
            if (data) {
              deps.noteApiSuccess();
              browserApiCache.set(cacheKey, data);
            }
            return data;
          })
          .catch(function(error) {
            if (browserApiPending.get(cacheKey) === promise && (!error || error.name !== "AbortError")) deps.noteApiFailure();
            return null;
          })
          .finally(function() {
            clearTimeout(timeoutId);
            if (browserApiPending.get(cacheKey) === promise) browserApiPending.delete(cacheKey);
          });
        browserApiPending.set(cacheKey, promise);
        return await promise;
      } catch (e) { return null; }
    }

    /** @param {string | null} repo */
    function sidebarInitialUrlForRepo(repo) {
      return repo ? "/search/data/sidebar/repos/" + encodeURIComponent(repo) + ".json" : "/search/data/sidebar/global.json";
    }

    /** @param {string} repo */
    function sidebarBrowserShort(repo) {
      return String(repo || "").split("/").pop() || "";
    }

    /** @param {string} path */
    function normalizeDirectoryPath(path) {
      return String(path || "").replace(/^\/+|\/+$/g, "");
    }

    /** @param {string} value */
    function encodedPathHex(value) {
      const encoded = encodeURIComponent(value);
      let hex = "";
      for (let index = 0; index < encoded.length; index++) {
        const code = encoded.charCodeAt(index);
        if (code === 37 && index + 2 < encoded.length) {
          const byte = parseInt(encoded.slice(index + 1, index + 3), 16);
          if (!Number.isNaN(byte)) {
            hex += byte.toString(16).padStart(2, "0");
            index += 2;
            continue;
          }
        }
        hex += code.toString(16).padStart(2, "0");
      }
      return hex;
    }

    /** @param {string} path @returns {{directories: string[], file: string} | null} */
    function staticPathParts(path) {
      const clean = normalizeDirectoryPath(path);
      if (!clean) return { directories: [], file: "root.json" };
      let hex;
      try { hex = encodedPathHex(clean); } catch (e) { return null; }
      if (!hex) return { directories: [], file: "root.json" };
      const names = [];
      for (let offset = 0; offset < hex.length; offset += 38) names.push("p" + hex.slice(offset, offset + 38));
      const last = names[names.length - 1];
      if (!last) return null;
      return { directories: names.slice(0, -1), file: last + ".json" };
    }

    function staticDataGeneration() {
      try {
        if (typeof document === "undefined" || !document.querySelector) return "";
        const meta = /** @type {HTMLMetaElement | null} */ (document.querySelector('meta[name="search-data-generation"]'));
        const value = meta ? meta.getAttribute("content") || "" : "";
        return /^[A-Za-z0-9._-]+$/.test(value) ? value : "";
      } catch (e) { return ""; }
    }

    /** @param {string} repo @param {string} path */
    function sidebarDirectoryUrl(repo, path) {
      const short = sidebarBrowserShort(repo);
      if (!short) return "";
      const parts = staticPathParts(path);
      if (!parts) return "";
      const pathname = "/search/static/sidebar-static/" + [encodeURIComponent(short),
        ...parts.directories.map(encodeURIComponent), encodeURIComponent(parts.file)].join("/");
      const generation = staticDataGeneration();
      return generation ? pathname + "?v=" + encodeURIComponent(generation) : pathname;
    }

    /** @param {string} repo @param {string} topPath */
    function sidebarBundleUrl(repo, topPath) {
      const short = sidebarBrowserShort(repo);
      if (!short) return "";
      const parts = staticPathParts(topPath);
      if (!parts || !parts.file.endsWith(".json")) return "";
      const pathname = "/search/static/sidebar-static/" + [encodeURIComponent(short),
        ...parts.directories.map(encodeURIComponent),
        encodeURIComponent(parts.file.replace(/\.json$/, ".bundle.json"))].join("/");
      const generation = staticDataGeneration();
      return generation ? pathname + "?v=" + encodeURIComponent(generation) : pathname;
    }

    /** @param {unknown} raw @param {string} repo @param {string} path @returns {CatalogSidebarDirectoryRecord | null} */
    function normalizeDirectoryRecord(raw, repo, path) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
      const data = /** @type {Record<string, unknown>} */ (raw);
      if (!Array.isArray(data.folders) || !Array.isArray(data.files)) return null;
      if (!data.folders.every(item => item && typeof item === "object" && !Array.isArray(item)) ||
          !data.files.every(item => item && typeof item === "object" && !Array.isArray(item))) return null;
      const generation = typeof data.generation === "string" ? data.generation : "";
      const expected = staticDataGeneration();
      if (expected && expected !== "development" && generation !== expected) return null;
      const normalized = VoiceOfMLCatalogSidebarPayload.normalize({
        repo: typeof data.repo === "string" && data.repo ? data.repo : repo,
        path, folders: data.folders, files: data.files,
      }, path);
      const node = VoiceOfMLCatalogSidebarPayload.normalizeTree(data.node, path);
      return {
        repo: typeof data.repo === "string" && data.repo ? data.repo : repo,
        path, generation,
        folders: /** @type {CatalogSidebarFolderRaw[]} */ (data.folders),
        files: /** @type {CatalogSidebarFileRaw[]} */ (data.files),
        entries: /** @type {VoiceOfMLSidebarEntries} */ (normalized),
        node,
      };
    }

    /** @returns {boolean} */
    function prefetchEnvironmentBlocked() {
      if (typeof navigator === "undefined") return false;
      if (navigator.onLine === false) return true;
      const connection = /** @type {typeof navigator & {connection?: {saveData?: boolean}}} */ (navigator).connection;
      return Boolean(connection && connection.saveData);
    }

    /** @param {string} key @returns {Promise<unknown> | null} */
    function earlySidebarPrefetch(key) {
      try {
        const prefetch = /** @type {{entries?: Map<string, Promise<unknown>>} | undefined} */ (
          /** @type {Record<string, unknown>} */ (globalThis).__voiceOfMLSidebarPrefetch);
        const entry = prefetch && prefetch.entries ? prefetch.entries.get(key) : undefined;
        if (!entry || typeof entry.then !== "function") return null;
        prefetch?.entries?.delete(key);
        return entry;
      } catch (_) { return null; }
    }

    /** @returns {Promise<unknown> | null} */
    function earlySidebarGlobalPrefetch() {
      try {
        const prefetch = /** @type {{global?: Promise<unknown>} | undefined} */ (
          /** @type {Record<string, unknown>} */ (globalThis).__voiceOfMLSidebarPrefetch);
        const entry = prefetch && prefetch.global;
        if (!entry || typeof entry.then !== "function") return null;
        delete prefetch.global;
        return entry;
      } catch (_) { return null; }
    }

    /** @param {string} repo @param {string} short @param {string} path @returns {CatalogSidebarDirectoryRecord | null} */
    function bundleDirectoryRecord(repo, short, path) {
      const key = short + "|" + path;
      const cached = sidebarDirectoryCache.get(key);
      if (cached) return cached;
      if (!path) return null;
      const top = path.split("/")[0];
      if (!top) return null;
      const bundle = cachedSidebarBundle(short + "|" + top);
      if (!bundle) return null;
      const entry = bundle.entries[path];
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
      const record = normalizeDirectoryRecord(Object.assign({repo: bundle.repo, generation: bundle.generation}, entry), repo, path);
      if (!record) return null;
      sidebarDirectoryCache.set(key, record);
      return record;
    }

    /** @param {string} repo @param {string} topPath @returns {Promise<boolean>} */
    async function loadStaticBundle(repo, topPath) {
      const short = sidebarBrowserShort(repo);
      const top = normalizeDirectoryPath(topPath).split("/")[0] || "";
      if (!short || !top) return false;
      const bundleKey = short + "|" + top;
      if (cachedSidebarBundle(bundleKey)) return true;
      const active = sidebarBundlePending.get(bundleKey);
      if (active) return active;
      const url = sidebarBundleUrl(repo, top);
      if (!url) return false;
      /** @type {Promise<boolean>} */
      let pending;
      pending = deps.fetchJSON(url, 15000, false)
        .then(function(raw) {
          if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
          const data = /** @type {{entries?: unknown, repo?: unknown, generation?: unknown}} */ (raw);
          if (!data.entries || typeof data.entries !== "object" || Array.isArray(data.entries)) return false;
          const entries = /** @type {Record<string, unknown>} */ (data.entries);
          const generation = typeof data.generation === "string" ? data.generation : "";
          const expected = staticDataGeneration();
          if (expected && expected !== "development" && generation !== expected) return false;
          if (!Object.keys(entries).length) return false;
          storeSidebarBundle(bundleKey, {repo: typeof data.repo === "string" && data.repo ? data.repo : repo,
            generation, entries});
          return true;
        })
        .catch(function() { return false; })
        .finally(function() {
          if (sidebarBundlePending.get(bundleKey) === pending) sidebarBundlePending.delete(bundleKey);
        });
      sidebarBundlePending.set(bundleKey, pending);
      return pending;
    }

    /** @param {string} repo @param {string} path @param {string} key @returns {Promise<CatalogSidebarDirectoryRecord | null>} */
    async function loadDirectoryRecord(repo, path, key) {
      if (sidebarDirectoryCache.has(key)) return sidebarDirectoryCache.get(key) || null;
      const short = sidebarBrowserShort(repo);
      const cleanPath = normalizeDirectoryPath(path);
      if (short) {
        const bundled = bundleDirectoryRecord(repo, short, cleanPath);
        if (bundled) return bundled;
      }
      const active = sidebarDirectoryPending.get(key);
      if (active) return active;
      if (short && cleanPath) {
        const top = cleanPath.split("/")[0] || "";
        if (top && await loadStaticBundle(repo, top)) {
          const bundled = bundleDirectoryRecord(repo, short, cleanPath);
          if (bundled) return bundled;
        }
        const raced = sidebarDirectoryPending.get(key);
        if (raced) return raced;
      }
      const url = sidebarDirectoryUrl(repo, path);
      if (!url) return null;
      const early = earlySidebarPrefetch(key);
      /** @type {Promise<CatalogSidebarDirectoryRecord | null>} */
      let pending;
      const request = early
        ? early.then(function(raw) { return raw || deps.fetchJSON(url, 15000, false); }).catch(function() { return deps.fetchJSON(url, 15000, false); })
        : deps.fetchJSON(url, 15000, false);
      pending = request
        .then(function(raw) {
          const record = normalizeDirectoryRecord(raw, repo, path);
          if (!record) return null;
          sidebarDirectoryCache.set(key, record);
          return record;
        })
        .catch(function() { return null; })
        .finally(function() {
          if (sidebarDirectoryPending.get(key) === pending) sidebarDirectoryPending.delete(key);
        });
      sidebarDirectoryPending.set(key, pending);
      return pending;
    }

    /** @param {string} repo @param {string} path */
    async function loadStaticDirectory(repo, path) {
      const short = sidebarBrowserShort(repo);
      if (!short) return null;
      const cleanPath = normalizeDirectoryPath(path);
      return loadDirectoryRecord(repo, cleanPath, short + "|" + cleanPath);
    }

    /** @param {string} repo @param {string} path */
    async function loadStaticContents(repo, path) {
      const record = await loadStaticDirectory(repo, path);
      return record ? record.entries : null;
    }

    /** @param {string} repo @param {string} path */
    async function loadStaticTree(repo, path) {
      const record = await loadStaticDirectory(repo, path);
      return record ? record.node : null;
    }

    /** @param {string} repo @param {string} path */
    function browserContents(repo, path) {
      const short = sidebarBrowserShort(repo);
      if (!short) return null;
      const cleanPath = normalizeDirectoryPath(path);
      const record = bundleDirectoryRecord(repo, short, cleanPath) || sidebarDirectoryCache.get(short + "|" + cleanPath);
      return record ? record.entries : null;
    }

    /** @param {string} repo @param {string} path */
    function hasStaticDirectory(repo, path) {
      const short = sidebarBrowserShort(repo);
      if (!short) return false;
      const cleanPath = normalizeDirectoryPath(path);
      if (bundleDirectoryRecord(repo, short, cleanPath)) return true;
      return !cleanPath && sidebarDirectoryCache.has(short + "|");
    }

    function pumpSidebarPrefetch() {
      while (sidebarPrefetchActive < 8 && sidebarPrefetchQueue.length) {
        const item = /** @type {{key: string, repo: string, path: string, bundle?: boolean}} */ (sidebarPrefetchQueue.shift());
        sidebarPrefetchActive++;
        const task = item.bundle ? loadStaticBundle(item.repo, item.path) : loadDirectoryRecord(item.repo, item.path, item.key);
        void Promise.resolve(task)
          .catch(function() { return null; })
          .then(function() {
            sidebarPrefetchQueued.delete(item.key);
            sidebarPrefetchDone.add(item.key);
          })
          .finally(function() {
            sidebarPrefetchActive--;
            pumpSidebarPrefetch();
          });
      }
    }

    /** @param {string} repo @param {string} path */
    function prefetchStaticDirectory(repo, path) {
      const short = sidebarBrowserShort(repo);
      if (!short || prefetchEnvironmentBlocked()) return;
      const cleanPath = normalizeDirectoryPath(path);
      if (!cleanPath) {
        const key = short + "|";
        if (sidebarDirectoryCache.has(key) || sidebarDirectoryPending.has(key) ||
            sidebarPrefetchQueued.has(key) || sidebarPrefetchDone.has(key)) return;
        if (!sidebarDirectoryUrl(repo, "")) return;
        sidebarPrefetchQueued.add(key);
        sidebarPrefetchQueue.push({key, repo, path: "", bundle: false});
        pumpSidebarPrefetch();
        return;
      }
      const top = cleanPath.split("/")[0] || "";
      if (!top) return;
      const bundleKey = short + "|" + top;
      const key = short + "|bundle|" + top;
      if (cachedSidebarBundle(bundleKey) || sidebarBundlePending.has(bundleKey) ||
          sidebarPrefetchQueued.has(key) || sidebarPrefetchDone.has(key)) return;
      if (!sidebarBundleUrl(repo, top)) return;
      sidebarPrefetchQueued.add(key);
      sidebarPrefetchQueue.push({key, repo, path: top, bundle: true});
      pumpSidebarPrefetch();
    }

    /** @param {string} repo @param {string} path @param {unknown} folders */
    function prefetchStaticChildren(repo, path, folders) {
      if (!Array.isArray(folders) || !folders.length || prefetchEnvironmentBlocked()) return;
      const short = sidebarBrowserShort(repo);
      if (!short) return;
      const cleanPath = normalizeDirectoryPath(path);
      if (!bundleDirectoryRecord(repo, short, cleanPath) && !sidebarDirectoryCache.has(short + "|" + cleanPath)) return;
      let count = 0;
      for (const folder of folders) {
        if (!folder || typeof folder !== "object") continue;
        const item = /** @type {{path?: unknown, name?: unknown}} */ (folder);
        let childPath = typeof item.path === "string" ? item.path : "";
        if (!childPath) {
          const name = typeof item.name === "string" ? item.name : "";
          if (!name) continue;
          childPath = cleanPath ? cleanPath + "/" + name : name;
        }
        childPath = normalizeDirectoryPath(childPath);
        if (!childPath) continue;
        prefetchStaticDirectory(repo, childPath);
        if (++count >= 2) break;
      }
    }

    /** @param {unknown} repos */
    function prefetchStaticRepositoryRoots(repos) {
      if (!Array.isArray(repos) || !repos.length || prefetchEnvironmentBlocked()) return;
      for (const repo of repos) {
        if (!repo || typeof repo !== "object") continue;
        const item = /** @type {{name?: unknown}} */ (repo);
        if (typeof item.name === "string" && item.name) prefetchStaticDirectory(item.name, "");
      }
    }

    /** @param {string | null} repo */
    async function loadSidebarInitial(repo) {
      var key = repo || "__global__";
      if (sidebarInitialCache.has(key)) return sidebarInitialCache.get(key);
      if (sidebarInitialPending.has(key)) return sidebarInitialPending.get(key);
      var early = repo ? null : earlySidebarGlobalPrefetch();
      var request = early
        ? early.then(function(raw) { return raw || deps.fetchJSON(sidebarInitialUrlForRepo(null), 15000); })
          .catch(function() { return deps.fetchJSON(sidebarInitialUrlForRepo(null), 15000); })
        : deps.fetchJSON(sidebarInitialUrlForRepo(repo), 15000);
      var pending = request
        .then(function(raw) {
          if (!raw) return null;
          var data = /** @type {VoiceOfMLSidebarEntries} */ (VoiceOfMLCatalogSidebarPayload.normalize(raw));
          sidebarInitialCache.set(key, data);
          return data;
        })
        .catch(function() { return null; })
        .finally(function() { sidebarInitialPending.delete(key); });
      sidebarInitialPending.set(key, pending);
      return pending;
    }

    /** @type {BoundedResponseCache<VoiceOfMLSidebarEntries>} */
    const folderContentsCache = new BoundedResponseCache(100, 5 * 60 * 1000);

    /** @param {string} repo @param {string} path */
    async function getFolderContents(repo, path) {
      const cacheKey = repo + "|" + (path || "");
      if (folderContentsCache.has(cacheKey)) return folderContentsCache.get(cacheKey);
      const result = await deps.localWorker(repo, path || "");
      folderContentsCache.set(cacheKey, result);
      return result;
    }

    return { fetchRepos, fetchExtensions, fetchFolderTree, fetchFolderContents, loadSidebarInitial, getFolderContents,
      loadStaticDirectory, loadStaticContents, loadStaticTree, browserContents,
      prefetchStaticDirectory, prefetchStaticChildren, prefetchStaticRepositoryRoots, hasStaticDirectory,
      folderTreeCache, browserApiPending,
      sidebarDirectoryCache, sidebarDirectoryPending,
      folderContentsCache, extensionApiCache, extensionApiPending,
      get repoApiCache() { return repoApiCache; }, set repoApiCache(value) { repoApiCache = value; },
      get repoApiPending() { return repoApiPending; }, set repoApiPending(value) { repoApiPending = value; } };
  }
  globalThis.VoiceOfMLCatalogClient = { create };
})();
