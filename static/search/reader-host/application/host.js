// Coordinates the search/Reader handoff; reader-navigation owns iframe/history mechanics.
(function () {
  /** @param {ReaderHostDependencies} deps */
  function create(deps) {
    const position = deps.position;
    /** @type {HTMLIFrameElement | null} */
    let overlay = null;
    let revision = 0, closing = false;
    /** @type {URLSearchParams | null} */
    let openedSearchParams = null;
    /** @type {unknown} */
    let openedSearchState = null;
    /** @type {{searchState: unknown; returnUrl: string} | null} */
    let pendingClose = null;
    /** @type {{saved: ReaderReturnPosition | null; returnFocus: HTMLElement | null; restoreFocus: boolean} | null} */
    let deferredCloseRestore = null;
    /** @type {string | null} */
    let openedSearchBaseUrl = null;
    /** @type {string | null} */
    let openedSearchBaseToken = null;
    /** @type {ReaderHostSnapshot | null} */
    let snapshot = null;
    const keys = Object.freeze([
      "q", "min_size", "max_size", "ext", "history", "mirror", "sort",
      "search_folders", "exact", ...(deps.hashRoute ? ["local"] : []), "sidebar", "filters", "wide", "repo",
      "view", "view_path"
    ]);
    const navigation = deps.createNavigation({
      resume: url => deps.navigate(url),
      close: () => { if (overlay) deps.handleMessage({ origin: location.origin,
        source: overlay.contentWindow, data: { type: "voice-reader-close" } }); }
    });
    function currentReaderSearchParams() {
      const params = deps.buildParams();
      if (deps.hashRoute) {
        const query = deps.readQuery().trim();
        if (query) params.set("q", query);
      }
      return params;
    }
    /** @param {string} rawUrl */
    function normalizeReaderReturnUrl(rawUrl) {
      try {
        const target = new URL(rawUrl || "/search/", location.origin);
        if (target.origin !== location.origin) return new URL("/search/", location.origin).href;
        if (target.pathname === "/") return new URL("/search/", location.origin).href;
        return target.href;
      } catch (_) { return new URL("/search/", location.origin).href; }
    }
    /** @param {URL} target */
    function merge(target) {
      return navigation.mergeSearchParams(target, deps.currentParams(), { hashRoute: deps.hashRoute, keys });
    }
    /** @param {string} rawUrl */
    function syncReaderFolderFilter(rawUrl) {
      try {
        const readerUrl = new URL(rawUrl, location.origin);
        const raw = readerUrl.searchParams.get("folder_url");
        if (!raw) return readerUrl.href;
        readerUrl.searchParams.set("folder_url", merge(new URL(raw, location.origin)).href);
        return readerUrl.href;
      } catch (_) { return rawUrl; }
    }
    /** @param {ReaderReturnPosition | null} saved */
    function restoreOverlayScroll(saved) {
      if (saved && snapshot && deps.snapshotChanged(snapshot, saved.viewKey)) {
        position.setScroll(null);
        deps.restoreSnapshot(saved.viewKey);
        position.setScroll({ ...saved, route: location.href });
      }
      deps.restoreScroll();
      snapshot = null;
    }
    function closeReaderOverlay(restoreFocus = true, restoreScroll = true) {
      pendingClose = null;
      if (deps.hashRoute) { restoreFocus = restoreFocus !== false; restoreScroll = restoreScroll !== false; }
      if (!overlay) return false;
      revision++;
      closing = false;
      openedSearchParams = null;
      openedSearchState = null;
      openedSearchBaseUrl = null;
      openedSearchBaseToken = null;
      overlay = null;
      const returnFocus = navigation.unmount();
      if (overlay) return true;
      const saved = position.scroll;
      if (restoreScroll) restoreOverlayScroll(saved);
      if (restoreFocus) {
        if (saved?.resultFocus || saved?.focus) position.restoreFocus(saved);
        if ((typeof document === "undefined" || document.activeElement === document.body ||
            document.activeElement === null) && returnFocus?.isConnected)
          returnFocus.focus({ preventScroll: true });
      }
      return true;
    }
    function restoreDeferredClose() {
      const pending = deferredCloseRestore;
      if (!pending) return;
      deferredCloseRestore = null;
      const saved = pending.saved;
      if (saved && saved.route === location.href) position.setScroll(saved);
      restoreOverlayScroll(position.scroll);
      if (!pending.restoreFocus) return;
      if (saved?.resultFocus || saved?.focus) position.restoreFocus(saved, false, true);
      if ((typeof document === "undefined" || document.activeElement === document.body ||
          document.activeElement === null) && pending.returnFocus?.isConnected)
        pending.returnFocus.focus({ preventScroll: true });
    }
    function repairPendingClose() {
      const pending = pendingClose;
      if (!pending) return;
      pendingClose = null;
      if (!navigation.isOwnedReaderState(history.state)) return;
      try { history.replaceState(pending.searchState, "", pending.returnUrl); } catch (_) { return; }
      deps.reconcile();
      deps.syncSearchURL?.();
      restoreDeferredClose();
    }
    /** @param {URL} url @param {boolean} [addHistory] @param {boolean} [fromSidebar] */
    function openReaderOverlay(url, addHistory = true, fromSidebar = false) {
      repairPendingClose();
      deferredCloseRestore = null;
      void fromSidebar;
      if (deps.hashRoute) addHistory = addHistory !== false;
      const owner = ++revision;
      const params = addHistory ? deps.currentParams() : null;
      if (addHistory && !position.scroll) {
        const saved = deps.captureScroll();
        position.setScroll(saved);
        snapshot = deps.saveSnapshot(saved?.viewKey || deps.getViewKey());
      }
      const mounted = navigation.mount(url, addHistory);
      if (revision !== owner) return;
      overlay = mounted;
      if (!overlay) return;
      closing = false;
      openedSearchParams = params;
      if (addHistory) {
        const current = history.state && typeof history.state === "object" ? history.state : null;
        openedSearchState = current && current.voiceReaderOverlay !== true ? { ...current } : null;
        const baseToken = current && typeof current.voiceSearchBaseToken === "string" ? current.voiceSearchBaseToken : null;
        const baseUrl = location.href;
        openedSearchBaseUrl = baseUrl;
        openedSearchBaseToken = baseToken;
        navigation.remember(url, /** @type {object} */ (position.scroll), false, {
          searchBaseUrl: baseUrl, searchBaseToken: baseToken
        });
      }
    }
    function matchesOpenedSearchEntry() {
      if (openedSearchBaseToken && history.state && typeof history.state === "object"
          && history.state.voiceSearchBaseToken === openedSearchBaseToken) return true;
      if (!openedSearchBaseUrl) return false;
      try {
        return new URL(location.href).href === new URL(openedSearchBaseUrl, location.origin).href;
      } catch (_) { return false; }
    }
    /** @param {boolean} [fromTraversal] */
    function reconcileSearchDestination(fromTraversal = false) {
      if ((deps.hashRoute ? !["/search/", "/search/index.html"].includes(location.pathname) : location.pathname.split("/").filter(Boolean).length > 1) || navigation.isOwnedReaderState(history.state)) return;
      const previous = overlay, owner = revision;
      if (fromTraversal && previous && matchesOpenedSearchEntry()) {
        try {
          const current = navigation.readerUrl;
          if (current) navigation.clear(new URL(current, location.origin));
        } catch (_) {}
        deps.closeOverlay();
        if (!overlay) deps.syncSearchURL?.();
        return;
      }
      // Apply the destination before disposal can synchronously start new work.
      if (deps.routeChanged()) deps.applyRoute(deps.hashRoute || !!previous);
      if (overlay !== previous || (deps.hashRoute && revision !== owner)) return;
      deps.closeOverlay();
      if (deferredCloseRestore) restoreDeferredClose();
    }
    function discardStaleReaderEntry() {
      try {
        if (overlay) {
          const owner = revision + 1;
          deps.closeOverlay(false, false);
          if (revision !== owner) return;
        }
        let cleanUrl = navigation.stripReaderParam(location.href);
        try {
          const root = new URL(navigation.defaultSearchUrl(), location.origin);
          if (new URL(cleanUrl, location.origin).pathname !== root.pathname) cleanUrl = root.href;
        } catch (_) { cleanUrl = navigation.defaultSearchUrl(); }
        history.replaceState(null, "", cleanUrl);
        deps.syncSearchURL?.();
        navigation.pruneStaleSession();
      } catch (_) {}
    }
    /** @param {{voiceReaderOverlay?: boolean; readerUrl?: string; searchBaseUrl?: string; searchBaseToken?: string; searchUrl?: string; navVersion?: number; navTabId?: string; navEntryId?: string} | null} state */
    function restoreReaderOverlay(state) {
      if (!state || !state.voiceReaderOverlay) {
        deps.reconcile(); return false;
      }
      if (!navigation.isOwnedReaderState(state)) {
        discardStaleReaderEntry();
        return false;
      }
      try {
        const url = navigation.parse(/** @type {string} */ (state.readerUrl));
        const owner = revision + (overlay ? 1 : 0);
        deps.closeOverlay(false, false);
        if (revision !== owner) return false;
        openedSearchBaseUrl = typeof state.searchBaseUrl === "string" ? state.searchBaseUrl
          : typeof state.searchUrl === "string" ? state.searchUrl : null;
        openedSearchBaseToken = typeof state.searchBaseToken === "string" ? state.searchBaseToken : null;
        deps.openOverlay(url, false);
        return true;
      } catch (_) {
        discardStaleReaderEntry();
        return false;
      }
    }
    /** @param {URL} reader */
    function openSharedReader(reader) {
      const target = new URL(reader.href);
      target.searchParams.delete("nav");
      target.searchParams.set("return", navigation.stripReaderParam(location.href));
      location.replace(target.href);
      return true;
    }
    function restoreReaderFromLocation() {
      const locationReader = navigation.readerParamUrl();
      const state = history.state;
      if (!locationReader) {
        if (state && typeof state === "object" && state.voiceReaderOverlay) {
          const cleanState = { ...state };
          delete cleanState.voiceReaderOverlay;
          delete cleanState.readerUrl;
          delete cleanState.searchUrl;
          delete cleanState.searchBaseUrl;
          delete cleanState.searchBaseToken;
          delete cleanState.navVersion;
          delete cleanState.navTabId;
          delete cleanState.navEntryId;
          try { history.replaceState(cleanState, "", location.href); } catch (_) {}
        }
        navigation.pruneStaleSession();
        return false;
      }
      if (!navigation.isOwnedReaderState(state)) {
        // A shared top-level link has no history envelope. Open its validated
        // Reader URL standalone; only an obsolete overlay entry stays blocked.
        if (!state || typeof state !== "object" || state.voiceReaderOverlay !== true)
          return openSharedReader(locationReader);
        try { history.replaceState(null, "", navigation.stripReaderParam(location.href)); } catch (_) {}
        navigation.pruneStaleSession();
        return false;
      }
      try {
        const url = navigation.parse(/** @type {string} */ (state.readerUrl));
        const record = /** @type {{navTabId?: unknown; navEntryId?: unknown; returnScroll?: ReaderReturnPosition} | null} */ (navigation.saved());
        if (record && record.navTabId === state.navTabId && record.navEntryId === state.navEntryId && record.returnScroll)
          position.setScroll(record.returnScroll);
        openedSearchBaseUrl = typeof state.searchBaseUrl === "string" ? state.searchBaseUrl
          : typeof state.searchUrl === "string" ? state.searchUrl : location.href;
        openedSearchBaseToken = typeof state.searchBaseToken === "string" ? state.searchBaseToken : null;
        deps.openOverlay(url, false);
        navigation.pruneStaleSession(state.navEntryId);
        return true;
      } catch (_) {
        try { history.replaceState(null, "", navigation.stripReaderParam(location.href)); } catch (_) {}
        return false;
      }
    }
    /** @param {URL} target */
    function isReaderReturnTarget(target) {
      return target.origin === location.origin && !target.username && !target.password &&
        (deps.hashRoute || target.pathname.split("/").filter(Boolean).length <= 1) &&
        (!deps.hashRoute || ["/search/", "/search/index.html"].includes(target.pathname));
    }
    /** @param {string} fallback */
    function resolveReaderCloseUrl(fallback) {
      try {
        const current = new URL(navigation.readerUrl || /** @type {HTMLIFrameElement} */ (overlay).src, location.origin);
        // The actual prior entry wins over a stale iframe return hint.
        const state = history.state;
        const prior = navigation.reusedMount && navigation.isOwnedReaderState(state) && state.readerUrl === current.href
          ? state.searchUrl : null;
        const target = new URL(prior || current.searchParams.get("return") || fallback, location.origin);
        if (isReaderReturnTarget(target)) return target.href;
        if (deps.hashRoute) return new URL("/search/", location.origin).href;
      } catch (_) {}
      return fallback;
    }
    /** @param {ReaderHostMessage['data']} message */
    function closeFromReader(message) {
      if (closing) return;
      navigation.persistProgress(message.progress);
      const returnUrl = resolveReaderCloseUrl(deps.hashRoute ? "/search/" : "/");
      const searchState = openedSearchState;
      try {
        const current = navigation.readerUrl;
        if (current) navigation.clear(new URL(current, location.origin));
      } catch (_) {}
      if (!navigation.isOwnedReaderState(history.state)) {
        closing = true;
        navigation.dismiss();
        const returnFocus = navigation.returnFocus;
        history.replaceState(history.state, "", returnUrl);
        deps.reconcile();
        if (deps.hashRoute && returnFocus && returnFocus.isConnected) returnFocus.focus();
        return;
      }
      // Restore the search view immediately instead of waiting for Back or
      // exposing a recovery interstitial if the browser delays history traversal.
      // Focus and scroll restore once the URL reaches the search entry.
      const savedReturn = position.scroll;
      const returnFocus = navigation.returnFocus;
      closeReaderOverlay(false, false);
      deferredCloseRestore = { saved: savedReturn, returnFocus, restoreFocus: true };
      // Keep the search shell immediately focusable while the URL catches up.
      if (savedReturn) position.restoreFocus(savedReturn, true, true);
      if ((typeof document === "undefined" || document.activeElement === document.body ||
          document.activeElement === null) && returnFocus?.isConnected)
        returnFocus.focus({ preventScroll: true });
      history.back();
      const pending = { searchState, returnUrl };
      pendingClose = pending;
      setTimeout(() => {
        if (pendingClose === pending) repairPendingClose();
      }, 1000);
    }
    /** @param {ReaderHostMessage} event */
    function handleReaderMessage(event) {
      if (!navigation.accepts(/** @type {MessageEvent} */ (event))) return;
      const message = event.data || {};
      if (message.type === "voice-reader-close") {
        closeFromReader(message);
        return;
      }
      if (message.type === "voice-reader-theme") {
        if (message.theme !== "dark" && message.theme !== "light") return;
        deps.applyTheme(message.theme);
        return;
      }
      if (closing) return;
      if (message.type === "voice-reader-open") {
        try { overlay = navigation.replace(/** @type {string} */ (message.url), /** @type {object} */ (position.scroll)); } catch (_) {}
        return;
      }
      if (message.type === "voice-reader-navigate") navigateFromReader(message);
    }
    /** @param {ReaderHostMessage['data']} message */
    function navigateFromReader(message) {
      try {
        const target = new URL(/** @type {string} */ (message.url), location.origin);
        const searchPaths = deps.hashRoute ? ["/search/", "/search/index.html"] : ["/"];
        if (target.origin !== location.origin || !searchPaths.includes(target.pathname)) return;
        if (deps.hashRoute && !target.hash.startsWith("#/")) return;
        const prior = navigation.searchLocation();
        const params = openedSearchParams || (!prior ? deps.currentParams() : deps.hashRoute
          ? new URLSearchParams(prior.hash.split("?", 2)[1] || "") : prior.searchParams);
        history.replaceState(null, "", navigation.mergeSearchParams(target, params, { hashRoute: deps.hashRoute, keys }).href);
        deps.reconcile();
      } catch (_) {}
    }
    /** @param {string} rawUrl @param {string} [returnUrl] */
    function navigateToReader(rawUrl, returnUrl, fromSidebar = false) {
      let target;
      try { target = navigation.parse(rawUrl); }
      catch (_) { return false; }
      const source = location.href;
      deps.prepareSearch();
      // The iframe makes the search shell inert; keep the source drawer in the return route.
      if (!fromSidebar) deps.closeMobileSidebars();
      // A captured source URL (e.g. from random discovery) still refers to this entry.
      const destination = returnUrl && returnUrl !== source ? returnUrl : location.href;
      const url = navigation.prepare(deps.syncFolder(target.href), deps.normalizeReturn(destination));
      deps.openOverlay(url, true, fromSidebar);
      return true;
    }
    function restoreReaderFromSession() {
      return restoreReaderFromLocation();
    }
    return Object.freeze({ navigation, keys, currentReaderSearchParams, normalizeReaderReturnUrl, syncReaderFolderFilter,
      closeReaderOverlay, openReaderOverlay, reconcileSearchDestination, restoreReaderOverlay,
      restoreReaderFromLocation, handleReaderMessage, navigateToReader, restoreReaderFromSession,
      get overlay() { return overlay; }, get closing() { return closing; },
      get pendingCloseRestore() { return !!deferredCloseRestore; },
      get returnSnapshot() { return snapshot; }
    });
  }
  globalThis.VoiceOfMLReaderHost = Object.freeze({ create });
})();
