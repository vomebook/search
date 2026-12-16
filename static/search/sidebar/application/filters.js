// Sidebar filters: repository and extension selection for the global search page.
(function () {
  /** @param {VoiceOfMLFilterDependencies} deps */
  function create(deps) {
    let filterRenderToken = 0, filterRenderDone = 0;

    /** @param {number} [routeId] */
    function isCurrentRoute(routeId) {
      return !routeId || routeId === deps.readView().routeId;
    }

    /** @param {number} [routeId] */
    async function renderFilters(routeId) {
      const token = ++filterRenderToken;
      const extensionPromise = renderExtensionFilter(routeId);
      await renderRepoFilter(routeId, token);
      await extensionPromise;
      if (isCurrentRoute(routeId) && token === filterRenderToken) filterRenderDone = token;
    }

    /** @param {number} [routeId] */
    function retainFilterRenderingForRoute(routeId) {
      if (filterRenderDone !== filterRenderToken) renderFilters(routeId);
    }

    async function loadRepoCounts() {
      /** @type {VoiceOfMLFilterCount[] | null} */
      let repos = deps.readView().repos;
      if (repos?.length) return repos;
      try {
        const initial = await deps.initial(null);
        if (initial && Array.isArray(initial.repos)) repos = initial.repos;
      } catch (e) {}
      if (!repos?.length && deps.readView().apiAvailable) {
        try {
          repos = await deps.fetchRepos();
        } catch (e) {}
      }
      return repos;
    }

    /** @param {number} [routeId] @param {number} [token] */
    async function renderRepoFilter(routeId, token = filterRenderToken) {
      const repos = await loadRepoCounts();
      if (isCurrentRoute(routeId) && token === filterRenderToken) showRepoFilter(repos);
    }

    /** @param {VoiceOfMLFilterCount[] | null} repos */
    function showRepoFilter(repos) {
      const ordered = Array.isArray(repos) ? repos.slice() : [];
      ordered.sort((a, b) => (a.count || 0) - (b.count || 0) ||
        String(a.name || "").localeCompare(String(b.name || ""), "zh-CN"));
      const items = ordered.map(repo => ({key: repo.name, label: repo.name.split("/").pop() || "", count: repo.count}));
      deps.lists.renderCheckboxList(deps.elements.repoList, items, deps.readView().selectedRepos, vals => deps.selectRepos(vals));
    }

    let extensionFilterRenderId = 0;

    function localExtensionCounts() {
      if (!deps.hasExtensionCounts()) return null;
      const counts = deps.extensionCounts(null);
      const names = Object.keys(counts).sort();
      return names.length ? names.map(name => ({name, count: counts[name] || 0})) : null;
    }

    /** @param {number} renderId @param {number} [routeId] */
    function isCurrentExtensionRender(renderId, routeId) {
      return renderId === extensionFilterRenderId && isCurrentRoute(routeId);
    }

    /** @param {VoiceOfMLFilterCount[]} extData */
    function includeSelectedExtensions(extData) {
      const extMap = /** @type {Record<string, boolean>} */ ({});
      for (const item of extData) {
        if (item && item.name) extMap[item.name] = true;
      }
      for (const selected of deps.readView().selectedExtensions) {
        if (selected && !extMap[selected]) {
          extData.push({name: selected, count: 0});
          extMap[selected] = true;
        }
      }
    }

    /** @param {VoiceOfMLFilterCount[]} extData */
    function showExtensionFilter(extData) {
      deps.publishExtensions(extData.filter(item => item && typeof item.name === "string"));
      includeSelectedExtensions(extData);
      const ordered = [];
      const rest = [];
      for (const item of extData) {
        if (!item || typeof item.name !== "string") continue;
        const index = deps.orderedExtensions.indexOf(item.name);
        if (index < 0) rest.push(item);
        else ordered.push({name: item.name, index, count: item.count || 0});
      }
      ordered.sort((a, b) => a.index - b.index || a.name.localeCompare(b.name));
      const items = ordered.map(item => ({key: item.name, label: "." + item.name, count: item.count}));
      deps.lists.renderExtensionTree(deps.elements.extList, items, rest, deps.readView().selectedExtensions, vals => deps.selectExtensions(vals));
    }

    /** @param {number} [routeId] */
    async function renderExtensionFilter(routeId) {
      const renderId = ++extensionFilterRenderId;
      /** @type {VoiceOfMLFilterCount[] | null} */
      let extData = localExtensionCounts();
      if (extData === null && deps.readView().apiAvailable) {
        try {
          /** @type {VoiceOfMLFilterCount[] | null} */
          const fetched = await deps.fetchExtensions(null);
          extData = fetched;
        } catch (e) {}
      }
      if (isCurrentExtensionRender(renderId, routeId)) showExtensionFilter(Array.isArray(extData) ? extData : []);
    }

    return { render: renderFilters, renderExtensions: renderExtensionFilter, renderRepos: renderRepoFilter, retain: retainFilterRenderingForRoute, status: () => ({token: filterRenderToken, done: filterRenderDone}) };
  }

  /** @param {string[]} available @param {string[]} selected @param {boolean} invert */
  function bulkExtensions(available, selected, invert) {
    const current = new Set(selected);
    if (invert) return available.filter(extension => !current.has(extension));
    return available.every(extension => current.has(extension)) ? [] : available.slice();
  }

  globalThis.VoiceOfMLSidebarFilters = { create, bulkExtensions };
})();
