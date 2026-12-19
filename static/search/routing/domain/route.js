// Global search hash routes: legacy repo/path segments fall back to the normal site.
(function () {
  /** @param {string} hash */
  function parse(hash) {
    hash = hash.replace(/^#/, "");
    const qIdx = hash.indexOf("?");
    const pathPart = (() => { const v = (qIdx >= 0); return /** @type {any} */ ([() => (hash), () => (hash.substring(0, qIdx))][Number(Boolean(v))])(); })();
    const queryString = (() => { const v = (qIdx >= 0); return /** @type {any} */ ([() => (""), () => (hash.substring(qIdx + 1))][Number(Boolean(v))])(); })();
    const legacyRepo = pathPart.split("/").filter(Boolean)[0];
    /** @type {VoiceOfMLRouteParams} */
    const params = {};
    new URLSearchParams(queryString).forEach((value, key) => {
      if (key === "repo") {
        if (!params[key]) params[key] = [];
        /** @type {string[]} */ (params[key]).push(value);
      } else if ((() => { const v = ((() => { const v = ((() => { const v = (key !== "path"); return /** @type {any} */ ([() => v, () => (key !== "folder_self")][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (key !== "folder_subtree")][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (key !== "folder")][Number(Boolean(v))])(); })()) {
        params[key] = value;
      }
    });
    if (legacyRepo) {
      const existing = (() => { const v = (Array.isArray(params.repo)); return /** @type {any} */ ([() => ([]), () => (params.repo)][Number(Boolean(v))])(); })();
      params.repo = [legacyRepo].concat(existing.filter((/** @type {any} */ value) => value !== legacyRepo));
      if (!params.view) params.view = legacyRepo;
    }
    return { mode: "global", repo: null, params };
  }

  /** @param {URLSearchParams} sp @param {boolean} enabled @param {string} key @param {string} value */
  function setParam(sp, enabled, key, value) {
    if (enabled) sp.set(key, value);
  }

  /** @param {VoiceOfMLRouteState} state @param {(value: number) => string | null} formatSize @param {VoiceOfMLRouteOptions} [options] */
  function buildParams(state, formatSize, { includeQuery = true, displaySizes = false } = {}) {
    const sp = new URLSearchParams();
    if ((() => { const v = (includeQuery); return /** @type {any} */ ([() => v, () => (state.query)][Number(Boolean(v))])(); })()) sp.set("q", state.query);
    if (state.filterExtensions.length > 0) sp.set("ext", state.filterExtensions.join(","));
    if (state.sort !== "relevance") sp.set("sort", state.sort);
    const sizeValue = (() => { const v = (displaySizes); return /** @type {any} */ ([() => (String), () => (formatSize)][Number(Boolean(v))])(); })();
    if (state.filterMinSize !== null) sp.set("min_size", String(sizeValue(state.filterMinSize)));
    if (state.filterMaxSize !== null) sp.set("max_size", String(sizeValue(state.filterMaxSize)));
    setParam(sp, !state.searchFolders, "search_folders", "false");
    setParam(sp, !state.exact, "exact", "0");
    setParam(sp, !state.useLocalMode, "local", "0");
    setParam(sp, !state.recordHistory, "history", "0");
    setParam(sp, !state.useMirrorLinks, "mirror", "0");
    setParam(sp, !state.leftSidebarOpen, "sidebar", "0");
    setParam(sp, state.rightSidebarOpen, "filters", "1");
    setParam(sp, state.wide, "wide", "1");
    appendViewerParams(sp, state);
    return sp;
  }

  /** @param {string} repo */
  function repoParamValue(repo) {
    const prefix = "VoiceOfML/";
    return (() => { const v = (repo.startsWith(prefix)); return /** @type {any} */ ([() => (repo), () => (repo.slice(prefix.length))][Number(Boolean(v))])(); })();
  }

  /** @param {URLSearchParams} sp @param {VoiceOfMLRouteState} state */
  function appendViewerParams(sp, state) {
    if (!state.browserRepo) return;
    sp.set("view", /** @type {string} */ (state.browserRepo.split("/").pop()));
    if (state.browserPath) sp.set("view_path", state.browserPath);
  }

  /** @param {URLSearchParams} params */
  function url(params) {
    const query = params.toString();
    return (() => { const v = (query); return /** @type {any} */ ([() => ("#/"), () => ("#/?" + query)][Number(Boolean(v))])(); })();
  }

  /** @param {VoiceOfMLRouteParams} params @param {string} _mode @param {boolean} initialized */
  function project(params, _mode, initialized) {
    const query = /** @type {string} */ ((() => { const v = (params.q); return /** @type {any} */ ([() => v, () => ("")][Number(v === null) + Number(v === undefined)])(); })());
    /** @param {string} key @returns {string[]} */
    const list = key => {
      const value = params[key];
      return (() => { const v = (value === undefined); return /** @type {any} */ ([() => ((() => { const v = (Array.isArray(value)); return /** @type {any} */ ([() => ([value]), () => (value)][Number(Boolean(v))])(); })()), () => ([])][Number(Boolean(v))])(); })();
    };
    const ext = /** @type {string | undefined} */ (params.ext);
    return {
      query: Array.from(query).slice(0, 256).join(""), queryTruncated: Array.from(query).length > 256,
      filterRepos: list("repo").map(repo => (() => { const v = (repo.includes("/")); return /** @type {any} */ ([() => ("VoiceOfML/" + repo), () => (repo)][Number(Boolean(v))])(); })()),
      filterExtensions: (() => { const v = ((() => { const v = (ext === undefined); return /** @type {any} */ ([() => v, () => (!initialized)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => ((() => { const v = (ext); return /** @type {any} */ ([() => ([]), () => (/** @type {any} */ (ext).split(",").filter(Boolean))][Number(Boolean(v))])(); })()), () => (null)][Number(Boolean(v))])(); })(),
      sort: (() => { const v = ((() => { const v = (params.sort === "name"); return /** @type {any} */ ([() => (params.sort === "size"), () => v][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => ("relevance"), () => (params.sort)][Number(Boolean(v))])(); })(),
      searchFolders: params.search_folders !== "false", exact: params.exact !== "0",
      useLocalMode: params.local !== "0", recordHistory: params.history !== "0", useMirrorLinks: params.mirror !== "0",
      leftSidebarOpen: params.sidebar !== "0", rightSidebarOpen: params.filters === "1", wide: params.wide === "1",
      browserRepo: /** @type {string | null} */ ((() => { const v = (params.view); return /** @type {any} */ ([() => (null), () => v][Number(Boolean(v))])(); })()),
      browserPath: (() => { const v = (typeof params.view_path === "string"); return /** @type {any} */ ([() => (""), () => (params.view_path)][Number(Boolean(v))])(); })(),
    };
  }
  globalThis.VoiceOfMLRoute = { parse, buildParams, repoParamValue, url, project };
})();
