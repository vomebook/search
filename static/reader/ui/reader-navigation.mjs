/** @param {import('../../../typings/reader-ui-strict').NavigationContext} readerContext */
export function createReaderNavigation(readerContext) {
  function beginReaderNavigation() {
    readerContext.cancelReaderDestinationHold?.();
    readerContext.chapterScrollAnchors.invalidate();
    const generation = readerContext.nextReaderGeneration("navigation");
    if ([readerContext.pdfShellLayoutReady, !readerContext.documentState.restorationReady].some(Boolean))
      window.dispatchEvent(new Event("voice-reader-navigation-changed"));
    return generation;
  }

  function clearReturnNavigation() {
    try {
      if (readerContext.returnHistoryKey) sessionStorage.removeItem(readerContext.returnHistoryKey);
      const saved = JSON.parse(sessionStorage.getItem("reader-navigation-current") || "null") || {};
      if ([saved.readerUrl === location.href, saved.shareUrl === location.href].some(Boolean))
        sessionStorage.removeItem("reader-navigation-current");
    } catch (_) {}
  }

  // Only the search page's own Reader overlay handles these messages. Any other
  // frame host (or a cross-origin one) would drop them, so navigate in place.
  function isReaderOverlayFrame() {
    try {
      const frame = window.frameElement;
      return [
        window.parent !== window, window.parent.location.origin === location.origin,
        Boolean(frame?.matches("iframe.reader-overlay"))
      ].every(Boolean);
    } catch (_) {
      return false;
    }
  }

  function navigateReaderFolder() {
    if (!readerContext.folderNavigationTarget) return;
    if (isReaderOverlayFrame())
      window.parent.postMessage(
        { type: "voice-reader-navigate", url: readerContext.folderNavigationTarget.href },
        location.origin
      );
    else {
      readerContext.clearReturnNavigation();
      location.assign(readerContext.folderNavigationTarget.href);
    }
  }

  /** @param {number} direction */
  function turnViewport(direction) {
    if (readerContext.pdfShellWindow?.opening) readerContext.pdfUserHasScrolled = true;
    readerContext.pageNavigationLockUntil = 0;
    readerContext.beginReaderNavigation();
    const frameWindow = readerContext.htmlFrame?.contentWindow;
    const target = frameWindow || readerContext.viewport;
    const height = [frameWindow?.innerHeight, readerContext.viewport.clientHeight].find(Boolean);
    target.scrollBy({
      top: Math.max(160, /** @type {number} */ (height) * 0.86) * direction,
      behavior: /** @type {ScrollBehavior} */ (
        ["smooth", "instant"][Number(matchMedia("(prefers-reduced-motion: reduce)").matches)])
    });
  }

  /** @param {KeyboardEvent} event */
  function hasInteractiveReaderTarget(event) {
    // Panel lists scroll independently. Inspect the composed path so a control
    // inside a chapter Shadow DOM is not mistaken for the reading surface.
    const path = event.composedPath ? event.composedPath() : [event.target];
    return path.some(node => /** @type {Element} */ (node).closest?.(
      '#history-panel,input,textarea,select,button,summary,a,audio,video,[role="button"],[role="link"],[contenteditable]:not([contenteditable=false])'
    ));
  }

  /** @param {KeyboardEvent} event */
  function handleReaderScrollKey(event) {
    const opening = readerContext.pdfShellWindow?.opening;
    if ([["Home", "End"].includes(event.key), Boolean(opening)].every(Boolean))
      notePdfScrollIntent(); // Keep the browser's native scrolling.
    if (["PageDown", " ", "ArrowDown", "PageUp", "ArrowUp"].includes(event.key)) {
      event.preventDefault();
      const backward = [
        ["PageUp", "ArrowUp"].includes(event.key), [event.key === " ", event.shiftKey].every(Boolean)
      ].some(Boolean);
      readerContext.turnViewport(backward ? -1 : 1);
    }
  }

  /** @param {KeyboardEvent} event */
  function handleReaderKeydown(event) {
    if ([event.defaultPrevented, event.isComposing, event.altKey, event.ctrlKey, event.metaKey].some(Boolean))
      return;
    if ([event.key === "Escape", readerContext.panelState.open, readerContext.bookmarkPopover.hidden].every(Boolean)) {
      event.preventDefault();
      if (readerContext.readerUiHistoryState === "full-search") readerContext.closeFullSearchView();
      else readerContext.setReaderPanelOpen(false, true);
      return;
    }
    if (hasInteractiveReaderTarget(event)) return;
    handleReaderScrollKey(event);
  }

  /** @param {MouseEvent} event */
  function handleReaderOutsideClick(event) {
    if ([readerContext.readerLifecycle.disposed, readerContext.readerAbortController.signal.aborted,
      !readerContext.panelState.open, !readerContext.bookmarkPopover.hidden].some(Boolean)) return;
    const path = event.composedPath();
    const outsideTargets = [
      document.querySelector("#history-panel"), document.querySelector("#history"),
      readerContext.bookmarkPopover, readerContext.bookmarkRibbon
    ];
    if (outsideTargets.some(node => node ? path.includes(/** @type {Element} */ (node)) : false)) return;
    // Do not consume the content click or move focus: text selection and book
    // links keep their ordinary behavior, including inside the HTML iframe.
    readerContext.setReaderPanelOpen(false);
  }

  /** @param {Element} shell */
  function readerPageScrollTop(shell) {
    return readerContext.viewport.scrollTop + shell.getBoundingClientRect().top -
      readerContext.viewport.getBoundingClientRect().top - readerContext.viewport.clientTop;
  }

  /** @param {number} page @returns {Promise<HTMLElement | null>} */
  async function findPageShell(page) {
    readerContext.pdfShellWindow?.ensure(page);
    const findShell = () => /** @type {HTMLElement | null} */ (readerContext.content.querySelector(
      `.reader-page[data-page="${page}"]`
    ));
    let shell = findShell();
    const mode = readerContext.capability.mode;
    // A mounted paged document can still be too near the temporary end to
    // align. Wait for the remaining shells when they own that geometry.
    const batching = [
      !readerContext.pdfShellWindow, !readerContext.documentState.restorationReady,
      /** @type {(string | null | undefined)[]} */ (["pdf", "pdf-pages", "image-pages"]).includes(mode)
    ].every(Boolean);
    const overflow = shell ? readerContext.readerPageScrollTop(shell) >
      readerContext.viewport.scrollHeight - readerContext.viewport.clientHeight + 1 : false;
    if ([batching, [!shell, overflow].some(Boolean)].every(Boolean)) {
      await readerContext.pdfShellsReady;
      shell = findShell();
    }
    return shell;
  }

  /** @param {HTMLElement} shell @param {number} page @param {boolean} imagePage @returns {Promise<unknown> | null | undefined} */
  function startPageRender(shell, page, imagePage) {
    if (!imagePage) return readerContext.renderPdfInBackground(shell, false, true);
    if (shell.dataset.renderState !== "rendered")
      readerContext.prioritizePdfManifestPrefetch(readerContext.pdfPageManifest?.pageUrl(page));
    return null;
  }

  /** @param {HTMLElement} shell @param {boolean} imagePage @param {Promise<unknown> | null | undefined} pendingRender @returns {Promise<unknown> | null | undefined} */
  function positionAndRenderPage(shell, imagePage, pendingRender) {
    readerContext.viewport.scrollTop = readerContext.readerPageScrollTop(shell);
    if ([imagePage, shell.dataset.renderState === "rendered"].every(Boolean)) readerContext.renderPdfOcrText(shell);
    readerContext.pageNavigationLockUntil = performance.now() + 500;
    if (imagePage) {
      pendingRender = readerContext.renderPdfInBackground(shell, false, true);
      if (shell.dataset.renderState !== "rendered") readerContext.cancelSpeculativePdfRenders(shell);
    } else if (pendingRender) readerContext.cancelSpeculativePdfRenders(shell);
    return pendingRender;
  }

  /** @param {number} page */
  function updatePageNavigationUi(page) {
    readerContext.updateDocumentState({ page });
    readerContext.pageInput.value = String(page);
    readerContext.updateTocCurrentMark();
    readerContext.updateProgressTools();
  }

  /** @param {Promise<unknown> | null | undefined} pendingRender @param {number} generation @returns {boolean} */
  function finishPageNavigation(pendingRender, generation) {
    pendingRender?.catch(() => {});
    if (!readerContext.isReaderGenerationCurrent("navigation", generation)) return false;
    readerContext.scheduleSave();
    return true;
  }

  /** @param {number} value */
  async function goToPage(value, generation = readerContext.beginReaderNavigation()) {
    try {
      if (![Boolean(readerContext.documentState.pageCount),
        readerContext.isReaderGenerationCurrent("navigation", generation)].every(Boolean))
        return false;
      const page = VoiceOfMLReader.clampNumber(value, 1, readerContext.documentState.pageCount, 1);
      if (readerContext.pdfShellLayoutReady) {
        const ready = await readerContext.pdfShellLayoutReady;
        if (![ready, readerContext.isReaderGenerationCurrent("navigation", generation)].every(Boolean)) return false;
      }
      const shell = await findPageShell(page);
      if (![readerContext.isReaderGenerationCurrent("navigation", generation), Boolean(shell)].every(Boolean)) return false;
      const imagePage = readerContext.capability.mode === "image-pages";
      // findShell already restricts the node to .reader-page. PDF starts the
      // render before scrolling; image pages need the new viewport first.
      const pageShell = /** @type {HTMLElement} */ (shell);
      let pendingRender = startPageRender(pageShell, page, imagePage);
      if (!readerContext.isReaderGenerationCurrent("navigation", generation)) return false;
      pendingRender = positionAndRenderPage(pageShell, imagePage, pendingRender);
      updatePageNavigationUi(page);
      return finishPageNavigation(pendingRender, generation);
    } catch (error) {
      readerContext.handlePageNavigationFailure(error, generation);
      return false;
    }
  }

  function handleReaderPositionChange() {
    if (readerContext.readerAbortController.signal.aborted) return;
    const top = readerContext.viewport.scrollTop;
    if (top !== readerContext.pdfLastScrollTop) readerContext.pdfScrollDirection = Math.sign(top - readerContext.pdfLastScrollTop);
    readerContext.pdfLastScrollTop = top;
    readerContext.pdfShellWindow?.schedule();
    readerContext.scheduleVisiblePdfRenderReconciliation?.(true);
    readerContext.scheduleMarkerSync();
    if (!readerContext.chapterScrollAnchors.scrolling) readerContext.chapterScrollAnchors.remember();
  }

  /** @param {URL} target @returns {boolean} */
  function isAllowedReaderTarget(target) {
    return ![target.origin !== location.origin, target.pathname !== "/search/static/reader.html",
      Boolean(target.username), Boolean(target.password)].some(Boolean);
  }

  /** @param {{ id: string, url: string }} bookmark @returns {boolean} */
  function isValidBookmark(bookmark) {
    return [typeof bookmark.id === "string", Boolean(bookmark.id),
      typeof bookmark.url === "string", Boolean(bookmark.url)].every(Boolean);
  }

  /** @param {string} rawUrl @param {{id: string, url: string} | null} [bookmark] @param {boolean} [resumeHistory] */
  async function navigateReader(rawUrl, bookmark = null, resumeHistory = false) {
    let target;
    try {
      target = new URL(rawUrl, location.origin);
      if (!isAllowedReaderTarget(target)) return;
      target.searchParams.delete("bookmark");
      target.searchParams.delete("bookmark_source");
      // Older saved URLs can still contain the anchor from the original link.
      if ([Boolean(bookmark), resumeHistory].some(Boolean)) target.hash = "";
      if (bookmark) {
        if (!isValidBookmark(bookmark)) return;
        target.searchParams.set("bookmark", bookmark.id);
        target.searchParams.set("bookmark_source", bookmark.url);
      }
    } catch (_) {
      return;
    }
    const generation = readerContext.beginReaderNavigation();
    await readerContext.saveProgress();
    if (!readerContext.isReaderGenerationCurrent("navigation", generation)) return;
    if (isReaderOverlayFrame())
      window.parent.postMessage({ type: "voice-reader-open", url: target.href }, location.origin);
    else location.assign(target.href);
  }

  function notePdfScrollIntent() {
    // Real scroll input supersedes the explicit page jump, not its scroll event.
    readerContext.pageNavigationLockUntil = 0;
    readerContext.pdfUserHasScrolled = true;
    readerContext.beginReaderNavigation();
  }

  /** @param {HTMLElement} region @param {Document} [eventRoot] */
  function installReaderTapSelectionClear(region, eventRoot = region.ownerDocument) {
    /** @type {{id: number, x: number, y: number, time: number, selection: Selection, anchor: Node | null, anchorOffset: number, focus: Node | null, focusOffset: number} | null} */
    let tap = null;
    /** @param {PointerEvent} event */
    const down = (event) => {
      tap = null;
      if ([event.pointerType !== "touch", !event.isPrimary].some(Boolean)) return;
      const target = /** @type {Element} */ (event.composedPath()[0]);
      if (target.closest?.("a,button,input,textarea,select,[contenteditable]")) return;
      const root = /** @type {Document & {getSelection?: () => Selection | null}} */ (target.getRootNode());
      const selection = root.getSelection?.() || eventRoot.getSelection();
      if (!selection) return;
      if (![!selection.isCollapsed, selection.rangeCount > 0].every(Boolean)) return;
      tap = { id: event.pointerId, x: event.clientX, y: event.clientY, time: performance.now(),
        selection, anchor: selection.anchorNode, anchorOffset: selection.anchorOffset,
        focus: selection.focusNode, focusOffset: selection.focusOffset };
    };
    /** @param {PointerEvent} event */
    const move = (event) => {
      const start = tap;
      if (start && event.pointerId === start.id && Math.hypot(event.clientX - start.x, event.clientY - start.y) > 8)
        tap = null;
    };
    /** @param {PointerEvent} event */
    const up = (event) => {
      const start = tap;
      tap = null;
      if (!start) return;
      if ([event.pointerId !== start.id, performance.now() - start.time > 300,
        Math.hypot(event.clientX - start.x, event.clientY - start.y) > 8].some(Boolean)) return;
      const selection = start.selection;
      if ([selection.anchorNode === start.anchor, selection.anchorOffset === start.anchorOffset,
        selection.focusNode === start.focus, selection.focusOffset === start.focusOffset].every(Boolean))
        selection.removeAllRanges();
    };
    const cancel = () => { tap = null; };
    region.addEventListener("pointerdown", down, { passive: true });
    eventRoot.addEventListener("pointermove", move, { passive: true });
    eventRoot.addEventListener("pointerup", up, { passive: true });
    eventRoot.addEventListener("pointercancel", cancel, { passive: true });
    readerContext.trackReaderResource(() => {
      region.removeEventListener("pointerdown", down);
      eventRoot.removeEventListener("pointermove", move);
      eventRoot.removeEventListener("pointerup", up);
      eventRoot.removeEventListener("pointercancel", cancel);
      tap = null;
    });
  }

  return {
    beginReaderNavigation,
    clearReturnNavigation,
    isReaderOverlayFrame,
    navigateReaderFolder,
    turnViewport,
    handleReaderKeydown,
    handleReaderOutsideClick,
    readerPageScrollTop,
    goToPage,
    handleReaderPositionChange,
    navigateReader,
    notePdfScrollIntent,
    installReaderTapSelectionClear
  };
}
