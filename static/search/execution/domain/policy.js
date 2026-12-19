// Appends retain the backend that produced their first page, even when the
// user's mode preference or API availability has changed in the meantime.
(function () {
  /** @param {SearchExecutionView} view @param {boolean | undefined} append */
  function backend(view, append) {
    if ((() => { const v = (append); return /** @type {any} */ ([() => v, () => (view._resultBackend === "local")][Number(Boolean(v))])(); })()) return "local";
    if ((() => { const v = (append); return /** @type {any} */ ([() => v, () => (view._resultBackend === "api")][Number(Boolean(v))])(); })()) return (() => { const v = (view.apiAvailable); return /** @type {any} */ ([() => ("unavailable"), () => ("api")][Number(Boolean(v))])(); })();
    // Static initial pages can continue on the API while the local corpus warms up.
    if ((() => { const v = ((() => { const v = ((() => { const v = (append); return /** @type {any} */ ([() => v, () => (view._initialActive)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (!view.dataLoaded)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (view.apiAvailable)][Number(Boolean(v))])(); })()) return "api";
    if (view.useLocalMode) return "local";
    return (() => { const v = (view.apiAvailable); return /** @type {any} */ ([() => ("local-fallback"), () => ("api")][Number(Boolean(v))])(); })();
  }
  globalThis.VoiceOfMLSearchExecutionPolicy = { backend };
})();
