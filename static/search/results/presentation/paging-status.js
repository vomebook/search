// The status button has no recovery state; rendering follows the controller projection.
(function () {
  /** @param {VoiceOfMLPagingStatusOptions} options */
  function create(options) {
    /** @param {VoiceOfMLPagingView} view @param {VoiceOfMLPagingRecovery} recovery */
    function render(view, recovery) {
      const host = options.getHost();
      if (!host) return;
      const document = host.ownerDocument;
      let button = /** @type {HTMLButtonElement | null} */ (document.getElementById("paging-status"));
      if (!button) {
        button = document.createElement("button");
        button.id = "paging-status";
        button.type = "button";
        button.className = "text-btn-sm";
        if (!options.revealHost) button.textContent = "加载失败，重试";
        button.setAttribute("aria-live", "polite");
        button.addEventListener("click", options.retry);
        host.appendChild(button);
      }
      const loading = (() => { const v = (view.loading); return /** @type {any} */ ([() => v, () => (view.page > view.loadedPage)][Number(Boolean(v))])(); })();
      button.hidden = (() => { const v = ((() => { const v = (!view.hasMore); return /** @type {any} */ ([() => (loading), () => v][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => (recovery.failures < 2), () => v][Number(Boolean(v))])(); })();
      button.disabled = loading;
      // Space clears hidden text and exposes the footer; Pages retains its creation label.
      if (options.revealHost) button.textContent = (() => { const v = (button.hidden); return /** @type {any} */ ([() => ("加载失败，重试"), () => ("")][Number(Boolean(v))])(); })();
      if ((() => { const v = (options.revealHost); return /** @type {any} */ ([() => v, () => (!button.hidden)][Number(Boolean(v))])(); })()) host.style.display = "";
    }
    return { render };
  }
  globalThis.VoiceOfMLPagingStatus = { create };
})();
