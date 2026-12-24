import { captureHtmlDisclosure } from "./reader-progress.mjs";

/** @param {import('../../../typings/reader-bookmarks-strict').BookmarkContext} readerContext */
export function createReaderBookmarks(readerContext) {
  /** @param {import('../../../typings/reader-progress-strict').ProgressState | null} entry */
  function consumeBookmarkHandoff(entry) {
    if (!entry || entry.id !== readerContext.params.get("bookmark") || entry.url !== readerContext.params.get("bookmark_source"))
      return;
    const opening = new URL(location.href);
    /** @param {string | URL} url */
    const shareKey = (url) => {
      const key = new URL(url);
      key.searchParams.delete("return");
      key.searchParams.delete("nav");
      return key.href;
    };
    /** @param {unknown} raw */
    const cleanMatchingUrl = (raw) => {
      if (typeof raw !== "string" || !raw) return null;
      try {
        const url = new URL(raw, location.origin);
        if (shareKey(url) !== shareKey(opening)) return null;
        url.searchParams.delete("bookmark");
        url.searchParams.delete("bookmark_source");
        // A matched bookmark takes precedence over a Markdown opening anchor.
        if (readerContext.capability.mode === "markdown") url.hash = "";
        return url.href;
      } catch (_) {
        return null;
      }
    };
    /** @param {Window} owner */
    const cleanHistory = (owner) => {
      const state = /** @type {{ voiceReaderOverlay?: boolean, readerUrl?: unknown } | null} */ (owner.history.state);
      if (owner === window.parent && state?.voiceReaderOverlay) {
        const readerUrl = cleanMatchingUrl(state.readerUrl);
        if (!readerUrl) return;
        const top = new URL(owner.location.href);
        const rawReader = top.searchParams.get("reader");
        if (rawReader) {
          const cleanedReader = cleanMatchingUrl(rawReader);
          if (cleanedReader) top.searchParams.set("reader", cleanedReader);
          owner.history.replaceState({ ...state, readerUrl }, "", top.href);
          return;
        }
        owner.history.replaceState({ ...state, readerUrl }, "", cleanMatchingUrl(top.href) || top.href);
        return;
      }
      const url = cleanMatchingUrl(owner.location.href);
      if (!url) return;
      const readerUrl = state?.voiceReaderOverlay && cleanMatchingUrl(state.readerUrl);
      owner.history.replaceState(readerUrl ? { ...state, readerUrl } : state, "", url);
    };
    function cleanOverlayHistory() {
      try {
        if (
          readerContext.isReaderOverlayFrame() &&
          /** @type {{ voiceReaderOverlay?: boolean } | null} */ (window.parent.history.state)?.voiceReaderOverlay === true &&
          cleanMatchingUrl(/** @type {{ readerUrl?: unknown }} */ (window.parent.history.state).readerUrl)
        )
          cleanHistory(window.parent);
      } catch (_) {}
    }
    function cleanStoredNavigation() {
      try {
        const saved = /** @type {{ readerUrl?: unknown, shareUrl?: unknown } | null} */ (JSON.parse(sessionStorage.getItem("reader-navigation-current") || "null"));
        const readerUrl = cleanMatchingUrl(saved?.readerUrl),
          shareUrl = cleanMatchingUrl(saved?.shareUrl);
        if (readerUrl && shareUrl)
          sessionStorage.setItem(
            "reader-navigation-current",
            JSON.stringify({ ...saved, readerUrl, shareUrl })
          );
      } catch (_) {}
    }
    function cleanWindowHistory() {
      try {
        cleanHistory(window);
      } catch (_) {}
    }
    // Clean only this navigation, not a bookmark-ID cache. A new deliberate click
    // can reuse the same bookmark; overlay reload/Back uses the cleaned records.
    cleanOverlayHistory();
    cleanStoredNavigation();
    cleanWindowHistory();
    readerContext.params.delete("bookmark");
    readerContext.params.delete("bookmark_source");
  }

  /** @param {Document} doc @param {Node} root @param {number} x @param {number} y */
  function excerptFromCaret(doc, root, x, y) {
    let node,
      offset = 0;
    const position = doc.caretPositionFromPoint ? doc.caretPositionFromPoint(x, y) : null;
    if (position) {
      node = position.offsetNode;
      offset = position.offset;
    } else if (doc.caretRangeFromPoint) {
      const range = doc.caretRangeFromPoint(x, y);
      if (range) {
        node = range.startContainer;
        offset = range.startOffset;
      }
    }
    if (!node || !root.contains(node)) return "";
    if (node.nodeType !== Node.TEXT_NODE) {
      const first = doc.createTreeWalker(node, NodeFilter.SHOW_TEXT).nextNode();
      if (!first) return "";
      node = first;
      offset = 0;
    }
    const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    walker.currentNode = node;
    let excerpt = /** @type {Text} */ (node).data.slice(offset);
    while (excerpt.length < 220 && walker.nextNode()) excerpt += ` ${/** @type {Text} */ (walker.currentNode).data}`;
    return excerpt.replace(/\s+/g, " ").trim().slice(0, 160);
  }

  /** @type {ReadonlySet<string | null | undefined>} */
  const excerptlessModes = new Set(["image", "audio", "video"]);
  /** @type {ReadonlySet<string | null | undefined>} */
  const pdfModes = new Set(["pdf", "pdf-pages"]);

  function bookmarkExcerpt() {
    const mode = readerContext.capability.mode;
    if (excerptlessModes.has(mode)) return "";
    if (pdfModes.has(mode)) {
      const shell = readerContext.pageAtMarker();
      const items = shell?._bookmarkTextItems;
      if (items?.length) {
        const rect = /** @type {HTMLElement} */ (shell).getBoundingClientRect(),
          targetY =
            Math.max(0, readerContext.bookmarkRibbon.getBoundingClientRect().bottom - rect.top) /
            Math.max(1, rect.height);
        let nearest = 0,
          distance = Infinity;
        items.forEach((item, index) => {
          const nextDistance = Math.abs(item.y - targetY);
          if (nextDistance < distance) {
            nearest = index;
            distance = nextDistance;
          }
        });
        return items
          .slice(nearest)
          .map((item) => item.text)
          .join(" ")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 160);
      }
      // A scanned/unloaded page has no excerpt. Never fall back to other pages' UI text.
      return "";
    }
    const x = Math.round(readerContext.viewport.getBoundingClientRect().width / 2),
      y = Math.round(readerContext.bookmarkRibbon.getBoundingClientRect().bottom + 8);
    const frames = [...document.querySelectorAll("iframe")].filter((frame) => {
      const rect = frame.getBoundingClientRect();
      return rect.left <= x && rect.right >= x && rect.top <= y && rect.bottom >= y;
    });
    const frame = frames[frames.length - 1];
    try {
      const doc = frame?.contentDocument;
      if (doc?.body) {
        const rect = /** @type {HTMLIFrameElement} */ (frame).getBoundingClientRect();
        return excerptFromCaret(
          doc,
          doc.body,
          x - rect.left,
          y - rect.top
        );
      }
    } catch (_) {}
    const exact = excerptFromCaret(document, readerContext.content, x, y);
    if (exact) return exact;
    const text = readerContext.content.textContent.replace(/\s+/g, " ").trim(),
      start = Math.floor((text.length * readerContext.readerProgressPercent()) / 100);
    return text.slice(start, start + 160).trim();
  }

  async function renderBookmarks() {
    const list = /** @type {HTMLElement} */ (document.querySelector("#bookmarks-list")),
      generation = readerContext.nextReaderGeneration("bookmarks");
    try {
      const entries = readerContext.panelState.showingAllBookmarks
        ? await VoiceOfMLReaderStore.listAllBookmarks()
        : await VoiceOfMLReaderStore.listBookmarks(readerContext.sourceUrl);
      if (!readerContext.isReaderGenerationCurrent("bookmarks", generation)) return;
      list.textContent = "";
      for (const entry of entries) {
        const row = document.createElement("div");
        row.className = "panel-item";
        row.dataset.bookmarkId = entry.id;
        const open = document.createElement("button");
        open.type = "button";
        open.className = "panel-item-main";
        open.textContent = readerContext.panelState.showingAllBookmarks
          ? `${entry.title || "未命名书籍"} · ${entry.label}`
          : entry.label;
        open.addEventListener("click", () =>
          entry.url !== readerContext.sourceUrl
            ? readerContext.navigateReader(entry.readerUrl, entry)
            : readerContext.restoreFormat(readerContext.capability.mode || "unsupported", entry)
        );
        const excerpt = document.createElement("p");
        excerpt.className = "bookmark-excerpt";
        const excerptText = typeof entry.excerpt === "string" ? entry.excerpt : "";
        excerpt.textContent = excerptText;
        excerpt.hidden = !excerptText;
        const meta = document.createElement("small");
        meta.textContent = new Date(entry.createdAt).toLocaleString();
        const remove = document.createElement("button");
        remove.type = "button";
        remove.className = "panel-item-remove";
        remove.textContent = "删除";
        remove.setAttribute("aria-label", `删除书签：${open.textContent}`);
        remove.addEventListener("click", async () => {
          await VoiceOfMLReaderStore.removeBookmark(entry.id);
          if (!readerContext.isReaderGenerationCurrent("bookmarks", generation)) {
            // A scope switch or remote refresh can replace this row with a stale copy.
            await renderBookmarks();
            return;
          }
          const restoreFocus = row.contains(document.activeElement);
          const next = row.nextElementSibling?.querySelector("button") || row.previousElementSibling?.querySelector("button") ||
            readerContext.bookmarksAllButton;
          row.remove();
          if (!list.querySelector(".panel-item")) readerContext.emptyPanel(list, "暂无书签");
          if (restoreFocus) next.focus({ preventScroll: true });
        });
        const edit = document.createElement("button");
        edit.type = "button";
        edit.className = "panel-item-edit";
        edit.textContent = "编辑";
        edit.setAttribute("aria-label", `编辑书签：${open.textContent}`);
        edit.addEventListener("click", () => readerContext.openBookmarkPopover(edit, entry));
        row.append(open, edit, remove, excerpt, meta);
        list.appendChild(row);
      }
      if (!list.childElementCount) readerContext.emptyPanel(list, "暂无书签");
      readerContext.filterPanel(document.querySelector("#bookmarks-panel"));
    } catch (_) {
      if (readerContext.isReaderGenerationCurrent("bookmarks", generation)) readerContext.emptyPanel(list, "无法读取书签");
    }
  }

  /** @param {HTMLMediaElement} media */
  function captureMediaBookmarkSnapshot(media) {
    const time = Number.isFinite(media.currentTime) ? media.currentTime : 0;
    return {
      locator: `media:${Math.round(time * 10) / 10}`,
      label: `时间 ${readerContext.formatMediaTime(time)}`,
      excerpt: "",
      progress: media.duration ? Math.round((time / media.duration) * 1000) / 10 : 0,
      mediaTime: time,
      page: 0,
      pageOffset: 0,
      scrollTop: 0,
      htmlScrollTop: 0
    };
  }

  /** @param {string | null | undefined} mode */
  function captureBookmarkGeometry(mode) {
    const shell = readerContext.documentState.pageCount ? readerContext.pageAtMarker() : null;
    const page = Number(shell?.dataset.page) || readerContext.documentState.page;
    const scrollTop = readerContext.viewport.scrollTop;
    const pageOffset = shell ? Math.max(0, scrollTop - readerContext.readerPageScrollTop(shell)) : 0;
    const pageHeight = shell && pdfModes.has(mode) ? shell.getBoundingClientRect().height : 0;
    const pageOffsetFraction = pageHeight > 0 ? Math.min(1, pageOffset / pageHeight) : undefined;
    return { page, scrollTop, pageOffset, pageOffsetFraction };
  }

  /** @param {string | null | undefined} mode */
  function captureBookmarkContext(mode) {
    const progress = readerContext.readerProgressPercent();
    const htmlScrollTop = readerContext.htmlFrame?.contentWindow?.scrollY ?? 0;
    const pagedDocument = Boolean(readerContext.documentState.pageCount) &&
      mode !== "text" && mode !== "markdown";
    return { progress, htmlScrollTop, pagedDocument };
  }

  /**
   * @param {import('../../../typings/reader-progress-strict').ChapterPosition | null} chapterPosition
   * @param {boolean} pagedDocument
   * @param {{ page: number, pageOffset: number, progress: number, htmlScrollTop: number, scrollTop: number }} position
   */
  function bookmarkLocator(chapterPosition, pagedDocument, position) {
    if (chapterPosition)
      return `chapter:${chapterPosition.chapterIndex}:${Math.round(chapterPosition.chapterOffset)}`;
    if (pagedDocument) return `page:${position.page}:${Math.round(position.pageOffset)}`;
    const scroll = readerContext.htmlFrame ? position.htmlScrollTop : position.scrollTop;
    return `progress:${position.progress}:${Math.round(scroll)}`;
  }

  /** @param {boolean} pagedDocument @param {number} page @param {number} progress */
  function bookmarkLabel(pagedDocument, page, progress) {
    return pagedDocument
      ? `第 ${page} / ${readerContext.documentState.pageCount} 页`
      : `阅读进度 ${progress.toFixed(1)}%`;
  }

  function captureDocumentBookmarkSnapshot() {
    readerContext.syncCurrentPageFromMarker();
    const chapterPosition = readerContext.captureChapterPosition();
    const mode = readerContext.capability.mode;
    const geometry = captureBookmarkGeometry(mode);
    const detail = captureBookmarkContext(mode);
    const locator = bookmarkLocator(chapterPosition, detail.pagedDocument, {
      page: geometry.page,
      pageOffset: geometry.pageOffset,
      progress: detail.progress,
      htmlScrollTop: detail.htmlScrollTop,
      scrollTop: geometry.scrollTop
    });
    const label = bookmarkLabel(detail.pagedDocument, geometry.page, detail.progress);
    return {
      locator,
      label,
      excerpt: readerContext.bookmarkExcerpt(),
      progress: detail.progress,
      page: detail.pagedDocument ? geometry.page : 0,
      pageOffset: geometry.pageOffset,
      ...(geometry.pageOffsetFraction === undefined ? {} : { pageOffsetFraction: geometry.pageOffsetFraction }),
      scrollTop: geometry.scrollTop,
      htmlScrollTop: detail.htmlScrollTop,
      ...captureHtmlDisclosure(readerContext.htmlFrame),
      ...(chapterPosition || {})
    };
  }

  function captureBookmarkSnapshot() {
    const media = readerContext.mediaElement;
    if (media) return captureMediaBookmarkSnapshot(media);
    return captureDocumentBookmarkSnapshot();
  }

  /** @param {boolean} open */
  function setBookmarkDialogModal(open) {
    document.documentElement.classList.toggle("bookmark-dialog-open", open);
    if (open) {
      for (let node = /** @type {HTMLElement | null} */ (readerContext.bookmarkPopover); node && node !== document.body; node = node.parentElement) {
        for (const sibling of /** @type {HTMLCollectionOf<HTMLElement>} */ (/** @type {HTMLElement} */ (node.parentElement).children))
          if (sibling !== node && !readerContext.bookmarkInertSiblings.has(sibling)) {
            readerContext.bookmarkInertSiblings.set(sibling, sibling.inert);
            sibling.inert = true;
          }
      }
    } else {
      for (const [node, inert] of readerContext.bookmarkInertSiblings) node.inert = inert;
      readerContext.bookmarkInertSiblings.clear();
    }
  }

  /** @param {import('../../../typings/reader-store-strict').BookmarkEntry | null} entry */
  function canOpenBookmarkPopover(entry) {
    if (!entry && readerContext.pdfDocument?._pdfInfo?.readerPageCountPending) return false;
    return readerContext.bookmarkPopover.hidden;
  }

  /**
   * @param {import('../../../typings/reader-store-strict').BookmarkEntry | null} entry
   * @param {import('../../../typings/reader-store-strict').BookmarkEntry | import('../../../typings/reader-bookmarks-strict').BookmarkSnapshot} snapshot
   */
  function fillBookmarkPopover(entry, snapshot) {
    /** @type {HTMLElement} */ (document.querySelector("#bookmark-prompt")).textContent = entry
      ? `编辑书签 · ${entry.label}`
      : `在${snapshot.label}添加书签？`;
    readerContext.bookmarkLabelInput.value = snapshot.label || "";
    readerContext.bookmarkExcerptInput.value = typeof snapshot.excerpt === "string" ? snapshot.excerpt : "";
    const save = /** @type {HTMLButtonElement} */ (document.querySelector("#bookmark-add"));
    save.textContent = entry ? "保存书签" : "添加书签";
    save.disabled = false;
  }

  /** @param {HTMLElement} [invoker] @param {import('../../../typings/reader-store-strict').BookmarkEntry | null} [entry] */
  function openBookmarkPopover(invoker = readerContext.bookmarkRibbon, entry = null) {
    if (!canOpenBookmarkPopover(entry)) return;
    readerContext.nextReaderGeneration("bookmark-dialog");
    readerContext.bookmarkInvoker = invoker;
    readerContext.pendingBookmarkSnapshot = entry ? null : readerContext.captureBookmarkSnapshot();
    readerContext.updatePanelState({ editingBookmark: entry ? { ...entry } : null });
    const snapshot = /** @type {import('../../../typings/reader-store-strict').BookmarkEntry | import('../../../typings/reader-bookmarks-strict').BookmarkSnapshot} */ (entry || readerContext.pendingBookmarkSnapshot);
    fillBookmarkPopover(entry, snapshot);
    readerContext.bookmarkPopover.hidden = false;
    invoker.setAttribute("aria-expanded", "true");
    invoker.setAttribute("aria-controls", readerContext.bookmarkPopover.id);
    readerContext.bookmarkLabelInput.focus();
    setBookmarkDialogModal(true);
  }

  function closeBookmarkPopover() {
    readerContext.nextReaderGeneration("bookmark-dialog");
    readerContext.pendingBookmarkSnapshot = null;
    readerContext.updatePanelState({ editingBookmark: null });
    readerContext.bookmarkPopover.hidden = true;
    setBookmarkDialogModal(false);
    readerContext.bookmarkInvoker?.setAttribute("aria-expanded", "false");
    (readerContext.bookmarkInvoker?.isConnected ? readerContext.bookmarkInvoker : readerContext.bookmarkRibbon).focus({ preventScroll: true });
    readerContext.bookmarkInvoker = null;
  }

  return {
    consumeBookmarkHandoff,
    bookmarkExcerpt,
    renderBookmarks,
    captureBookmarkSnapshot,
    openBookmarkPopover,
    closeBookmarkPopover
  };
}
