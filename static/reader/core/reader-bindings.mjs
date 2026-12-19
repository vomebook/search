/** @param {HTMLElement} viewport @param {(event: Event) => void} onIntent */
export function bindReaderScrollIntent(viewport, onIntent) {
  /** @type {{id: number, y: number} | null} */
  let touch = null;
  viewport.addEventListener("wheel", (event) => {
    if ([event.deltaY, !event.ctrlKey].every(Boolean)) onIntent(event);
  }, { passive: true });
  viewport.addEventListener("touchstart", (event) => {
    const start = [null, event.touches[0]][Number(event.touches.length === 1)];
    touch = start ? { id: start.identifier, y: start.clientY } : null;
  }, { passive: true });
  viewport.addEventListener("touchmove", (event) => {
    const move = [null, event.touches[0]][Number(event.touches.length === 1)];
    if (touch && move && move.identifier === touch.id && Math.abs(move.clientY - touch.y) > 8) {
      touch = null;
      onIntent(event);
    }
  }, { passive: true });
  for (const type of ["touchend", "touchcancel"])
    viewport.addEventListener(type, () => { touch = null; }, { passive: true });
  viewport.addEventListener("pointerdown", (event) => {
    // Body taps and selection starts are not navigation. Keep scrollbar and
    // middle-button autoscroll intent when the browser delivers these events.
    if (event.pointerType !== "mouse") return;
    const x = event.clientX - viewport.getBoundingClientRect().left - viewport.clientLeft;
    const onScrollbar = [x < 0, x >= viewport.clientWidth].some(Boolean);
    const primaryAction = [
      event.button === 0,
      event.target === viewport,
      viewport.scrollHeight > viewport.clientHeight,
      onScrollbar
    ].every(Boolean);
    if ([event.button === 1, primaryAction].some(Boolean)) onIntent(event);
  }, { passive: true });
}

/** @param {string} raw */
function parseSourceMetadata(raw) {
  const value = /** @type {unknown} */ (JSON.parse(raw));
  const valid = [Boolean(value), typeof value === "object", !Array.isArray(value)];
  return /** @type {Record<string, unknown> | null} */ (
    [null, /** @type {Record<string, unknown>} */ (value)][Number(valid.every(Boolean))]
  );
}

