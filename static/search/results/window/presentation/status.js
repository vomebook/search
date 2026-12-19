// Owns result-window feedback markup. Layout values and retry actions come
// from the host, so this view does not read scroll state or commit results.
(function () {
  /** @param {VoiceOfMLWindowStatusOptions["window"]} window */
  function needsStatus(window) {
    return (() => { const v = (window); return /** @type {any} */ ([() => v, () => ((() => { const v = (/** @type {any} */ (window).invalid); return /** @type {any} */ ([() => (/** @type {any} */ (window).failures.size), () => v][Number(Boolean(v))])(); })())][Number(Boolean(v))])(); })();
  }

  /** @param {VoiceOfMLWindowStatusOptions} options */
  function update(options) {
    const window = options.window;
    let status = document.getElementById("search-window-status");
    if ((() => { const v = (!status); return /** @type {any} */ ([() => v, () => (needsStatus(window))][Number(Boolean(v))])(); })()) {
      status = document.createElement("div");
      status.id = "search-window-status";
      status.setAttribute("role", "status");
      status.innerHTML = '<span></span> <button type="button" class="text-btn-sm"></button>';
      /** @type {HTMLButtonElement} */ (status.querySelector("button")).onclick = options.retry;
      const host = options.getHost();
      if (!host) return;
      host.appendChild(status);
    }
    if (status) {
      status.hidden = (() => { const v = (!window); return /** @type {any} */ ([() => ((() => { const v = (!/** @type {any} */ (window).invalid); return /** @type {any} */ ([() => v, () => (!/** @type {any} */ (window).failures.size)][Number(Boolean(v))])(); })()), () => v][Number(Boolean(v))])(); })();
      /** @type {HTMLSpanElement} */ (status.querySelector("span")).textContent = (() => { const v = (window?.invalid); return /** @type {any} */ ([() => ("部分结果暂时无法加载"), () => ("搜索数据已更新")][Number(Boolean(v))])(); })();
      /** @type {HTMLButtonElement} */ (status.querySelector("button")).textContent = (() => { const v = (window?.invalid); return /** @type {any} */ ([() => ("重试加载"), () => ("重新定位")][Number(Boolean(v))])(); })();
    }
  }

  /** @param {VoiceOfMLWindowPlaceholderOptions} options */
  function createPlaceholder(options) {
    const {index, page, contentVersion, height, invalid, failed} = options;
    const row = document.createElement("div");
    row.className = "result-item result-window-placeholder";
    row.dataset.index = String(index);
    row.dataset.contentVersion = String(contentVersion);
    row.style.height = height + "px";
    if ((() => { const v = (invalid); return /** @type {any} */ ([() => (failed), () => v][Number(Boolean(v))])(); })()) {
      const button = document.createElement("button");
      button.className = "text-btn-sm"; button.dataset.windowPage = String(page);
      button.textContent = (() => { const v = (invalid); return /** @type {any} */ ([() => ("加载失败，点击重试"), () => ("数据已更新，点击重新定位")][Number(Boolean(v))])(); })();
      row.appendChild(button);
    } else {
      row.setAttribute("aria-label", "正在加载结果");
      row.innerHTML = '<div class="window-placeholder-lines" aria-hidden="true"><i></i><i></i></div>';
    }
    return row;
  }
  globalThis.VoiceOfMLResultWindowStatus = { update, createPlaceholder };
})();
