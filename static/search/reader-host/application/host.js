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
      if (deps.hashRoute) { restoreFocus = restoreFocus !== false; restoreScroll = restoreScroll !== false; }
      if (!overlay) return false;
      revision++;
      closing = false;
      openedSearchParams = null;
      openedSearchBaseUrl = null;
      openedSearchBaseToken = null;
      overlay = null;
      const returnFocus = navigation.unmount();
      if (overlay) return true;
      const saved = position.scroll;
      if (restoreScroll) restoreOverlayScroll(saved);
      if (restoreFocus) {
        if (saved?.resultFocus) position.restoreFocus(saved);
        else if (returnFocus?.isConnected) returnFocus.focus({ preventScroll: true });
      }
      return true;
    }
    /** @param {URL} url @param {boolean} [addHistory] @param {boolean} [fromSidebar] */
    function openReaderOverlay(url, addHistory = true, fromSidebar = false) {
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
        const replacingDrawer = !fromSidebar && !!current
          && (current.voiceSearchDrawer === "left" || current.voiceSearchDrawer === "right");
        const baseToken = current && typeof current.voiceSearchBaseToken === "string" ? current.voiceSearchBaseToken : null;
        const baseUrl = replacingDrawer && current && typeof current.voiceSearchDrawerBase === "string"
          ? current.voiceSearchDrawerBase : location.href;
        openedSearchBaseUrl = baseUrl;
        openedSearchBaseToken = baseToken;
        if (replacingDrawer) {
          navigation.remember(url, /** @type {object} */ (position.scroll), true, {
            searchUrl: location.href, searchBaseUrl: baseUrl, searchBaseToken: baseToken
          });
        } else {
          navigation.remember(url, /** @type {object} */ (position.scroll), false, {
            searchBaseUrl: baseUrl, searchBaseToken: baseToken
          });
        }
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
      if ((deps.hashRoute ? !["/search/", "/search/index.html"].includes(location.pathname) : location.pathname.split("/").filter(Boolean).length > 1) || history.state?.voiceReaderOverlay) return;
      const previous = overlay, owner = revision;
      if (fromTraversal && previous && matchesOpenedSearchEntry()) {
        deps.closeOverlay();
        if (!overlay) deps.syncSearchURL?.();
        return;
      }
      // Apply the destination before disposal can synchronously start new work.
      if (deps.routeChanged()) deps.applyRoute(deps.hashRoute || !!previous);
      if (overlay !== previous || (deps.hashRoute && revision !== owner)) return;
      deps.closeOverlay();
    }
    /** @param {{voiceReaderOverlay?: boolean; readerUrl?: string; searchBaseUrl?: string; searchBaseToken?: string} | null} state */
    function restoreReaderOverlay(state) {
      if (!state || !state.voiceReaderOverlay || !state.readerUrl) {
        deps.reconcile(); return;
      }
      try {
        const url = navigation.parse(state.readerUrl);
        const owner = revision + (overlay ? 1 : 0);
        deps.closeOverlay(false, false);
        if (revision !== owner) return;
        openedSearchBaseUrl = typeof state.searchBaseUrl === "string" ? state.searchBaseUrl : null;
        openedSearchBaseToken = typeof state.searchBaseToken === "string" ? state.searchBaseToken : null;
        deps.openOverlay(url, false);
      } catch (_) {}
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
        const share = new URL(current.href);
        share.searchParams.delete("nav"); share.searchParams.delete("return");
        const prior = navigation.reusedMount && state?.voiceReaderOverlay && state.readerUrl === current.href && share.href === location.href ? state.searchUrl : null;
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
      closing = true;
      navigation.dismiss();
      const returnUrl = resolveReaderCloseUrl(deps.hashRoute ? "/search/" : "/");
      if (!history.state?.voiceReaderOverlay) {
        const returnFocus = navigation.returnFocus;
        history.replaceState(history.state, "", returnUrl);
        deps.reconcile();
        if (deps.hashRoute && returnFocus && returnFocus.isConnected) returnFocus.focus();
        return;
      }
      const previous = overlay, owner = revision;
      history.back();
      // A delayed Back still owns its Reader entry for Forward. Reopening the
      // parked iframe advances the revision for the next close.
      setTimeout(() => {
        if (!closing || overlay !== previous || revision !== owner) return;
        navigation.showCloseRecovery(returnUrl);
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
      if (overlay) return;
      try {
        const saved = /** @type {{shareUrl?: string; readerUrl?: string; returnScroll?: ReaderReturnPosition} | null} */ (navigation.saved());
        if (!saved || saved.shareUrl !== location.href || !saved.readerUrl) return;
        const url = navigation.parse(saved.readerUrl);
        position.setScroll(saved.returnScroll || null);
        const baseToken = history.state && typeof history.state === "object"
          && typeof history.state.voiceSearchBaseToken === "string" ? history.state.voiceSearchBaseToken : null;
        openedSearchBaseUrl = location.href;
        openedSearchBaseToken = baseToken;
        /** @type {{voiceReaderOverlay: true; readerUrl: string; searchUrl: string; searchBaseUrl: string; searchBaseToken?: string}} */
        const state = { voiceReaderOverlay: true, readerUrl: url.href, searchUrl: location.href, searchBaseUrl: location.href };
        if (baseToken) state.searchBaseToken = baseToken;
        history.replaceState(state, "", saved.shareUrl);
        deps.openOverlay(url, false);
      } catch (_) {}
    }
    return Object.freeze({ navigation, keys, currentReaderSearchParams, normalizeReaderReturnUrl, syncReaderFolderFilter,
      closeReaderOverlay, openReaderOverlay, reconcileSearchDestination, restoreReaderOverlay,
      handleReaderMessage, navigateToReader, restoreReaderFromSession,
      get overlay() { return overlay; }, get closing() { return closing; },
      get returnSnapshot() { return snapshot; }
    });
  }
  globalThis.VoiceOfMLReaderHost = Object.freeze({ create });
})();
