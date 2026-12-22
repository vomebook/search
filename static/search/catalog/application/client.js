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

    /** @param {unknown} raw @param {string} repo @param {string} path @returns {CatalogSidebarDirectoryRecord | null} */
    function normalizeDirectoryRecord(raw, repo, path) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
      const data = /** @type {Record<string, unknown>} */ (raw);
      if (!Array.isArray(data.folders) || !Array.isArray(data.files)) return null;
      if (!data.folders.every(item => item && typeof item === "object" && !Array.isArray(item)) ||
          !data.files.every(item => item && typeof item === "object" && !Array.isArray(item))) return null;
      const generation = typeof data.generation === "string" ? data.generation : "";
      const expected = staticDataGeneration();
      if (expected && expected !== "development" && generation && generation !== expected) return null;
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

    /** @param {string} repo @param {string} path @param {string} key @returns {Promise<CatalogSidebarDirectoryRecord | null>} */
    async function loadDirectoryRecord(repo, path, key) {
      if (sidebarDirectoryCache.has(key)) return sidebarDirectoryCache.get(key) || null;
      const active = sidebarDirectoryPending.get(key);
      if (active) return active;
      if (typeof navigator !== "undefined" && navigator.onLine === false) return null;
      const url = sidebarDirectoryUrl(repo, path);
      if (!url) return null;
      /** @type {Promise<CatalogSidebarDirectoryRecord | null>} */
      let pending;
      pending = deps.fetchJSON(url, 15000, false)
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
      const record = sidebarDirectoryCache.get(short + "|" + cleanPath);
      return record ? record.entries : null;
    }

    /** @param {string | null} repo */
    async function loadSidebarInitial(repo) {
      var key = repo || "__global__";
      if (sidebarInitialCache.has(key)) return sidebarInitialCache.get(key);
      if (sidebarInitialPending.has(key)) return sidebarInitialPending.get(key);
      var pending = deps.fetchJSON(sidebarInitialUrlForRepo(repo), 15000)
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
      folderTreeCache, browserApiPending,
      sidebarDirectoryCache, sidebarDirectoryPending,
      folderContentsCache, extensionApiCache, extensionApiPending,
      get repoApiCache() { return repoApiCache; }, set repoApiCache(value) { repoApiCache = value; },
      get repoApiPending() { return repoApiPending; }, set repoApiPending(value) { repoApiPending = value; } };
  }
  globalThis.VoiceOfMLCatalogClient = { create };
})();