/** @param {import('../../../typings/reader-bindings-strict').ReaderBindingsContext} readerContext */
export function createReaderBindings(readerContext) {
  /** @param {{dispose(): void} | null | undefined} resource */
  function disposeResource(resource) {
    resource?.dispose();
  }

  function trackStartupOwners() {
    readerContext.readerRuntime.track(readerContext.readerRequestManager);
    readerContext.readerRuntime.track(readerContext.formatAdapters);
    readerContext.readerRuntime.track(window.__VOICE_PDF_PRELOAD__);
    readerContext.readerRuntime.track(window.__VOICE_READER_CHAPTER_PRELOAD__);
  }

  function publishDiagnosticsAndInstallCompatibility() {
    window.VoiceOfMLReaderPdfDiagnostics = readerContext.pdfDiagnostics;
    readerContext.trackReaderResource(() => {
      readerContext.pdfPageTimings.length = 0;
      if (window.VoiceOfMLReaderPdfDiagnostics === readerContext.pdfDiagnostics) delete window.VoiceOfMLReaderPdfDiagnostics;
    });

    // Polyfills for pdf.js: neither helper has a direct
    // caller in first-party code, but both are required by pinned vendor bundles.
    if (!Map.prototype.getOrInsertComputed) {
      Map.prototype.getOrInsertComputed = function (key, callback) {
        if (this.has(key)) return this.get(key);
        const value = callback(key);
        this.set(key, value);
        return value;
      };
    }
    if (!Math.sumPrecise) {
      Math.sumPrecise = function (values) {
        let sum = 0;
        let correction = 0;
        for (const value of values) {
          const next = sum + value;
          correction += Math.abs(sum) >= Math.abs(value) ? sum - next + value : value - next + sum;
          sum = next;
        }
        return sum + correction;
      };
    }
  }

  function readSelectedSourceSession() {
    try {
      readerContext.localReaderData = parseSourceMetadata(sessionStorage.getItem(`reader-source:${readerContext.readerId}`) || "null");
      if (readerContext.localReaderData) sessionStorage.removeItem(`reader-source:${readerContext.readerId}`);
    } catch (_) {}
    return readerContext.localReaderData;
  }

  function applySelectedSourceParams() {
    const source = readerContext.localReaderData;
    if ([!source, typeof source !== "object"].some(Boolean)) return;
    const data = /** @type {Record<string, unknown>} */ (source);
    if (["title" in data, Boolean(data.title)].every(Boolean))
      readerContext.params.set("title", String(data.title));
    if (["repo" in data, Boolean(data.repo)].every(Boolean)) {
      const folder = data.folder;
      const folderParts = typeof folder === "string"
        ? [folder].filter(Boolean)
        : Array.isArray(folder) ? folder : [];
      readerContext.params.set("path", [data.repo, ...folderParts].join("/"));
    }
  }

  function applySourceSessionAndCachedMetadata() {
    applySelectedSourceParams();
    try {
      const cached = sessionStorage.getItem(`reader-resolve:${readerContext.readerId}`);
      if (cached) {
        readerContext.cachedReaderData = parseSourceMetadata(cached);
        readerContext.resolvedReaderData = readerContext.cachedReaderData;
        sessionStorage.removeItem(`reader-resolve:${readerContext.readerId}`);
      }
    } catch (_) {}
  }

  /** @param {import('../../../typings/reader-store-strict').RemoteStoreMessage & {type: string}} change */
  function refreshStorePanels(change) {
    const historyPanel = /** @type {HTMLElement} */ (document.querySelector("#history-panel"));
    const historyVisible = [
      ["history", "history-clear", "history-remove"].includes(change.type),
      !historyPanel.hidden
    ];
    if (historyVisible.every(Boolean)) readerContext.renderHistory();
    const bookmarksPanel = /** @type {HTMLElement} */ (document.querySelector("#bookmarks-panel"));
    const bookmarkMatch = [
      readerContext.panelState.showingAllBookmarks,
      !change.url,
      change.url === readerContext.sourceUrl
    ].some(Boolean);
    const bookmarksVisible = [
      ["bookmark", "bookmark-remove"].includes(change.type),
      bookmarkMatch,
      !bookmarksPanel.hidden
    ];
    if (bookmarksVisible.every(Boolean)) readerContext.renderBookmarks();
  }

  function publishSourceAndSubscribeToStore() {
    readerContext.readerRuntime.update("source", {
      id: readerContext.readerId,
      url: readerContext.sourceUrl,
      contentUrl: readerContext.contentUrl,
      downloadUrl: readerContext.downloadUrl,
      extension: readerContext.extension,
      metadata: readerContext.resolvedReaderData
    });
    readerContext.readerRuntime.events.on("phase", (detail) => {
      const phase = /** @type {{phase?: unknown} | null | undefined} */ (detail)?.phase;
      const valid = [Boolean(detail), typeof detail === "object", typeof phase === "string"];
      if (valid.every(Boolean)) document.documentElement.dataset.readerPhase = /** @type {string} */ (phase);
    });
    readerContext.readerRuntime.track(
      VoiceOfMLReaderStore.subscribe?.((change) => {
        const remote = change?.remote;
        const type = change?.type;
        const invalid = [!remote, typeof type !== "string", readerContext.readerLifecycle.disposed];
        if (invalid.some(Boolean)) return;
        const typedChange = /** @type {{type: string, url?: unknown}} */ (change);
        const removal = [
          typedChange.type === "history-clear",
          [typedChange.type === "history-remove", typedChange.url === readerContext.sourceUrl].every(Boolean)
        ].some(Boolean);
        if (removal) {
          readerContext.historySuppressed = true;
          readerContext.readerRuntime.cancel(readerContext.saveTimer);
          readerContext.saveTimer = readerContext.saveDeadline = 0;
        }
        refreshStorePanels(/** @type {import('../../../typings/reader-store-strict').RemoteStoreMessage & {type: string}} */ (typedChange));
      })
    );

    readerContext.setReaderPhase("startup");
  }

  function initializePanelAccessibility() {
    document.querySelectorAll('.reader-toolbar svg, #history-panel > header svg').forEach(node => {
      node.setAttribute('aria-hidden', 'true'); node.setAttribute('focusable', 'false');
    });
    document.querySelector(".reader-skip-link")?.addEventListener("click", (event) => {
      event.preventDefault();
      readerContext.setReaderPanelOpen(false);
      readerContext.viewport.focus({ preventScroll: true });
    });
  }

  function mountInitialLoadingFeedback() {
    readerContext.loadingIndicator.className = "reader-loading-indicator";
    readerContext.loadingIndicator.setAttribute("role", "status");
    readerContext.loadingIndicator.innerHTML =
      '<span class="reader-loading-spinner" aria-hidden="true"></span><span>正在加载正文...</span>';
    readerContext.content.appendChild(readerContext.loadingIndicator);
    readerContext.content.dataset.mode = readerContext.capability.mode || "unsupported";
  }

  function initializeDocumentTitle() {
    let savedZoom = null;
    try { savedZoom = localStorage.getItem("reader-zoom"); } catch (_) {}
    const source = readerContext.localReaderData;
    const localTitle = /** @type {{title?: unknown} | null | undefined} */ (source)?.title ?? null;
    const rawTitle = [readerContext.params.get("title"), localTitle, readerContext.sourceName].find(Boolean) || "";
    readerContext.updateDocumentState({
      title: String(rawTitle).trim() || readerContext.sourceName,
      zoom: Math.min(4, Math.max(0.25, Number(/** @type {string | number} */ ([savedZoom, 100].find(Boolean))) / 100))
    });
  }

  let ownsReloadedOverlayEntry = false;

  /** @param {URL} url */
  function isSearchReturn(url) {
    return [
      url.origin === location.origin,
      !url.username,
      !url.password,
      ["/search/", "/search/index.html"].includes(url.pathname)
    ].every(Boolean);
  }

  /** @param {string} entryUrl */
  function readReturnNavigationUrl(entryUrl) {
    if (entryUrl) return new URL(entryUrl, location.origin);
    const saved = JSON.parse(/** @type {string} */ ([
      sessionStorage.getItem("reader-navigation-current"), "null"
    ].find(Boolean)));
    if (saved?.shareUrl === location.href && saved.readerUrl)
      return new URL(saved.readerUrl, location.origin);
    return null;
  }

  /** @param {URL} stateUrl */
  function matchesReloadedReader(stateUrl) {
    const cleanStateUrl = new URL(stateUrl.href);
    cleanStateUrl.searchParams.delete("return");
    cleanStateUrl.searchParams.delete("nav");
    return [
      stateUrl.origin === location.origin,
      stateUrl.pathname === "/search/static/reader.html",
      cleanStateUrl.href === location.href
    ].every(Boolean);
  }

  /** @param {{searchUrl?: unknown}} state */
  function canUseOverlayHistory(state) {
    const valid = [window === window.top, typeof state.searchUrl === "string"];
    if (!valid.every(Boolean)) return false;
    return isSearchReturn(new URL(/** @type {string} */ (state.searchUrl), location.origin));
  }

  function restoreReturnNavigation() {
    try {
      const state = history.state;
      const entryUrl = state?.voiceReaderOverlay && typeof state.readerUrl === "string" ? state.readerUrl : "";
      const stateUrl = readReturnNavigationUrl(entryUrl);
      if (!stateUrl || !matchesReloadedReader(stateUrl)) return;
      if (!readerContext.returnUrl) readerContext.returnUrl = stateUrl.searchParams.get("return") || "";
      if (!readerContext.returnNavigationToken) readerContext.returnNavigationToken = stateUrl.searchParams.get("nav") || "";
      readerContext.returnNeedsReload = true;
      // Session-only restoration (e.g. a copied tab) cannot prove the
      // browser has a prior search entry. Keep the replace fallback there.
      ownsReloadedOverlayEntry = !!entryUrl && canUseOverlayHistory(state);
    } catch (_) {}
  }

  function validateReturnHistory() {
    try {
      const target = new URL(readerContext.returnUrl, location.origin);
      const returnHistoryKey = readerContext.returnHistoryKey;
      const storedReturnUrl = sessionStorage.getItem(/** @type {string} */ (returnHistoryKey));
      readerContext.canReturnWithHistory = !!returnHistoryKey && storedReturnUrl === target.href;
    } catch (_) {}
  }

  function ownChapterSearchClient() {
    readerContext.trackReaderResource(() => {
      disposeResource(readerContext.chapterSearchClient);
      readerContext.chapterSearchClient = null;
    });
  }

  function ownIndependentPdfResources() {
    readerContext.trackReaderResource(() => {
      disposeResource(readerContext.pdfV3Repository); disposeResource(readerContext.pdfTextLayerRepository);
    });
  }

  function ownPdfBookSearchClient() {
    readerContext.trackReaderResource(() => {
      disposeResource(readerContext.pdfBookSearchClient);
      readerContext.pdfBookSearchClient = null;
      clearTimeout(readerContext.pdfBookSearchPrefetchTimer);
      readerContext.pdfBookSearchPrefetchTimer = 0;
      readerContext.pdfBookSearchPrefetchPromise = null;
    });
  }

  function ownPdfPrefetchAndQueues() {
    readerContext.trackReaderResource(readerContext.clearPdfManifestPrefetches);
    readerContext.trackReaderResource(() => {
      for (const waiter of readerContext.pdfRenderWaiters.splice(0)) waiter.reject(readerContext.readerAbortError());
      for (const waiter of readerContext.pdfTextWaiters.splice(0)) waiter.reject(readerContext.readerAbortError());
    });
  }

  function initializeGenerations() {
    for (const generationName of ["navigation", "search", "bookmarks", "history", "pdf"])
      readerContext.nextReaderGeneration(generationName);
  }

  function mountMediaPanel() {
    readerContext.mediaTab.id = "media-tab";
    readerContext.mediaTab.type = "button";
    readerContext.mediaTab.role = "tab";
    readerContext.mediaTab.dataset.panel = "media";
    readerContext.mediaTab.textContent = "播放";
    readerContext.mediaPanel.id = "media-panel";
    readerContext.mediaPanel.className = "reader-panel-view";
    readerContext.mediaPanel.dataset.panelView = "media";
    readerContext.mediaPanel.hidden = true;
    readerContext.mediaPanel.innerHTML =
      '<div class="media-panel-content"><strong>播放状态</strong><span class="media-panel-time">尚未播放</span><button class="text-action media-panel-bookmark" type="button">在当前时间添加书签</button></div>';
    /** @type {Element} */ (document.querySelector(".reader-panel-tabs")).prepend(readerContext.mediaTab);
    /** @type {Element} */ (document.querySelector("#history-panel"))
      .insertBefore(readerContext.mediaPanel, document.querySelector("#toc-panel"));
    /** @type {Element} */ (readerContext.mediaPanel.querySelector(".media-panel-bookmark"))
      .addEventListener("click", (event) => readerContext.openBookmarkPopover(event.currentTarget instanceof HTMLElement ? event.currentTarget : undefined));
    readerContext.mediaTab.setAttribute("aria-controls", "media-panel");
    readerContext.mediaTab.setAttribute("aria-selected", "false");
    readerContext.mediaPanel.setAttribute("role", "tabpanel");
    readerContext.mediaPanel.setAttribute("aria-labelledby", "media-tab");
  }

  function restoreAndBindPageInversion() {
    try { readerContext.pageInverted = localStorage.getItem("reader-page-inversion") === "true"; } catch (_) {}

    readerContext.pageInvertToggle.addEventListener("click", () => {
      readerContext.pageInverted = !readerContext.pageInverted;
      readerContext.applyPageInversion(true);
    });
    readerContext.applyPageInversion();
  }

  /** @param {string | null} theme @param {boolean} [resume] */
  function syncReaderTheme(theme, resume = false) {
    const next = /** @type {"light" | "dark"} */ (["dark", "light"][Number(theme === "light")]);
    const transitioning = [Boolean(resume), document.documentElement.classList.contains("theme-transition")].every(Boolean);
    if ([next !== readerContext.readerTheme, transitioning].some(Boolean)) {
      readerContext.applyReaderTheme(next, false, false);
    }
  }

  /** @param {boolean} [resume] */
  function syncStoredReaderTheme(resume = false) {
    try { syncReaderTheme(localStorage.getItem("theme"), resume); } catch (_) {}
  }

  function activeReaderTheme() {
    // The Search shell also owns the first frame of embedded Readers when
    // storage is unavailable or the preference changes during module loading.
    try {
      if (window.parent !== window) {
        const theme = window.parent.document.documentElement.dataset.theme;
        if (["light", "dark"].includes(/** @type {string} */ (theme))) return /** @type {string} */ (theme);
      }
    } catch (_) {}
    try { return /** @type {"light" | "dark"} */ (["dark", "light"][Number(localStorage.getItem("theme") === "light")]); }
    catch (_) { return readerContext.readerTheme; }
  }

  function restoreReaderThemeAndBindReturn() {
    readerContext.applyReaderTheme(activeReaderTheme(), false, false);

    readerContext.readerPath.addEventListener("click", readerContext.navigateReaderFolder);
    document.querySelector("#reader-panel-path")?.addEventListener("click", readerContext.navigateReaderFolder);
    let closing = false;
    window.addEventListener("pageshow", event => {
      if (!event.persisted) return;
      closing = false;
      syncStoredReaderTheme(true);
    });
    // A parked speech iframe is shown again without a document navigation.
    window.addEventListener("voice-reader-overlay-resume", () => {
      closing = false;
      syncReaderTheme(activeReaderTheme(), true);
    });
    /** @type {Element} */ (document.querySelector("#back")).addEventListener("click", async () => {
      if (closing) return;
      closing = true;
      clearTimeout(readerContext.saveTimer);
      if (readerContext.isReaderOverlayFrame()) {
        const progress = readerContext.captureProgressEntry();
        if (progress) {
          readerContext.lastSavedProgress = JSON.stringify(progress);
          progress.closeTime = Date.now();
        }
        window.parent.postMessage({ type: "voice-reader-close", progress }, location.origin);
        return;
      }
      await Promise.race([readerContext.saveProgress(), new Promise((resolve) => setTimeout(resolve, 300))]);
      try {
        const target = new URL(readerContext.normalizeReaderReturnUrl(readerContext.returnUrl), location.origin);
        if (isSearchReturn(target)) {
          const canGoBack = [
            Boolean(readerContext.canReturnWithHistory),
            history.length > 1
          ].every(Boolean);
          if ([Boolean(ownsReloadedOverlayEntry), canGoBack].every(Boolean)) {
            // The trusted popstate loads the arrived search document. Keep the
            // session handoff and the Reader entry for native Forward.
            history.back();
            return;
          }
          readerContext.clearReturnNavigation();
          const replace = () => location.replace(target.href);
          const actionTable = [
            [() => location.assign(target.href), () => {
              if (readerContext.canReturnWithHistory && history.length > 1) history.back();
            }],
            [replace, replace]
          ];
          const actionRow = /** @type {Array<() => void>} */ (
            actionTable[Number(Boolean(readerContext.returnNeedsReload))]
          );
          /** @type {() => void} */ (actionRow[Number(canGoBack)])();
          return;
        }
      } catch (_) {}
      readerContext.clearReturnNavigation();
      location.assign("/search/");
    });
    // Replay a Back tap made before this handler was bound.
    if (window.__VOICE_READER_EARLY_BACK__?.()) /** @type {HTMLButtonElement} */ (document.querySelector("#back")).click();
  }

  function bindZoomAndPageControls() {
    readerContext.setZoom(readerContext.documentState.zoom * 100, false);
    for (const [id, delta] of /** @type {[string, number][]} */ ([
      ["#zoom-out", -10],
      ["#zoom-in", 10]
    ])) {
      /** @type {Element} */ (document.querySelector(id)).addEventListener("click", () => {
        readerContext.setZoom(Number(readerContext.zoomInput.value) + delta);
      });
    }
    readerContext.zoomInput.addEventListener("change", () => readerContext.setZoom(readerContext.zoomInput.value));
    readerContext.zoomInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        readerContext.setZoom(readerContext.zoomInput.value);
        readerContext.zoomInput.blur();
      }
    });
    const pageInput = readerContext.pageInput;
    let edited = false, commit = 0, pending = false;
    const syncPageInput = () => { pageInput.value = String(readerContext.documentState.page); };
    const commitPageInput = () => {
      if (!edited) {
        if (!pending) syncPageInput();
        return;
      }
      edited = false;
      const typed = pageInput.valueAsNumber;
      if ([!readerContext.documentState.pageCount, !Number.isFinite(typed)].some(Boolean)) {
        syncPageInput();
        return;
      }
      const request = ++commit;
      pending = true;
      void readerContext.goToPage(typed).then(() => {
        if (request !== commit) return;
        pending = false;
        if (!edited) syncPageInput();
      });
    };
    pageInput.addEventListener("input", () => { edited = true; });
    pageInput.addEventListener("change", commitPageInput);
    pageInput.addEventListener("blur", commitPageInput);
    pageInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.isComposing) {
        event.preventDefault();
        commitPageInput();
        pageInput.blur();
      }
    });

    document.addEventListener("keydown", readerContext.handleReaderKeydown);
    /** @type {Array<(delta: number) => unknown>} */
    const turnActions = [
      (delta) => readerContext.turnViewport(delta),
      (delta) => readerContext.goToPage(readerContext.documentState.page + delta)
    ];
    /** @type {(delta: number) => unknown} */
    const turn = (delta) => /** @type {(delta: number) => unknown} */ (
      turnActions[Number(Boolean(readerContext.documentState.pageCount))]
    )(delta);
    /** @type {Element} */ (document.querySelector("#page-prev"))
      .addEventListener("click", () => turn(-1));
    /** @type {Element} */ (document.querySelector("#page-next"))
      .addEventListener("click", () => turn(1));
  }

  /** @param {string} readerUrl */
  function saveSearchDocumentHandoff(readerUrl) {
    try {
      sessionStorage.removeItem("reader-navigation-restore");
      const saved = JSON.parse(/** @type {string} */ ([
        sessionStorage.getItem("reader-navigation-current"), "null"
      ].find(Boolean)));
      if (saved?.shareUrl === readerUrl && saved.readerUrl) {
        const source = new URL(saved.readerUrl, location.origin);
        const returnUrl = source.searchParams.get("return");
        const token = source.searchParams.get("nav");
        const validReturn = [
          source.origin === location.origin,
          returnUrl === location.href,
          Boolean(token),
          sessionStorage.getItem(`reader-return:${token}`) === returnUrl
        ];
        if (validReturn.every(Boolean)) {
          // The host saves focus/scroll before mounting. The app consumes this
          // handoff after loading results; it is not a history-entry identity.
          sessionStorage.setItem("reader-navigation-restore", JSON.stringify({
            readerUrl: saved.readerUrl, returnUrl
          }));
        }
      }
    } catch (_) {}
  }

  function bindReaderUiHistory() {
    if (window !== window.top) return;
    const readerUrl = location.href;
    let loadingSearch = false;
    /** @param {PopStateEvent} event */
    const restoreSearchDocument = (event) => {
      if ([!event.isTrusted, loadingSearch, readerContext.readerLifecycle.disposed].some(Boolean)) return;
      // Reloading an overlay URL creates a standalone Reader document which can
      // still own the preceding same-document search entries. Back changes the
      // URL/state first; load THAT document without another traversal or rewrite.
      if (!isSearchReturn(new URL(location.href))) return;
      loadingSearch = true;
      saveSearchDocumentHandoff(readerUrl);
      location.reload();
    };
    /** @param {PageTransitionEvent} event */
    const resume = (event) => { if (event.persisted) loadingSearch = false; };
    window.addEventListener("popstate", restoreSearchDocument);
    window.addEventListener("pageshow", resume);
    // A failed book load stops book work but leaves this document's error UI
    // alive. Keep browser navigation until the document/runtime is disposed.
    readerContext.readerRuntime.track(() => {
      window.removeEventListener("popstate", restoreSearchDocument);
      window.removeEventListener("pageshow", resume);
    });
  }

  /** @param {import('../../../typings/reader-bindings-strict').ReaderBindingsContext['panelState']['editingBookmark']} editing
   * @param {HTMLElement | null} invoker */
  function restoreEditedBookmarkFocus(editing, invoker) {
    const valid = [
      Boolean(editing),
      Boolean(invoker),
      Boolean(invoker?.isConnected) === false,
      document.activeElement === document.body
    ].every(Boolean);
    if (!valid) return;
    const currentEditing = /** @type {NonNullable<typeof editing>} */ (editing);
    const target = /** @type {HTMLElement} */ ([
      document.querySelector(`#bookmarks-list [data-bookmark-id="${CSS.escape(currentEditing.id)}"] .panel-item-edit`),
      readerContext.bookmarksAllButton
    ].find(Boolean));
    target.focus();
  }

  function bindPanelBookmarkAndLifecycleControls() {
    document.addEventListener("click", readerContext.handleReaderOutsideClick);
    readerContext.trackReaderResource(() => document.removeEventListener("click", readerContext.handleReaderOutsideClick));
    readerContext.trackReaderResource(() => { disposeResource(readerContext.headingLocationCache); readerContext.headingLocationCache = null; });

    // Bookmark dialog owns focus and temporarily makes only its siblings inert.

    readerContext.bookmarkRibbon.addEventListener("click", () => readerContext.openBookmarkPopover(readerContext.bookmarkRibbon));
    /** @type {Element} */ (document.querySelector("#bookmark-cancel")).addEventListener("click", readerContext.closeBookmarkPopover);
    /** @type {Element} */ (document.querySelector("#bookmark-add")).addEventListener("click", async (event) => {
      const button = /** @type {HTMLButtonElement} */ (event.currentTarget),
        editing = readerContext.panelState.editingBookmark;
      const saveGeneration = readerContext.nextReaderGeneration("bookmark-dialog");
      const ownsDialog = () => readerContext.isReaderGenerationCurrent("bookmark-dialog", saveGeneration);
      const snapshot = readerContext.pendingBookmarkSnapshot || editing || readerContext.captureBookmarkSnapshot();
      const label = readerContext.bookmarkLabelInput.value.trim() || snapshot.label,
        excerpt = readerContext.bookmarkExcerptInput.value.trim();
      button.disabled = true;
      try {
        /** @type {Array<() => import('../../../typings/reader-store-strict').BookmarkInput>} */
        const payloadFactories = [
          () => ({
            ...snapshot,
            id: `${readerContext.sourceUrl}\0${snapshot.locator}`,
            url: readerContext.sourceUrl,
            title: readerContext.documentState.title,
            extension: readerContext.extension,
            readerUrl: readerContext.currentReaderUrl().href,
            label,
            excerpt,
            createdAt: Date.now()
          }),
          () => ({ .../** @type {NonNullable<typeof editing>} */ (editing), label, excerpt })
        ];
        const makePayload = /** @type {() => import('../../../typings/reader-store-strict').BookmarkInput} */ (
          payloadFactories[Number(Boolean(editing))]
        );
        await VoiceOfMLReaderStore.putBookmark(makePayload());
        if (!ownsDialog()) return;
        const invoker = readerContext.bookmarkInvoker;
        readerContext.closeBookmarkPopover();
        if (!/** @type {HTMLElement} */ (document.querySelector("#bookmarks-panel")).hidden) {
          await readerContext.renderBookmarks();
          restoreEditedBookmarkFocus(editing, invoker);
        }
      } catch (_) {
        if (ownsDialog())
          /** @type {Element} */ (document.querySelector("#bookmark-prompt")).textContent = "书签保存失败，请重试。";
      } finally {
        if (ownsDialog()) button.disabled = false;
      }
    });
    readerContext.bookmarkPopover.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        readerContext.closeBookmarkPopover();
        return;
      }
      if (event.key !== "Tab") return;
      const controls = [
        ...readerContext.bookmarkPopover.querySelectorAll("input,textarea,select,button,a[href],[tabindex]")
      ].filter((node) => {
        const control = /** @type {HTMLButtonElement} */ (node);
        const textControl = /** @type {HTMLElement} */ (node);
        return [!control.disabled, textControl.tabIndex >= 0, node.getClientRects().length > 0].every(Boolean);
      });
      const first = controls[0],
        last = controls[controls.length - 1];
      if ([event.shiftKey, document.activeElement === first].every(Boolean)) {
        event.preventDefault();
        /** @type {HTMLElement} */ (last).focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        /** @type {HTMLElement} */ (first).focus();
      }
    });
    for (const button of /** @type {NodeListOf<HTMLButtonElement>} */ (document.querySelectorAll(".reader-panel-tabs button")))
      button.addEventListener("click", () => readerContext.selectPanel(button.dataset.panel));
    /** @type {HTMLElement} */ (document.querySelector(".reader-panel-tabs")).addEventListener("keydown", (event) => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      const tabs = [.../** @type {NodeListOf<HTMLButtonElement>} */ (document.querySelectorAll(".reader-panel-tabs button:not([hidden])"))],
        current = tabs.findIndex(tab => tab === document.activeElement);
      if (current < 0) return;
      event.preventDefault();
      const nextByKey = /** @type {Record<string, () => number>} */ ({
        Home: () => 0,
        End: () => tabs.length - 1,
        ArrowLeft: () => (current - 1 + tabs.length) % tabs.length,
        ArrowRight: () => (current + 1) % tabs.length
      });
      const next = /** @type {() => number} */ (nextByKey[event.key]);
      const target = tabs[next()];
      if (!target) return;
      readerContext.selectPanel(target.dataset.panel);
      target.focus();
    });
    readerContext.bookmarksAllButton.addEventListener("click", () => {
      readerContext.updatePanelState({ showingAllBookmarks: !readerContext.panelState.showingAllBookmarks });
      readerContext.bookmarksAllButton.textContent = /** @type {string} */ (
        ["全部书签", "本书书签"][Number(Boolean(readerContext.panelState.showingAllBookmarks))]
      );
      readerContext.bookmarksAllButton.setAttribute("aria-pressed", String(readerContext.panelState.showingAllBookmarks));
      readerContext.renderBookmarks();
    });
    for (const button of /** @type {NodeListOf<HTMLButtonElement>} */ (document.querySelectorAll(".panel-search-toggle")))
      button.addEventListener("click", () =>
        readerContext.setPanelSearchOpen(button, button.getAttribute("aria-expanded") !== "true")
      );
    for (const input of /** @type {NodeListOf<HTMLInputElement>} */ (document.querySelectorAll(".panel-search"))) {
      const view = /** @type {Element} */ (input.closest(".reader-panel-view"));
      input.addEventListener("input", (event) => {
        if (!/** @type {InputEvent} */ (event).isComposing) readerContext.filterPanel(view);
      });
      input.addEventListener("compositionend", () => readerContext.filterPanel(view));
    }
    /** @type {Element} */ (document.querySelector("#history-clear")).addEventListener("click", async () => {
      if (!confirm("清空全部阅读历史？")) return;
      readerContext.historySuppressed = true;
      await readerContext.progressSaveChain;
      await VoiceOfMLReaderStore.clearHistory();
      readerContext.renderHistory();
    });
    // A close snapshot can fail after the iframe has been detached, so report
    // a full history proactively without blocking Reader startup or closing.
    try {
      Promise.resolve(VoiceOfMLReaderStore.isHistoryFull?.()).then((full) => {
        if ([!full, readerContext.readerLifecycle.disposed].some(Boolean)) return;
        return VoiceOfMLReaderStore.get(readerContext.sourceUrl).then((entry) => {
          if ([!entry, !readerContext.readerLifecycle.disposed].every(Boolean))
            readerContext.progressNotSaved({ name: "ReaderHistoryFullError" });
        });
      }).catch(() => {});
    } catch (_) {}
    readerContext.readerThemeToggle.addEventListener("click", () => {
      const theme = /** @type {"light" | "dark"} */ (["dark", "light"][Number(readerContext.readerTheme === "dark")]);
      readerContext.applyReaderTheme(theme);
      if (readerContext.isReaderOverlayFrame())
        window.parent.postMessage({ type: "voice-reader-theme", theme }, location.origin);
    });
    window.addEventListener("storage", (event) => {
      if ([event.key === "theme", event.key === null].some(Boolean)) syncStoredReaderTheme();
    });
    window.addEventListener("voice-reader-capture-progress", event => {
      if (!readerContext.isReaderOverlayFrame()) return;
      const write = (/** @type {CustomEvent} */ (event)).detail;
      if (typeof write !== "function") return;
      const progress = readerContext.captureProgressEntry();
      if (progress) {
        readerContext.lastSavedProgress = JSON.stringify(progress);
        write({ ...progress, closeTime: Date.now() });
      }
    });
    const saveAndDispose = () => {
      readerContext.saveProgress();
      readerContext.disposeReader();
    };
    window.addEventListener("voice-reader-dispose", saveAndDispose);
    window.addEventListener("message", (event) => {
      const fromParent = [event.origin === location.origin, event.source === window.parent].every(Boolean);
      if (!fromParent) return;
      const type = event.data?.type;
      if (type === "voice-reader-abort") {
        saveAndDispose();
        return;
      }
      if (type === "voice-reader-theme-state" && ["light", "dark"].includes(event.data.theme))
        syncReaderTheme(event.data.theme);
    });
    /** @type {HTMLButtonElement} */ (document.querySelector("#history"))
      .addEventListener("click", (event) =>
        readerContext.setReaderPanelOpen(/** @type {Element} */ (document.querySelector("#history")).getAttribute("aria-expanded") !== "true", false, event.detail === 0)
      );
    /** @type {Element} */ (document.querySelector("#history-close"))
      .addEventListener("click", () => readerContext.setReaderPanelOpen(false, true));
    readerContext.viewport.addEventListener("scroll", readerContext.handleReaderPositionChange, { passive: true });

    bindReaderScrollIntent(readerContext.viewport, () => readerContext.notePdfScrollIntent());
  }

  /** @param {Selection | null} selection @param {Element | null} target */
  function selectedPdfRun(selection, target) {
    const valid = [
      Boolean(selection),
      selection && !selection.isCollapsed,
      Boolean(target?.closest(".reader-page"))
    ];
    if (!valid.every(Boolean)) return null;
    return /** @type {Selection} */ (selection).anchorNode?.parentElement?.closest(".reader-pdf-text-run");
  }

  /** @param {Element | null | undefined} run @param {Selection | null} selection
   * @param {import('../../../typings/reader-bindings-strict').SelectionPointer['caret']} caret */
  function pdfPointerAnchor(run, selection, caret) {
    return {
      anchorNode: /** @type {Node | null} */ (
        [caret?.node, run ? null : selection?.anchorNode].find(Boolean) || null
      ),
      anchorOffset: /** @type {number} */ (
        [caret?.offset, run ? 0 : selection?.anchorOffset, 0].find(value => value != null)
      ),
      caret: /** @type {typeof caret} */ ([null, caret][Number(Boolean(run))])
    };
  }

  /** @param {import('../../../typings/reader-bindings-strict').SelectionPointer} start */
  function recoverPdfDragAnchor(start) {
    const selection = document.getSelection();
    const anchor = selection?.anchorNode ?? null;
    const parentRun = anchor ? anchor.parentElement?.closest(".reader-pdf-text-run") : null;
    const valid = [
      !start.anchorNode,
      Boolean(selection?.rangeCount),
      Boolean(anchor),
      Boolean(start.page?.contains(anchor)),
      Boolean(parentRun)
    ];
    if (!valid.every(Boolean)) return;
    const activeSelection = /** @type {Selection} */ (selection);
    start.anchorNode = /** @type {Node} */ (anchor);
    start.anchorOffset = activeSelection.anchorOffset;
  }

  function bindPdfPointerSelection() {
    readerContext.installReaderTapSelectionClear(readerContext.viewport);
    readerContext.viewport.addEventListener("pointerdown", (event) => {
      if (event.pointerType !== "mouse") {
        readerContext.pdfSelectionPointer = null;
        return;
      }
      const target = /** @type {Element | null} */ ([null, event.target][Number(event.target instanceof Element)]);
      const run = target?.closest(".reader-pdf-text-run");
      const selection = document.getSelection();
      const selectedRun = selectedPdfRun(selection, target);
      const origin = [run, selectedRun].find(Boolean);
      const leftClick = [!event.shiftKey, event.button === 0].every(Boolean);
      const caretFactories = /** @type {Array<() => import('../../../typings/reader-bindings-strict').SelectionPointer['caret']>} */ ([
        () => null,
        () => readerContext.independentTextCaret(document, event.clientX, event.clientY)
      ]);
      const caretFactory = /** @type {() => import('../../../typings/reader-bindings-strict').SelectionPointer['caret']} */ (
        caretFactories[Number(leftClick)]
      );
      const caret = caretFactory();
      const pointerFactories = /** @type {Array<() => import('../../../typings/reader-bindings-strict').SelectionPointer | null>} */ ([
        () => null,
        () => ({
          id: event.pointerId, x: event.clientX, y: event.clientY, frame: 0,
          page: /** @type {Element} */ (origin).closest(".reader-page"),
          ...pdfPointerAnchor(run, selection, caret)
        })
      ]);
      const pointerFactory = /** @type {() => import('../../../typings/reader-bindings-strict').SelectionPointer | null} */ (
        pointerFactories[Number(Boolean(origin))]
      );
      readerContext.pdfSelectionPointer = pointerFactory();
    }, { passive: false });
    readerContext.viewport.addEventListener("mousedown", (event) => {
      const caret = readerContext.pdfSelectionPointer?.caret;
      if ([!caret, event.button !== 0, event.shiftKey, event.detail > 1].some(Boolean)) return;
      // Start independent-text drags at the mapped caret, without native
      // edge auto-scroll. PointerEvent.detail is always zero in Chromium;
      // use MouseEvent.detail so double/triple clicks retain native selection.
      event.preventDefault();
      const activeCaret = /** @type {NonNullable<typeof caret>} */ (caret);
      document.getSelection()?.setBaseAndExtent(activeCaret.node, activeCaret.offset, activeCaret.node, activeCaret.offset);
    }, { passive: false });
    document.addEventListener("pointermove", (event) => {
      const start = readerContext.pdfSelectionPointer;
      const pointer = start || { id: -1, x: 0, y: 0 };
      const valid = [
        event.pointerType === "mouse",
        Boolean(start),
        pointer.id === event.pointerId,
        Math.hypot(event.clientX - pointer.x, event.clientY - pointer.y) >= 6
      ];
      if (!valid.every(Boolean)) return;
      const activeStart = /** @type {NonNullable<typeof start>} */ (start);
      recoverPdfDragAnchor(activeStart);
      if (activeStart.anchorNode) {
        activeStart.endX = event.clientX;
        activeStart.endY = event.clientY;
        if (!activeStart.frame) activeStart.frame = requestAnimationFrame(() => {
          activeStart.frame = 0;
          if (readerContext.pdfSelectionPointer === activeStart)
            readerContext.correctPdfCrossPageSelection(
              /** @type {number} */ ([activeStart.endX, activeStart.x].find(value => value != null)),
              /** @type {number} */ ([activeStart.endY, activeStart.y].find(value => value != null)),
              activeStart
            );
        });
      }
    }, { passive: true });
    document.addEventListener("pointerup", (event) => {
      const start = readerContext.pdfSelectionPointer;
      readerContext.pdfSelectionPointer = null;
      const pointer = start || { id: -1, x: 0, y: 0 };
      const valid = [
        event.pointerType === "mouse",
        ["pdf", "pdf-pages"].includes(/** @type {string} */ (readerContext.capability.mode)),
        Boolean(start),
        pointer.id === event.pointerId,
        Math.hypot(event.clientX - pointer.x, event.clientY - pointer.y) >= 6
      ];
      if (!valid.every(Boolean)) return;
      const activeStart = /** @type {NonNullable<typeof start>} */ (start);
      const x = event.clientX, y = event.clientY;
      requestAnimationFrame(() => readerContext.correctPdfCrossPageSelection(x, y, activeStart));
    }, { passive: true });
    document.addEventListener("pointercancel", () => { readerContext.pdfSelectionPointer = null; }, { passive: true });
  }

  /** @param {Element[]} runs @param {Range} focus @param {boolean} beforeAnchor */
  function nearestPdfSelectionText(runs, focus, beforeAnchor) {
    let low = 0, high = runs.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      const node = runs[middle]?.firstChild;
      if (!node) return;
      if (focus.comparePoint(node, 0) < 0) low = middle + 1;
      else high = middle;
    }
    const targetIndex = /** @type {number} */ (
      [Math.max(low - 1, 0), Math.min(low, runs.length - 1)][Number(Boolean(beforeAnchor))]
    );
    const target = runs[targetIndex];
    return target?.firstChild;
  }

  /** @param {Selection} selection @param {Element[]} runs @param {Node} anchorNode @param {Node} focusNode */
  function clampPdfSelection(selection, runs, anchorNode, focusNode) {
    const anchorRun = anchorNode.parentElement?.closest(".reader-pdf-text-run");
    const focusRun = focusNode.parentElement?.closest(".reader-pdf-text-run");
    if ([!anchorRun, Boolean(focusRun)].some(Boolean)) return;
    // Separators (line ends, inter-block gaps) are selectable text nodes
    // directly inside the layer; a focus there is already valid text.
    const focusElement = /** @type {Element | null} */ ([
      focusNode.parentElement,
      /** @type {Element} */ (focusNode)
    ][Number(focusNode.nodeType === Node.ELEMENT_NODE)]);
    if (focusElement?.closest(".reader-pdf-text")) return;
    const comparisons = [
      selection.focusOffset < selection.anchorOffset,
      Boolean(focusNode.compareDocumentPosition(anchorNode) & Node.DOCUMENT_POSITION_FOLLOWING)
    ];
    const beforeAnchor = /** @type {boolean} */ (comparisons[Number(focusNode !== anchorNode)]);
    // Clamp to the run nearest the focus in document order. Choosing the
    // first/last run of the whole book jumps to a distant retained page
    // when the focus lands on a page whose text layer is not loaded yet.
    const focus = document.createRange();
    focus.setStart(focusNode, selection.focusOffset);
    const node = nearestPdfSelectionText(runs, focus, beforeAnchor);
    if (!(node instanceof Text)) return;
    readerContext.pdfSelectionBoundaryUpdate = true;
    try {
      selection.setBaseAndExtent(/** @type {Node} */ (selection.anchorNode), selection.anchorOffset, node,
        /** @type {number} */ ([node.length, 0][Number(beforeAnchor)]));
    } finally {
      readerContext.pdfSelectionBoundaryUpdate = false;
    }
  }

  function bindSelectionAndPageLifecycle() {
    document.addEventListener("selectionchange", () => {
      if ([readerContext.pdfSelectionBoundaryUpdate,
          !["pdf", "pdf-pages"].includes(/** @type {string} */ (readerContext.capability.mode))].some(Boolean)) return;
      const selection = document.getSelection();
      if (!selection) return;
      if ([selection.isCollapsed, !selection.rangeCount, !selection.anchorNode, !selection.focusNode].some(Boolean)) return;
      const runs = [...readerContext.content.querySelectorAll(".reader-pdf-text-run")]
        .filter((run) => run.firstChild?.nodeType === Node.TEXT_NODE);
      if (!runs.length) return;
      clampPdfSelection(
        selection,
        runs,
        /** @type {Node} */ (selection.anchorNode),
        /** @type {Node} */ (selection.focusNode)
      );
    }, { passive: true });
    window.addEventListener("pagehide", (event) => {
      readerContext.saveProgress(event);
      if (!event.persisted) readerContext.disposeReader();
    });
    window.addEventListener("pageshow", (event) => {
      if ([event.persisted, !readerContext.readerLifecycle.disposed].every(Boolean)) {
        readerContext.updateProgressTools();
      }
    });
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") readerContext.saveProgress();
      if (document.hidden) readerContext.stopPdfManifestPrefetch();
      else readerContext.queuePdfManifestPrefetch();
    });
    window.addEventListener("offline", readerContext.stopPdfManifestPrefetch);
    window.addEventListener("online", () => readerContext.queuePdfManifestPrefetch());
  }

  function mountProgressControls() {
    readerContext.progressTools.className = "reader-progress-tools";
    readerContext.progressTools.innerHTML =
      '<div class="reader-progress-row"><button class="reader-chapter-prev" type="button" aria-label="上一章" title="上一章"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m14 5-7 7 7 7"/></svg></button><input class="reader-progress-range" type="range" min="0" max="100" step="0.1" value="0" aria-label="阅读进度"><span class="reader-progress-percent">0.0%</span><button class="reader-progress-undo" type="button" aria-label="撤销进度调整" title="撤销进度调整"><svg viewBox="0 0 100 100" aria-hidden="true" focusable="false"><path fill="currentColor" stroke="none" d="M22 50.5a28.5 28.5 0 1 1 11.4 22.8l-5.3 5.3A36 36 0 1 0 14.5 50.5H3l16 16 16-16z"/><circle cx="50.5" cy="50.5" r="8" fill="currentColor" stroke="none"/></svg></button><button class="reader-chapter-next" type="button" aria-label="下一章" title="下一章"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m10 5 7 7-7 7"/></svg></button></div>';
    /** @type {Element} */ (document.querySelector("#history-panel")).appendChild(readerContext.progressTools);
  }

  function mountProgressSummary() {
    readerContext.readingProgressSummary.className = "reader-progress-summary";
    readerContext.readingProgressSummary.innerHTML =
      '<strong>阅读状态</strong><span class="reader-progress-summary-value">0.0%</span><button class="reader-progress-bookmark text-action" type="button">在当前位置添加书签</button>';
    readerContext.progressTools.prepend(readerContext.readingProgressSummary);
    /** @type {Element} */ (readerContext.readingProgressSummary.querySelector(".reader-progress-bookmark"))
      .addEventListener("click", (event) => readerContext.openBookmarkPopover(event.currentTarget instanceof HTMLElement ? event.currentTarget : undefined));

    readerContext.updateReadingProgressSummary();

    readerContext.syncTocTab();
  }

  function bindProgressActions() {
    let seekChanged = false;
    const startSeeking = () => {
      if ([readerContext.progressSeeking, readerContext.progressRange.disabled].some(Boolean)) return;
      readerContext.progressSeeking = true;
      seekChanged = false;
    };
    const finishSeeking = () => {
      if (!readerContext.progressSeeking) return;
      readerContext.progressSeeking = false;
      const generation = readerContext.readerRuntime.currentGeneration("navigation");
      readerContext.flushEpubSeek().then(() => {
        if (readerContext.isReaderGenerationCurrent("navigation", generation)) readerContext.updateProgressTools();
      });
    };
    readerContext.progressRange.addEventListener("pointerdown", startSeeking);
    const seekKeys = ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End"];
    readerContext.progressRange.addEventListener("keydown", (event) => {
      if ([seekKeys.includes(event.key), !event.defaultPrevented, !event.altKey, !event.ctrlKey, !event.metaKey].every(Boolean))
        startSeeking();
    });
    readerContext.progressRange.addEventListener("keyup", (event) => {
      if (seekKeys.includes(event.key)) finishSeeking();
    });
    readerContext.progressRange.addEventListener("blur", finishSeeking);
    readerContext.progressRange.addEventListener("input", () => {
      // A key or pointer press may leave the value unchanged. Snapshot only on a valid input.
      if (!readerContext.seekProgress(
        readerContext.progressRange.value,
        [readerContext.progressSeeking, seekChanged].every(Boolean)
      )) {
        readerContext.progressSeeking = false;
        readerContext.updateProgressTools();
        return;
      }
      readerContext.progressPercent.textContent = `${Number(readerContext.progressRange.value).toFixed(1)}%`;
      readerContext.progressRange.setAttribute("aria-valuetext", readerContext.progressPercent.textContent);
      seekChanged = true;
    });
    for (const type of ["pointerup", "pointercancel"])
      readerContext.progressRange.addEventListener(type, finishSeeking);
    readerContext.progressUndo.addEventListener("click", () => {
      const restoreFocus = document.activeElement === readerContext.progressUndo;
      const state = readerContext.previousProgressState;
      readerContext.previousProgressState = null;
      readerContext.progressSeeking = false;
      readerContext.restoreProgressState(state);
      readerContext.updateProgressTools();
      if (restoreFocus) readerContext.progressRange.focus({ preventScroll: true });
    });
    readerContext.chapterPrev.addEventListener("click", () =>
      readerContext.activateChapter(readerContext.adjacentTocIndex(-1))
    );
    readerContext.chapterNext.addEventListener("click", () =>
      readerContext.activateChapter(readerContext.adjacentTocIndex(1))
    );
  }

  function ownPdfSearchStorageAndStart() {
    readerContext.trackReaderResource(() => {
      disposeResource(readerContext.pdfPersistentTextStore);
      readerContext.pdfPersistentTextStore = readerContext.pdfPersistentTextOpening = readerContext.pdfPersistentTextVersion = null;
      readerContext.pdfSearchTextCache.clear();
      readerContext.pdfSearchTextCacheBytes = 0;
    });

    readerContext.registerReaderFormatAdapters();
    readerContext.syncCapabilityControls();
    readerContext.updateProgressTools();
    readerContext.start().catch((error) => {
      if ([readerContext.readerAbortController.signal.aborted, error?.name === "AbortError"].some(Boolean)) return;
      console.error(error);
      const code = readerContext.classifyReaderError(error);
      const failureCode = /** @type {string} */ (
        ["READER_PARSE", code][Number(typeof code === "string")]
      );
      readerContext.fail("阅读文件解析失败，请刷新后重试，或下载原文件。", failureCode);
    });
  }

  return {
    trackStartupOwners,
    publishDiagnosticsAndInstallCompatibility,
    readSelectedSourceSession,
    applySourceSessionAndCachedMetadata,
    publishSourceAndSubscribeToStore,
    initializePanelAccessibility,
    mountInitialLoadingFeedback,
    initializeDocumentTitle,
    restoreReturnNavigation,
    validateReturnHistory,
    ownChapterSearchClient,
    ownIndependentPdfResources,
    ownPdfBookSearchClient,
    ownPdfPrefetchAndQueues,
    initializeGenerations,
    mountMediaPanel,
    restoreAndBindPageInversion,
    restoreReaderThemeAndBindReturn,
    bindZoomAndPageControls,
    bindReaderUiHistory,
    bindPanelBookmarkAndLifecycleControls,
    bindPdfPointerSelection,
    bindSelectionAndPageLifecycle,
    mountProgressControls,
    mountProgressSummary,
    bindProgressActions,
    ownPdfSearchStorageAndStart
  };
}
