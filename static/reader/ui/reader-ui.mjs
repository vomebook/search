/** @param {import('../../../typings/reader-ui-component-strict').ReaderUiContext} readerContext */
export function createReaderUi(readerContext) {
  const themeViews = {
    light: { meta: "#f4f5f6", label: "切换到夜间模式", pressed: "false", icon: "THEME_SUN_ICON" },
    dark: { meta: "#111315", label: "切换到白天模式", pressed: "true", icon: "THEME_MOON_ICON" }
  };
  /** @param {string} message @param {number} [duration] */
  function showDownloadFeedback(message, duration = 4000) {
    clearTimeout(readerContext.downloadFeedbackTimer);
    readerContext.downloadFeedback.textContent = message;
    readerContext.downloadFeedback.hidden = !message;
    if (message && duration) readerContext.downloadFeedbackTimer = setTimeout(() => readerContext.showDownloadFeedback(""), duration);
  }

  /** @param {import('../../../typings/reader-ui-component-strict').ReaderUiDocumentPatch} patch */
  function updateDocumentState(patch) {
    return readerContext.readerRuntime.update("document", patch);
  }

  /** @param {import('../../../typings/reader-ui-component-strict').ReaderUiPanelPatch} patch */
  function updatePanelState(patch) {
    return readerContext.readerRuntime.update("panel", patch);
  }

  function applyPageInversion(persist = false) {
    document.documentElement.dataset.pageInverted = String(readerContext.pageInverted);
    readerContext.pageInvertToggle.textContent = readerContext.pageInverted ? "关闭页面反色" : "页面反色";
    readerContext.pageInvertToggle.title = readerContext.pageInvertToggle.textContent;
    readerContext.pageInvertToggle.setAttribute("aria-label", readerContext.pageInvertToggle.textContent);
    readerContext.pageInvertToggle.setAttribute("aria-pressed", String(readerContext.pageInverted));
    if (persist) {
      try { localStorage.setItem("reader-page-inversion", String(readerContext.pageInverted)); } catch (_) {}
    }
  }

  /** @param {boolean} animate */
  function prepareThemeTransition(animate) {
    clearTimeout(readerContext.themeAnimationTimer);
    if (animate) {
      document.documentElement.classList.add("theme-transition");
      void document.documentElement.offsetWidth;
      return;
    }
    document.documentElement.classList.remove("theme-transition");
    readerContext.readerThemeToggle.classList.remove("is-changing");
  }

  function applyThemeToHtmlFrame() {
    const frame = readerContext.htmlFrame;
    const frameRoot = frame?.contentDocument?.documentElement;
    if (frameRoot?.hasAttribute("data-reader-theme")) {
      frameRoot.dataset.readerTheme = readerContext.readerTheme;
      if (frame) readerContext.repairHtmlContrast(frame);
    }
  }

  function finishThemeTransition() {
    document.documentElement.classList.remove("theme-transition");
    readerContext.readerThemeToggle.classList.remove("is-changing");
  }

  function startThemeToggleAnimation() {
    readerContext.readerThemeToggle.classList.remove("is-changing");
    void readerContext.readerThemeToggle.offsetWidth;
    readerContext.readerThemeToggle.classList.add("is-changing");
    readerContext.themeAnimationTimer = setTimeout(finishThemeTransition, 280);
  }

  function syncThemeControls() {
    const view = themeViews[readerContext.readerTheme === "light" ? "light" : "dark"];
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", view.meta);
    readerContext.readerThemeToggle.innerHTML = readerContext[/** @type {"THEME_MOON_ICON" | "THEME_SUN_ICON"} */ (view.icon)];
    readerContext.readerThemeToggle.title = view.label;
    readerContext.readerThemeToggle.setAttribute("aria-label", view.label);
    readerContext.readerThemeToggle.setAttribute("aria-pressed", view.pressed);
  }

  /** @param {boolean} persist */
  function persistReaderTheme(persist) {
    if (!persist) return;
    try { localStorage.setItem("theme", readerContext.readerTheme); } catch (_) {}
  }

  /** @param {string} theme @param {boolean} [persist] @param {boolean} [animate] */
  function applyReaderTheme(theme, persist = true, animate = true) {
    const anchor = readerContext.chapterScrollAnchors.capture();
    prepareThemeTransition(animate);
    readerContext.readerTheme = theme === "light" ? "light" : "dark";
    document.documentElement.dataset.theme = readerContext.readerTheme;
    applyThemeToHtmlFrame();
    syncThemeControls();
    if (animate) startThemeToggleAnimation();
    persistReaderTheme(persist);
    readerContext.chapterScrollAnchors.restore(anchor);
  }

  function captureZoomPdfAnchor() {
    const pdfMode = ["pdf", "pdf-pages", "image-pages"].includes(
      readerContext.capability.mode || "unsupported"
    );
    const anchor = pdfMode ? readerContext.pageAtMarker() : null;
    const bounds = anchor?.getBoundingClientRect();
    const offset = bounds
      ? (readerContext.viewport.getBoundingClientRect().top - bounds.top) / Math.max(1, bounds.height)
      : 0;
    const viewport = readerContext.viewport;
    const atEnd = [Boolean(bounds), viewport.scrollTop > 0,
      viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop <= 2].every(Boolean);
    return { anchor, offset, atEnd };
  }

  /** @param {HTMLElement | null} anchor @param {number} offset @param {boolean} atEnd */
  function restoreZoomPdfPosition(anchor, offset, atEnd) {
    if (!anchor?.isConnected) return;
    const viewport = readerContext.viewport;
    if (atEnd) {
      viewport.scrollTop = viewport.scrollHeight - viewport.clientHeight;
      return;
    }
    const bounds = anchor.getBoundingClientRect();
    viewport.scrollTop += bounds.top - viewport.getBoundingClientRect().top + offset * bounds.height;
  }

  /** @param {HTMLIFrameElement | null} frame */
  function captureZoomHtmlPosition(frame) {
    try {
      const win = /** @type {Window} */ (/** @type {HTMLIFrameElement} */ (frame).contentWindow);
      return { win, doc: win.document, scrollX: win.scrollX, scrollY: win.scrollY,
        zoom: readerContext.documentState.zoom };
    } catch (_) { return null; }
  }

  /** @param {ReturnType<typeof captureZoomHtmlPosition>} position */
  function restoreZoomHtmlPosition(position) {
    if (!position || position.win.document !== position.doc) return;
    const scale = readerContext.documentState.zoom / position.zoom;
    position.win.scrollTo(position.scrollX * scale, position.scrollY * scale);
  }

  function applyZoomToContent() {
    if (readerContext.htmlFrame && readerContext.htmlFrame.contentDocument)
      readerContext.htmlFrame.contentDocument.documentElement.style.zoom = String(readerContext.documentState.zoom);
    if (readerContext.pdfDocument) readerContext.rerenderVisiblePdfPages();
  }

  /** @param {number} normalized @param {boolean} persist */
  function persistReaderZoom(normalized, persist) {
    if (!persist) return;
    readerContext.zoomChangedByUser = true;
    try { localStorage.setItem("reader-zoom", String(normalized)); } catch (_) {}
  }

  /** @param {number} percent @param {boolean} [persist] */
  function setZoom(percent, persist = true) {
    const anchor = readerContext.chapterScrollAnchors.capture();
    const pdf = captureZoomPdfAnchor();
    const html = captureZoomHtmlPosition(readerContext.htmlFrame);
    const normalized = VoiceOfMLReader.clampNumber(percent, 25, 400, 100);
    const horizontalCenter = readerContext.viewport.scrollWidth
      ? (readerContext.viewport.scrollLeft + readerContext.viewport.clientWidth / 2) / readerContext.viewport.scrollWidth
      : 0;
    readerContext.updateDocumentState({ zoom: normalized / 100 });
    readerContext.content.style.setProperty("--reader-zoom", String(readerContext.documentState.zoom));
    readerContext.zoomInput.value = String(normalized);
    readerContext.pdfShellWindow?.resize();
    restoreZoomPdfPosition(pdf.anchor, pdf.offset, pdf.atEnd);
    applyZoomToContent();
    restoreZoomHtmlPosition(html);
    readerContext.viewport.scrollLeft = horizontalCenter * readerContext.viewport.scrollWidth - readerContext.viewport.clientWidth / 2;
    persistReaderZoom(normalized, persist);
    readerContext.chapterScrollAnchors.restore(anchor);
    if (persist) readerContext.scheduleSave();
  }

  /** @param {Element} list @param {string} message */
  function emptyPanel(list, message) {
    list.innerHTML = `<div class="panel-empty">${message}</div>`;
  }

  /** @param {HTMLElement} item @param {string} query */
  function highlightPanelItem(item, query) {
    /** @type {Text[]} */
    const nodes = [];
    const walker = document.createTreeWalker(item, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = /** @type {Text} */ (walker.currentNode);
      if (!/** @type {HTMLElement} */ (node.parentElement).closest(".panel-item-remove")) nodes.push(node);
    }
    const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
    for (const node of nodes) {
      const text = node.data,
        matches = [...text.matchAll(pattern)];
      if (!matches.length) continue;
      let start = 0;
      const fragment = document.createDocumentFragment();
      for (const match of matches) {
        fragment.append(text.slice(start, match.index));
        const mark = document.createElement("mark");
        mark.className = "search-match";
        mark.textContent = match[0];
        fragment.append(mark);
        start = match.index + match[0].length;
      }
      fragment.append(text.slice(start));
      node.replaceWith(fragment);
    }
  }

  /** @param {HTMLElement} view @returns {string} */
  function panelFilterQuery(view) {
    const input = /** @type {HTMLInputElement} */ (view.querySelector(".panel-search"));
    return input.hidden ? "" : (input.value || "").trim().toLowerCase();
  }

  /** @param {HTMLElement} view @returns {HTMLElement} */
  function ensurePanelFilterStatus(view) {
    let status = /** @type {HTMLElement | null} */ (view.querySelector(".panel-filter-empty"));
    if (!status) {
      status = document.createElement("div");
      status.className = "panel-filter-empty panel-empty";
      status.setAttribute("role", "status");
      status.textContent = "没有匹配的内容";
      status.hidden = true;
      view.appendChild(status);
    }
    return status;
  }

  /** @param {HTMLElement} view @param {string} query @param {HTMLElement} status */
  function filterVisiblePanelItems(view, query, status) {
    readerContext.clearSearchHighlights(view);
    const items = [.../** @type {NodeListOf<HTMLElement>} */ (view.querySelectorAll(".panel-item"))];
    if (!query) {
      items.forEach((item) => { item.hidden = false; });
      status.hidden = true;
      return;
    }
    const visible = items.filter((item) => {
      const searchableText = [...item.children]
        .filter((child) => !child.classList.contains("panel-item-remove"))
        .map((child) => child.textContent)
        .join(" ")
        .toLowerCase();
      item.hidden = !searchableText.includes(query);
      return !item.hidden;
    });
    visible.forEach((item) => readerContext.highlightPanelItem(item, query));
    status.hidden = [visible.length > 0, Boolean(view.querySelector(".panel-list > .panel-empty"))].some(Boolean);
  }

  /** @param {HTMLElement} view @param {{resetScroll?: boolean}} [options] */
  function filterPanel(view, {resetScroll = true} = {}) {
    const query = panelFilterQuery(view);
    const status = ensurePanelFilterStatus(view);
    const state = view.id === "toc-panel" ? readerContext.tocVirtualState : null;
    if (state) {
      // Filter the full logical TOC, not just the currently mounted window.
      if (query === state.query) {
        status.hidden = [Boolean(query), state.matches.length > 0].some(Boolean);
        return;
      }
      readerContext.clearSearchHighlights(view);
      state.query = query;
      state.matches = [];
      state.entries.forEach((entry, index) => {
        if ([!query, entry.label.toLowerCase().includes(query)].some(Boolean)) state.matches.push(index);
      });
      state.list.style.height = `${state.matches.length * readerContext.TOC_VIRTUAL_ROW_HEIGHT}px`;
      if (resetScroll) state.panelView.scrollTop = 0;
      state.render();
      status.hidden = [Boolean(query), state.matches.length > 0].some(Boolean);
      return;
    }
    filterVisiblePanelItems(view, query, status);
  }

  function panelToSelectOnOpen() {
    if (readerContext.panelState.selected === "full-search") return "full-search";
    if (readerContext.mediaElement) return "media";
    return "toc";
  }

  /** @param {HTMLElement} panel */
  function focusPanelControl(panel) {
    /** @type {HTMLElement} */ (panel.querySelector('#full-search-view:not([hidden]) input') ||
      panel.querySelector('.reader-panel-tabs button[aria-selected="true"]:not([hidden])') ||
      panel.querySelector('#history-close')).focus({ preventScroll: true });
  }

  /** @param {HTMLElement} panel @param {boolean} focusPanel */
  function openPanelView(panel, focusPanel) {
    readerContext.readerPanelInteractionSerial++;
    panel.hidden = false;
    panel.inert = false;
    // Prepare the final view before the single style flush that starts the
    // opening transition, so no second layout is needed after it.
    readerContext.selectPanel(panelToSelectOnOpen());
    readerContext.updateTocCurrentMark();
    readerContext.readerUiHistoryState =
      readerContext.panelState.selected === "full-search" ? "full-search" : "panel";
    void panel.offsetWidth;
    panel.classList.add("is-open");
    // Only an explicit keyboard/assistive activation moves focus. Automatic
    // directory discovery and ordinary pointer opening leave reading alone.
    if (focusPanel) focusPanelControl(panel);
  }

  /** @param {HTMLElement} panel @param {boolean} restoreFocus @param {boolean} focusWasInside */
  function closePanelView(panel, restoreFocus, focusWasInside) {
    panel.classList.remove("is-open");
    panel.inert = true;
    readerContext.panelAnimationTimer = setTimeout(() => {
      if (!panel.classList.contains("is-open")) panel.hidden = true;
    }, matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 190);
    readerContext.readerUiHistoryState = "base";
    if ([restoreFocus, focusWasInside].some(Boolean))
      /** @type {HTMLElement} */ (document.querySelector("#history")).focus({ preventScroll: true });
  }

  /** @param {boolean} open @param {boolean} [restoreFocus] @param {boolean} [focusPanel] */
  function setReaderPanelOpen(open, restoreFocus = false, focusPanel = false) {
    readerContext.readerRuntime.update("panel", { open });
    const panel = /** @type {HTMLElement} */ (document.querySelector("#history-panel"));
    const focusWasInside = panel.contains(document.activeElement);
    clearTimeout(readerContext.panelAnimationTimer);
    /** @type {HTMLElement} */ (document.querySelector("#history")).setAttribute("aria-expanded", String(open));
    if (open) openPanelView(panel, focusPanel);
    else closePanelView(panel, restoreFocus, focusWasInside);
  }

  /** @param {HTMLElement} button @param {boolean} open */
  function setPanelSearchOpen(button, open) {
    const view = /** @type {HTMLElement} */ (button.closest(".reader-panel-view")), input = /** @type {HTMLInputElement} */ (view.querySelector(".panel-search"));
    button.setAttribute("aria-expanded", String(open));
    input.inert = !open;
    if (open) {
      input.hidden = false;
      void input.offsetWidth;
      input.classList.add("is-open");
      input.focus();
      return;
    }
    if (input.value) { input.value = ""; readerContext.filterPanel(view); }
    if (view.id === "toc-panel") view.querySelector(".panel-filter-empty")?.setAttribute("hidden", "");
    input.classList.remove("is-open");
    setTimeout(() => {
      if (!input.classList.contains("is-open")) input.hidden = true;
    }, matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 150);
    button.focus();
  }

  /** @param {string} name @returns {string} */
  function selectablePanelName(name) {
    if (name === "media" && readerContext.mediaTab.hidden) return "bookmarks";
    return name;
  }

  /** @param {string} name */
  function updatePanelTabList(name) {
    if (readerContext.progressTools) readerContext.progressTools.hidden = !["toc", "media"].includes(name);
    for (const button of /** @type {NodeListOf<HTMLButtonElement>} */ (document.querySelectorAll(".reader-panel-tabs button"))) {
      const selected = button.dataset.panel === name;
      // With no TOC this view still contains reading progress. Give the
      // visible tablist a real selected tab rather than a hidden tab stop.
      if ([selected, name === "toc", button.hidden].every(Boolean)) {
        button.textContent = "阅读";
        button.hidden = false;
      }
      button.setAttribute("aria-selected", String(selected));
      button.tabIndex = Number(!selected) * -1;
    }
  }

  /** @param {string} name */
  function updatePanelViewVisibility(name) {
    for (const view of /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll(".reader-panel-view")))
      view.hidden = view.dataset.panelView !== name;
  }

  /** @param {string} name */
  function updatePanelHistoryState(name) {
    if (name === "full-search") readerContext.readerUiHistoryState = "full-search";
    else if (readerContext.panelState.open) readerContext.readerUiHistoryState = "panel";
  }

  /** @param {string} name */
  function renderSelectedPanel(name) {
    const renderers = {
      bookmarks: () => readerContext.renderBookmarks(),
      history: () => readerContext.renderHistory(),
      media: () => {
        const media = readerContext.mediaElement;
        if (!media) return;
        /** @type {HTMLElement} */ (readerContext.mediaPanel.querySelector(".media-panel-time")).textContent =
          `${readerContext.formatMediaTime(media.currentTime)} / ${readerContext.formatMediaTime(media.duration)}`;
      }
    };
    renderers[/** @type {keyof typeof renderers} */ (name)]?.();
    readerContext.updateProgressTools();
  }

  /** @param {string} name */
  function selectPanel(name) {
    name = selectablePanelName(name);
    if ([readerContext.panelState.open, name !== readerContext.panelState.selected].every(Boolean))
      readerContext.readerPanelInteractionSerial++;
    readerContext.updatePanelState({ selected: name });
    updatePanelTabList(name);
    updatePanelViewVisibility(name);
    updatePanelHistoryState(name);
    renderSelectedPanel(name);
  }

  async function renderHistory() {
    const list = /** @type {HTMLElement} */ (document.querySelector("#history-list")),
      generation = readerContext.nextReaderGeneration("history");
    try {
      const entries = await VoiceOfMLReaderStore.list();
      if (!readerContext.isReaderGenerationCurrent("history", generation)) return;
      list.textContent = "";
      for (const entry of entries) {
        const row = document.createElement("div");
        row.className = "panel-item";
        if (entry.mediaTime != null) row.dataset.mediaTime = String(entry.mediaTime);
        const link = document.createElement("button");
        link.type = "button";
        link.className = "panel-item-main";
        link.textContent = entry.title || entry.url;
        link.addEventListener("click", () => readerContext.navigateReader(/** @type {string} */ (entry.readerUrl), null, true));
        const meta = document.createElement("small");
        meta.textContent = `${entry.pageCount ? `第 ${entry.page || 1} / ${entry.pageCount} 页 · ` : ""}${new Date(entry.lastReadAt).toLocaleString()}`;
        const remove = document.createElement("button");
        remove.type = "button";
        remove.className = "panel-item-remove";
        remove.textContent = "删除";
        remove.setAttribute("aria-label", `删除阅读记录：${entry.title || entry.url}`);
        remove.addEventListener("click", async () => {
          if (entry.url === readerContext.sourceUrl) {
            readerContext.historySuppressed = true;
            await readerContext.progressSaveChain;
          }
          await VoiceOfMLReaderStore.remove(entry.url);
          readerContext.renderHistory();
        });
        row.append(link, remove, meta);
        list.appendChild(row);
      }
      if (!list.childElementCount) readerContext.emptyPanel(list, "暂无阅读记录");
      readerContext.filterPanel(/** @type {HTMLElement} */ (document.querySelector("#history-view")));
    } catch (_) {
      if (readerContext.isReaderGenerationCurrent("history", generation)) readerContext.emptyPanel(list, "无法读取本地记录");
    }
  }

  return {
    showDownloadFeedback,
    updateDocumentState,
    updatePanelState,
    applyPageInversion,
    applyReaderTheme,
    setZoom,
    emptyPanel,
    highlightPanelItem,
    filterPanel,
    setReaderPanelOpen,
    setPanelSearchOpen,
    selectPanel,
    renderHistory
  };
}
