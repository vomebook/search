// Global search hash routes: legacy repo/path segments fall back to the normal site.
(function () {
  /** @param {string} hash */
  function parse(hash) {
    hash = hash.replace(/^#/, "");
    const qIdx = hash.indexOf("?");
    const pathPart = qIdx >= 0 ? hash.substring(0, qIdx) : hash;
    const queryString = qIdx >= 0 ? hash.substring(qIdx + 1) : "";
    const legacyRepo = pathPart.split("/").filter(Boolean)[0];
    /** @type {VoiceOfMLRouteParams} */
    const params = {};
    new URLSearchParams(queryString).forEach((value, key) => {
      if (key === "repo") {
        if (!params[key]) params[key] = [];
        /** @type {string[]} */ (params[key]).push(value);
      } else if (key !== "path" && key !== "folder_self" && key !== "folder_subtree" && key !== "folder") {
        params[key] = value;
      }
    });
    if (legacyRepo) {
      const existing = Array.isArray(params.repo) ? params.repo : [];
      params.repo = [legacyRepo].concat(existing.filter(value => value !== legacyRepo));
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
    if (includeQuery && state.query) sp.set("q", state.query);
    if (state.filterExtensions.length > 0) sp.set("ext", state.filterExtensions.join(","));
    if (state.sort !== "relevance") sp.set("sort", state.sort);
    const sizeValue = displaySizes ? formatSize : String;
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
    return repo.startsWith(prefix) ? repo.slice(prefix.length) : repo;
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
    return query ? "#/?" + query : "#/";
  }

  /** @param {VoiceOfMLRouteParams} params @param {string} _mode @param {boolean} initialized */
  function project(params, _mode, initialized) {
    const query = /** @type {string} */ (params.q ?? "");
    /** @param {string} key @returns {string[]} */
    const list = key => {
      const value = params[key];
      return value === undefined ? [] : (Array.isArray(value) ? value : [value]);
    };
    const ext = /** @type {string | undefined} */ (params.ext);
    return {
      query: Array.from(query).slice(0, 256).join(""), queryTruncated: Array.from(query).length > 256,
      filterRepos: list("repo").map(repo => repo.includes("/") ? repo : "VoiceOfML/" + repo),
      filterExtensions: ext === undefined && !initialized ? null : (ext ? ext.split(",").filter(Boolean) : []),
      sort: params.sort === "name" || params.sort === "size" ? params.sort : "relevance",
      searchFolders: params.search_folders !== "false", exact: params.exact !== "0",
      useLocalMode: params.local !== "0", recordHistory: params.history !== "0", useMirrorLinks: params.mirror !== "0",
      leftSidebarOpen: params.sidebar !== "0", rightSidebarOpen: params.filters === "1", wide: params.wide === "1",
      browserRepo: /** @type {string | null} */ (params.view || null),
      browserPath: typeof params.view_path === "string" ? params.view_path : "",
    };
  }
  globalThis.VoiceOfMLRoute = { parse, buildParams, repoParamValue, url, project };
})();
