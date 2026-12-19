// Pure rules for bottom recovery and one-scroll-intent lookahead consumption.
(function () {
  /** @param {VoiceOfMLPagingView} view */
  function isAtBottom(view) {
    return (() => { const v = ((() => { const v = (view.resultCount > 0); return /** @type {any} */ ([() => v, () => (view.viewportHeight > 0)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (view.loadedHeight - view.scrollTop - view.viewportHeight <= 4)][Number(Boolean(v))])(); })();
  }
  /** @param {VoiceOfMLPagingView} view @param {number} readyPage */
  function acceptsReadyPage(view, readyPage) {
    return (() => { const v = (!readyPage); return /** @type {any} */ ([() => ((() => { const v = (readyPage === view.loadedPage + 1); return /** @type {any} */ ([() => v, () => ((() => { const v = (view.appendScrollTop !== view.scrollTop); return /** @type {any} */ ([() => (isAtBottom(view)), () => v][Number(Boolean(v))])(); })())][Number(Boolean(v))])(); })()), () => v][Number(Boolean(v))])(); })();
  }
  /** @param {VoiceOfMLPagingView} view @param {VoiceOfMLPagingRecovery} recovery
   * @param {number} now @param {boolean} bottomOnly @param {boolean} retry */
  function shouldLoad(view, recovery, now, bottomOnly, retry) {
    return (() => { const v = ((() => { const v = ((() => { const v = ((() => { const v = ((() => { const v = ((() => { const v = ((() => { const v = (!view.suspended); return /** @type {any} */ ([() => v, () => (!view.inactive)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (!view.dragging)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (!view.loading)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (view.hasMore)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (recovery.failures < 2)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (now >= recovery.retryAt)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => ((() => { const v = ((() => { const v = (retry); return /** @type {any} */ ([() => (isAtBottom(view)), () => v][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => ((() => { const v = (!bottomOnly); return /** @type {any} */ ([() => v, () => (view.scrollTop >= view.loadedHeight * 0.05)][Number(Boolean(v))])(); })()), () => v][Number(Boolean(v))])(); })())][Number(Boolean(v))])(); })();
  }
  /** @param {number} failures @param {boolean} success @param {boolean} terminal @param {number} now
   * @returns {VoiceOfMLPagingRecovery} */
  function afterAttempt(failures, success, terminal, now) {
    return { failures: (() => { const v = (terminal); return /** @type {any} */ ([() => ((() => { const v = (success); return /** @type {any} */ ([() => (failures + 1), () => (0)][Number(Boolean(v))])(); })()), () => (2)][Number(Boolean(v))])(); })(), retryAt: (() => { const v = (success); return /** @type {any} */ ([() => (now + 750), () => (0)][Number(Boolean(v))])(); })() };
  }
  globalThis.VoiceOfMLPagingPolicy = { isAtBottom, acceptsReadyPage, shouldLoad, afterAttempt };
})();
