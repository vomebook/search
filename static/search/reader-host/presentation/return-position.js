// Search geometry and focus handoff. The search host supplies only viewport operations.
(function () {
  /** @param {ReaderReturnDependencies} deps */
  function create(deps) {
    /** @type {ReaderReturnPosition | null} */
    let scroll = null;
    let generation = 0, active = false;
    function captureReaderReturnScroll() {
      const view = deps.readView();
      if (!view.hasContainer) return null;
      const top = deps.getTop();
      let index = 0, offset = top;
      if (view.resultCount) {
        deps.ensureHeights();
        index = deps.findIndex(top);
        offset = top - deps.getOffset(index);
      }
      const element = document.activeElement;
      const focus = (() => { const v = ((() => { const v = (element instanceof HTMLElement); return /** @type {any} */ ([() => v, () => (/** @type {any} */ (element).id)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => (null), () => ({ id: /** @type {any} */ (element).id,
        start: (() => { const v = (element instanceof HTMLInputElement); return /** @type {any} */ ([() => (null), () => (/** @type {any} */ (element).selectionStart)][Number(Boolean(v))])(); })(),
        end: (() => { const v = (element instanceof HTMLInputElement); return /** @type {any} */ ([() => (null), () => (/** @type {any} */ (element).selectionEnd)][Number(Boolean(v))])(); })(),
        direction: (() => { const v = (element instanceof HTMLInputElement); return /** @type {any} */ ([() => (null), () => (/** @type {any} */ (element).selectionDirection)][Number(Boolean(v))])(); })() })][Number(Boolean(v))])(); })();
      const row = (() => { const v = (element?.matches('button[data-action="read"]')); return /** @type {any} */ ([() => v, () => (/** @type {any} */ (element).closest('#results-list .result-item[data-reader-return-key]'))][Number(Boolean(v))])(); })();
      const saved = { route: location.href, viewKey: deps.getViewKey(), top, index, offset, focus };
      const key = (() => { const v = (row); return /** @type {any} */ ([() => v, () => (row.dataset.readerReturnKey)][Number(Boolean(v))])(); })();
      return (() => { const v = (key); return /** @type {any} */ ([() => (saved), () => ({ ...saved, resultFocus: { index: Number(row.dataset.index), key } })][Number(Boolean(v))])(); })();
    }
    /** @param {ReaderReturnPosition} saved */
    function readerSearchHandoffReady(saved) {
      const view = deps.readView();
      // A usable preview keeps ownership of its adjacent-page validation.
      if ((() => { const v = ((() => { const v = (view.loading); return /** @type {any} */ ([() => (!view.loadedPage), () => v][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => (!view.resultCount), () => v][Number(Boolean(v))])(); })()) return false;
      if ((() => { const v = (view.positionRestore); return /** @type {any} */ ([() => v, () => ((() => { const v = (!/** @type {any} */ (view.positionRestore).preview); return /** @type {any} */ ([() => (/** @type {any} */ (view.positionRestore).key !== saved.viewKey), () => v][Number(Boolean(v))])(); })())][Number(Boolean(v))])(); })()) return false;
      return deps.hasResult(Math.min(saved.index, Math.max(0, view.total - 1)));
    }
    function restoreReaderReturnScroll(windowRendered = false, restoreTop = false) {
      if (!scroll) return;
      const saved = scroll;
      if ((() => { const v = (saved.route); return /** @type {any} */ ([() => v, () => (saved.route !== location.href)][Number(Boolean(v))])(); })()) { scroll = null; return; }
      if (saved.viewKey && saved.viewKey !== deps.getViewKey()) { scroll = null; return; }
      const owner = ++generation;
      let attempts = 0;
      function restore() {
        if ((() => { const v = ((() => { const v = (owner !== generation); return /** @type {any} */ ([() => (saved.viewKey !== deps.getViewKey()), () => v][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => (saved.route !== location.href), () => v][Number(Boolean(v))])(); })()) return;
        const view = deps.readView();
        if ((() => { const v = (!view.hasContainer); return /** @type {any} */ ([() => (!view.resultCount), () => v][Number(Boolean(v))])(); })()) {
          if (++attempts < 20) requestAnimationFrame(restore);
          return;
        }
        deps.ensureHeights();
        const index = Math.min(saved.index, view.resultCount - 1);
        const target = Math.max(0, (() => { const v = (restoreTop); return /** @type {any} */ ([() => (deps.getOffset(index) + saved.offset), () => (saved.top)][Number(Boolean(v))])(); })());
        const max = Math.max(0, deps.getTotalHeight() - view.containerHeight);
        active = true;
        deps.setTop(Math.min(target, max));
        if (!windowRendered) deps.invalidateWindow();
        deps.renderVisible();
        windowRendered = false;
        deps.updateTrack();
        active = false;
        if ((() => { const v = (++attempts < 4); return /** @type {any} */ ([() => v, () => (Math.abs(deps.getTop() - target) > 1)][Number(Boolean(v))])(); })()) requestAnimationFrame(restore);
        else scroll = null;
      }
      restore();
      if (scroll === saved) requestAnimationFrame(() => requestAnimationFrame(restore));
    }
    /** @param {ReaderReturnPosition['focus']} focus @param {ReaderReturnPosition['resultFocus']} resultFocus */
    function readerReturnFocusElement(focus, resultFocus) {
      let element = (() => { const v = (focus); return /** @type {any} */ ([() => v, () => (document.getElementById(/** @type {any} */ (focus).id))][Number(Boolean(v))])(); })();
      if ((() => { const v = ((() => { const v = ((() => { const v = ((() => { const v = (resultFocus); return /** @type {any} */ ([() => v, () => (typeof /** @type {any} */ (resultFocus).key === "string")][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (/** @type {any} */ (resultFocus).key)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (Number.isInteger(/** @type {any} */ (resultFocus).index))][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (/** @type {any} */ (resultFocus).index >= 0)][Number(Boolean(v))])(); })()) {
        const rows = [.../** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('#results-list .result-item[data-reader-return-key]'))];
        const matches = rows.filter(row => row.dataset.readerReturnKey === /** @type {any} */ (resultFocus).key);
        const row = (() => { const v = (matches.find(row => Number(row.dataset.index) === /** @type {any} */ (resultFocus).index)); return /** @type {any} */ ([() => ((() => { const v = (matches.length === 1); return /** @type {any} */ ([() => (null), () => (matches[0])][Number(Boolean(v))])(); })()), () => v][Number(Boolean(v))])(); })();
        element = (() => { const v = (row?.querySelector('button[data-action="read"]')); return /** @type {any} */ ([() => (null), () => v][Number(Boolean(v))])(); })();
      }
      return element;
    }
    /** @param {HTMLElement} element @param {ReaderReturnPosition['focus']} focus */
    function restoreReturnSelection(element, focus) {
      if ((() => { const v = ((() => { const v = ((() => { const v = ((() => { const v = ((() => { const v = (focus); return /** @type {any} */ ([() => v, () => (element instanceof HTMLInputElement)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (Number.isInteger(/** @type {any} */ (focus).start))][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (Number.isInteger(/** @type {any} */ (focus).end))][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (/** @type {any} */ (focus).direction)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (["forward", "backward", "none"].includes(/** @type {any} */ (focus).direction))][Number(Boolean(v))])(); })()) {
        try { /** @type {any} */ (element).setSelectionRange(/** @type {any} */ (focus).start, /** @type {any} */ (focus).end, /** @type {any} */ (focus).direction); } catch (_) {}
      }
    }

    /** @param {ReaderReturnPosition} saved */
    function restoreReaderReturnFocus(saved) {
      if ((() => { const v = (saved.route !== location.href); return /** @type {any} */ ([() => (saved.viewKey !== deps.getViewKey()), () => v][Number(Boolean(v))])(); })()) return;
      const { focus, resultFocus } = saved;
      const element = readerReturnFocusElement(focus, resultFocus);
      if ((() => { const v = (!element); return /** @type {any} */ ([() => ((() => { const v = (document.activeElement !== document.body); return /** @type {any} */ ([() => v, () => (document.activeElement !== element)][Number(Boolean(v))])(); })()), () => v][Number(Boolean(v))])(); })()) return;
      element.focus({ preventScroll: true });
      if (!resultFocus) restoreReturnSelection(element, focus);
    }

    /** @param {ReaderReturnPosition | undefined} saved @returns {saved is ReaderReturnPosition} */
    function validHandoffPosition(saved) {
      return (() => { const v = ((() => { const v = ((() => { const v = ((() => { const v = ((() => { const v = ((() => { const v = (!!saved); return /** @type {any} */ ([() => v, () => (/** @type {any} */ (saved).route === location.href)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (/** @type {any} */ (saved).viewKey === deps.getViewKey())][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (Number.isInteger(/** @type {any} */ (saved).index))][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (!(/** @type {any} */ (saved).index < 0))][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (Number.isFinite(/** @type {any} */ (saved).offset))][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (Number.isFinite(/** @type {any} */ (saved).top))][Number(Boolean(v))])(); })();
    }

    /** @param {ReturnType<SearchReaderNavigationApi['createNavigation']>} navigation */
    function restoreReaderSearchHandoff(navigation) {
      /** @type {ReaderReturnPosition | null | undefined} */
      let saved;
      try {
        const handoff = JSON.parse((() => { const v = (sessionStorage.getItem("reader-navigation-restore")); return /** @type {any} */ ([() => ("null"), () => v][Number(Boolean(v))])(); })());
        sessionStorage.removeItem("reader-navigation-restore");
        if ((() => { const v = (!handoff); return /** @type {any} */ ([() => (handoff.returnUrl !== location.href), () => v][Number(Boolean(v))])(); })()) return;
        const current = /** @type {{readerUrl?: string; returnScroll?: ReaderReturnPosition} | null} */ (navigation.saved());
        if ((() => { const v = (!current); return /** @type {any} */ ([() => (/** @type {any} */ (current).readerUrl !== handoff.readerUrl), () => v][Number(Boolean(v))])(); })()) return;
        const url = navigation.parse(handoff.readerUrl);
        const token = url.searchParams.get("nav");
        if ((() => { const v = (!token); return /** @type {any} */ ([() => (sessionStorage.getItem("reader-return:" + token) !== location.href), () => v][Number(Boolean(v))])(); })()) return;
        saved = /** @type {any} */ (current).returnScroll;
        if (!validHandoffPosition(/** @type {any} */ (saved))) return;
      } catch (_) { return; }
      const position = /** @type {ReaderReturnPosition} */ (saved);
      const route = location.href;
      let cancelled = false;
      const cancel = () => { cancelled = true; cleanup(); };
      const events = ["pointerdown", "keydown", "focusin", "input", "compositionstart", "wheel", "touchstart"];
      const cleanup = () => { for (const type of events) document.removeEventListener(type, cancel, true); };
      for (const type of events) document.addEventListener(type, cancel, true);
      const revision = deps.readView().routeRevision;
      const deadline = Date.now() + 30000;
      const restore = () => {
        if ((() => { const v = ((() => { const v = ((() => { const v = ((() => { const v = (cancelled); return /** @type {any} */ ([() => (revision !== deps.readView().routeRevision), () => v][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => (location.href !== route), () => v][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => (position.viewKey !== deps.getViewKey()), () => v][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => (Date.now() > deadline), () => v][Number(Boolean(v))])(); })()) {
          cleanup(); return;
        }
        if (!deps.handoffReady(position)) { requestAnimationFrame(restore); return; }
        cleanup();
        scroll = position;
        deps.restoreScroll(false, true);
        restoreReaderReturnFocus(position);
      };
      requestAnimationFrame(restore);
    }
    return Object.freeze({
      capture: captureReaderReturnScroll, ready: readerSearchHandoffReady,
      restore: restoreReaderReturnScroll, restoreHandoff: restoreReaderSearchHandoff, restoreFocus: restoreReaderReturnFocus,
      get scroll() { return scroll; },
      /** @param {ReaderReturnPosition | null} value */
      setScroll(value) { scroll = value; },
      invalidate() { generation++; },
      cancelOnScroll() { if (scroll && !active) { generation++; scroll = null; } }
    });
  }
  globalThis.VoiceOfMLReaderReturn = Object.freeze({ create });
})();
