/** @param {HTMLIFrameElement | null | undefined} frame */
export function captureHtmlDisclosure(frame) {
  const thread = frame?.contentDocument?.querySelector("article[data-reader-reviewed-thread]");
  if (!thread) return {};
  return { htmlReplySource: thread.getAttribute("data-reader-reviewed-thread") || "",
    htmlOpenReplies: Array.from(thread.querySelectorAll("details.reader-clean-web-reply"),
      (reply, i) => Number(reply.hasAttribute("open")) * (i + 1)).filter(Boolean).slice(0, 256) };
}

/** @param {number | undefined} index @param {number} count @returns {index is number} */
export function chapterIndexInRange(index, count) {
  return [index !== undefined, Number.isInteger(index), Number(index) >= 1, Number(index) <= count].every(Boolean);
}

/** @param {string | undefined} saved @param {string} current
 * @param {(url: string) => string | null} trustedManifestUrl */
export function matchesChapterManifest(saved, current, trustedManifestUrl) {
  if (saved === current) return true;
  // Legacy v5 required an exact identity, including for direct bookmark restores.
  if (/-epub-chapters-v5\//.test(current)) return false;
  // Otherwise older positions can still restore if their chapter is in range.
  if (![typeof saved === "string", Boolean(saved)].every(Boolean)) return true;
  const previous = trustedManifestUrl(/** @type {string} */ (saved)), active = trustedManifestUrl(current);
  // The trusted resolver fixes the bucket and endpoint. Compare non-empty object
  // paths, including the version, without mistaking URL spelling for a revision.
  const savedPath = previous ? new URL(previous).searchParams.get("path") : null;
  const activePath = active ? new URL(active).searchParams.get("path") : null;
  return [Boolean(savedPath), Boolean(active), savedPath === activePath].every(Boolean);
}

/** @param {import('../../../typings/reader-progress-strict').ProgressContext & Pick<import('../../../typings/reader-chapter-format-strict').ChapterFormatContext, 'trustedReaderAssetManifestUrl'>} readerContext */
export function createReaderProgress(readerContext) {
  const readerDocumentUrl = typeof location === "undefined" ? null : location.href;
  let saveActivity = 0;
  function scheduleSave() {
    if (readerContext.readerLifecycle.disposed || readerContext.readerAbortController.signal.aborted) return;
    const now = performance.now();
    if (!readerContext.saveDeadline) readerContext.saveDeadline = now + 2000;
    saveActivity = now;
    if (readerContext.saveTimer) return;
    const saveTick = () => {
      readerContext.saveTimer = 0;
      const current = performance.now();
      const target = Math.min(saveActivity + 500, readerContext.saveDeadline);
      if (current < target) {
        readerContext.saveTimer = readerContext.readerRuntime.schedule(saveTick, target - current);
        return;
      }
      readerContext.saveDeadline = 0;
      readerContext.saveProgress();
    };
    readerContext.saveTimer = readerContext.readerRuntime.schedule(
      saveTick,
      Math.max(0, Math.min(500, readerContext.saveDeadline - now))
    );
  }

  /** @type {ReadonlySet<string | null | undefined>} */
  const mediaModes = new Set(["audio", "video"]);

  function progressCaptureBlocked() {
    const lifecycleBlocked = readerContext.readerLifecycle.disposed ||
      !readerContext.documentState.restorationReady;
    return [
      lifecycleBlocked,
      !readerContext.validSource(readerContext.sourceUrl),
      readerContext.historySuppressed,
      readerContext.pdfDocument?._pdfInfo?.readerPageCountPending,
      readerContext.mediaElement?._readerSourceRetry
    ].some(Boolean);
  }

  /** @param {boolean} hiding @param {number} pageCount */
  function captureMarkerPage(hiding, pageCount) {
    if ([!hiding, performance.now() < readerContext.pageNavigationLockUntil].some(Boolean)) return null;
    const marked = readerContext.pageAtMarker();
    if (!marked) return null;
    const next = Number(marked.dataset.page);
    if (![next > 0, next <= pageCount].every(Boolean)) return null;
    const rect = marked.getBoundingClientRect(), view = readerContext.viewport.getBoundingClientRect();
    if (![rect.height > 0, view.height > 0, rect.bottom > view.top, rect.top < view.bottom].every(Boolean)) return null;
    return { page: next, shell: marked };
  }

  /** @param {boolean} hiding */
  function captureProgressPage(hiding) {
    let page = readerContext.documentState.page, shell = null;
    const totalPages = readerContext.documentState.pageCount;
    if (totalPages) {
      const marked = captureMarkerPage(hiding, totalPages);
      if (marked) ({ page, shell } = marked);
      shell ??= readerContext.content.querySelector(`.reader-page[data-page="${page}"]`);
    }
    return { page, shell };
  }

  /** @param {Event} [event] */
  function captureProgressEntry(event) {
    if (progressCaptureBlocked()) return;
    const hiding = [event?.type === "pagehide", document.visibilityState === "hidden"].some(Boolean);
    if (!hiding) readerContext.syncCurrentPageFromMarker();
    const { page, shell } = captureProgressPage(hiding);
    const pageOffset = shell ? Math.max(0, readerContext.viewport.scrollTop - readerContext.readerPageScrollTop(shell)) : 0;
    const htmlWindow = readerContext.htmlFrame ? readerContext.htmlFrame.contentWindow : null;
    const htmlScrollTop = htmlWindow ? htmlWindow.scrollY : 0;
    const readerUrl = readerContext.currentReaderUrl();
    const chapterPosition = readerContext.captureChapterPosition();
    const mediaTime = readerContext.mediaElement?.currentTime;
    return {
      url: readerContext.sourceUrl,
      title: readerContext.documentState.title,
      extension: readerContext.extension,
      readerUrl: readerUrl.href,
      page,
      pageCount: readerContext.documentState.pageCount,
      pageOffset,
      mediaTime: Number.isFinite(mediaTime) ? /** @type {number} */ (mediaTime) : 0,
      scrollTop: readerContext.viewport.scrollTop,
      htmlScrollTop,
      ...captureHtmlDisclosure(readerContext.htmlFrame),
      zoom: Math.round(readerContext.documentState.zoom * 100),
      ...chapterPosition
    };
  }

  /** @param {unknown} error */
  function progressNotSaved(error) {
    if ((/** @type {{name?: string} | null | undefined} */ (error))?.name === "ReaderHistoryFullError")
      readerContext.showDownloadFeedback("阅读历史已满，当前进度未保存。请删除不需要的阅读记录后重试。", 0);
    console.warn("Reader progress was not saved", error);
  }

  /** @param {Event} [event] */
  async function saveProgress(event) {
    const progress = captureProgressEntry(event);
    if (!progress) return;
    const capturedAt = Date.now();
    const signature = JSON.stringify(progress);
    if (signature === readerContext.lastSavedProgress) return readerContext.progressSaveChain;
    readerContext.lastSavedProgress = signature;
    readerContext.progressSaveChain = readerContext.progressSaveChain
      .catch(() => {})
      .then(() => {
        return readerContext.historySuppressed ? undefined
          : VoiceOfMLReaderStore.put({ ...progress, lastReadAt: capturedAt });
      })
      .catch((error) => {
        if (readerContext.lastSavedProgress === signature) readerContext.lastSavedProgress = "";
        progressNotSaved(error);
      });
    return readerContext.progressSaveChain;
  }

  function hasStandaloneProgress() {
    return [readerContext.navigationState.tocEntries.length === 0, !readerContext.mediaElement].every(Boolean);
  }

  /** @type {{panel: HTMLElement, tocPanel: HTMLElement, title: HTMLElement} | null} */
  let progressLayout = null;
  /** @type {HTMLElement | null} */
  let progressSummaryValue = null;
  function placeReadingProgress() {
    const layout = progressLayout ??= {
      panel: /** @type {HTMLElement} */ (document.querySelector("#history-panel")),
      tocPanel: /** @type {HTMLElement} */ (document.querySelector("#toc-panel")),
      title: /** @type {HTMLElement} */ (document.querySelector("#toc-panel .panel-view-header strong"))
    };
    const { panel, tocPanel, title } = layout,
      noToc = [readerContext.readerContentReady, hasStandaloneProgress()].every(Boolean);
    readerContext.progressTools.classList.toggle("reader-no-toc", noToc);
    const label = noToc ? "阅读状态" : "目录";
    if (title.textContent !== label) title.textContent = label;
    if (noToc) {
      const tocList = /** @type {HTMLElement} */ (tocPanel.querySelector(".panel-list"));
      if ([readerContext.progressTools.parentElement !== tocPanel, readerContext.progressTools.nextElementSibling !== tocList].some(Boolean))
        tocPanel.insertBefore(readerContext.progressTools, tocList);
    } else if (panel.lastElementChild !== readerContext.progressTools) panel.appendChild(readerContext.progressTools);
  }

  function currentReaderUrl() {
    const current = new URL(location.href);
    const opened = new URL(readerDocumentUrl || current.href);
    // Native Back may already expose the search URL while the Reader document
    // still owns pagehide and progress/speech handoff.
    const url = current.pathname === opened.pathname ? current : opened;
    for (const key of ["return", "nav", "bookmark", "bookmark_source"]) url.searchParams.delete(key);
    // History and bookmarks already store the position; the opening anchor may be stale.
    if (readerContext.capability.mode === "markdown") url.hash = "";
    return url;
  }

  async function loadReaderRestoration() {
    /** @template {import('../../../typings/reader-progress-strict').ProgressState | null} T
     * @param {T} entry */
    const currentEntry = (entry) => {
      const invalid = [
        readerContext.capability.mode === "epub-chapters",
        Boolean(entry),
        entry ? !matchesChapterManifest(entry.chapterManifest, readerContext.chapterManifestUrl || readerContext.sourceUrl,
          readerContext.trustedReaderAssetManifestUrl) : false
      ].every(Boolean);
      return invalid ? null : entry;
    };
    try {
      const bookmarkId = readerContext.params.get("bookmark"),
        bookmarkSource = readerContext.params.get("bookmark_source");
      if ([Boolean(bookmarkId), bookmarkSource === readerContext.sourceUrl].every(Boolean)) {
        const entries = await VoiceOfMLReaderStore.listBookmarks(readerContext.sourceUrl);
        const bookmark = entries.find((entry) => [entry.id === bookmarkId, entry.url === readerContext.sourceUrl].every(Boolean));
        const matched = bookmark ? currentEntry(/** @type {import('../../../typings/reader-progress-strict').ProgressState} */ (bookmark)) : null;
        if (matched) return matched;
      }
      const history = await VoiceOfMLReaderStore.get(readerContext.sourceUrl);
      // A stale chapter position does not make a previously opened book unread.
      readerContext.readerHasHistory = !!history;
      return currentEntry(/** @type {import('../../../typings/reader-progress-strict').ProgressState | null} */ (history));
    } catch (_) {
      readerContext.restorationFailed = true;
      return null;
    }
  }

  async function getInitialReaderRestoration() {
    if (!readerContext.readerRestorationPromise) return null;
    if (!readerContext.readerRestorationLoaded) {
      readerContext.readerRestorationEntry = await readerContext.awaitReader(Promise.race([
        readerContext.readerRestorationPromise,
        readerContext.waitForReader(150).then(() => null)
      ]));
      readerContext.readerRestorationLoaded = true;
    }
    return readerContext.readerRestorationEntry;
  }

  /** @param {number} total */
  function initialReaderPage(total) {
    const page = Number(readerContext.readerRestorationEntry?.page);
    return Number.isInteger(page) ? Math.max(1, Math.min(total, page)) : 1;
  }

  function mediaSeekDuration() {
    const duration = readerContext.mediaElement?.duration ?? 0;
    return [Number.isFinite(duration), duration > 0].every(Boolean) ? duration : 0;
  }

  function readerProgressPercent() {
    if (readerContext.mediaElement) {
      const duration = mediaSeekDuration();
      return duration ? Math.round((readerContext.mediaElement.currentTime / duration) * 1000) / 10 : 0;
    }
    if (readerContext.capability.mode === "epub-chapters") {
      const loader = readerContext.chapterManifestLoader;
      const fraction = loader ? loader.progressFraction() : 0;
      return Math.round(fraction * 1000) / 10;
    }
    if (readerContext.htmlFrame && readerContext.htmlFrame.contentDocument) {
      const doc = readerContext.htmlFrame.contentDocument.documentElement,
        win = /** @type {Window} */ (readerContext.htmlFrame.contentWindow);
      return (
        Math.round(
          Math.max(0, Math.min(1, win.scrollY / Math.max(1, doc.scrollHeight - win.innerHeight))) *
            1000
        ) / 10
      );
    }
    return (
      Math.round(
        Math.max(
          0,
          Math.min(1, readerContext.viewport.scrollTop / Math.max(1, readerContext.viewport.scrollHeight - readerContext.viewport.clientHeight))
        ) * 1000
      ) / 10
    );
  }

  /** @type {HTMLCollectionOf<Element> | undefined} */
  let markerPages;
  function pageAtMarker() {
    // The content root is stable; the live list follows added, replaced and unmounted shells.
    const pages = markerPages ??= readerContext.content.getElementsByClassName("reader-page");
    const count = pages.length;
    if (!count) return null;
    const y = readerContext.bookmarkRibbon.getBoundingClientRect().bottom;
    const end = readerContext.viewport.scrollHeight - readerContext.viewport.clientHeight;
    const atPdfEnd = [
      ["pdf", "pdf-pages", "image-pages"].includes(/** @type {string} */ (readerContext.capability.mode)),
      end > 2, readerContext.viewport.scrollTop > 0, end - readerContext.viewport.scrollTop <= 2
    ].every(Boolean);
    if (atPdfEnd) {
      const last = /** @type {HTMLElement} */ (pages[count - 1]), rect = last.getBoundingClientRect(), view = readerContext.viewport.getBoundingClientRect();
      if ([rect.bottom > view.top, rect.top < view.bottom].every(Boolean)) return last;
    }
    let low = 0, high = count;
    while (low < high) {
      const middle = (low + high) >> 1;
      if ((/** @type {HTMLElement} */ (pages[middle])).getBoundingClientRect().bottom > y) high = middle;
      else low = middle + 1;
    }
    return /** @type {HTMLElement} */ (pages[Math.min(low, count - 1)]);
  }

  /** @param {boolean} [updateProgress] */
  function syncCurrentPageFromMarker(updateProgress = true) {
    if (performance.now() < readerContext.pageNavigationLockUntil) return;
    const page = readerContext.pageAtMarker();
    if (!page) return;
    const next = Number(page.dataset.page);
    if ([!next, next === readerContext.documentState.page].some(Boolean)) return;
    readerContext.updateDocumentState({ page: next });
    if (document.activeElement !== readerContext.pageInput) readerContext.pageInput.value = String(next);
    readerContext.updateTocCurrentMark();
    if (updateProgress) readerContext.updateProgressTools();
  }

  function scheduleMarkerSync() {
    if (readerContext.markerFrame) return;
    readerContext.markerFrame = requestAnimationFrame(() => {
      readerContext.markerFrame = 0;
      if (readerContext.readerAbortController.signal.aborted) return;
      // Publish once, after both page and heading state have been synchronized.
      // The standalone entry point still publishes immediately.
      syncCurrentPageFromMarker(false);
      try {
        readerContext.refreshNearbyPdfPages();
        readerContext.syncHeadingLocation();
      } finally {
        readerContext.updateProgressTools();
      }
      readerContext.scheduleSave();
    });
  }

  /** @param {string} mode @param {import('../../../typings/reader-progress-strict').ProgressState} entry
   * @param {number} generation */
  async function restorePageFormat(mode, entry, generation) {
    const moved = await readerContext.goToPage(/** @type {number} */ (entry.page), generation);
    if (![moved, readerContext.isReaderGenerationCurrent("navigation", generation)].every(Boolean))
      return false;
    restorePageOffset(mode, entry);
    readerContext.updateProgressTools();
    readerContext.scheduleSave();
    return true;
  }

  /** @param {string} mode @param {import('../../../typings/reader-progress-strict').ProgressState} entry */
  function restorePageOffset(mode, entry) {
    const shell = readerContext.content.querySelector(
      `.reader-page[data-page="${readerContext.documentState.page}"]`
    );
    if (!shell) return;
    const fraction = entry.pageOffsetFraction;
    const pdf = ["pdf", "pdf-pages"].includes(mode);
    const height = pdf ? shell.getBoundingClientRect().height : 0;
    // The inclusive range already excludes NaN and infinities.
    const useFraction = [pdf, typeof fraction === "number", Number(fraction) >= 0, Number(fraction) <= 1].every(Boolean);
    const offset = useFraction ? /** @type {number} */ (fraction) * height : entry.pageOffset;
    if (!Number.isFinite(offset)) return;
    // Older bookmarks lack a capture scale. Keep their pixel offset
    // when possible, but never let it carry the marker into another page.
    let pixels = /** @type {number} */ (offset);
    if (pdf) {
      const marker = readerContext.bookmarkRibbon.getBoundingClientRect().bottom -
        readerContext.viewport.getBoundingClientRect().top;
      pixels = Math.min(Math.max(0, pixels), Math.max(0, height - Math.max(0, marker) - 2));
    }
    readerContext.viewport.scrollTop = readerContext.readerPageScrollTop(shell) + pixels;
  }

  /** @param {string} mode
   * @param {import('../../../typings/reader-progress-strict').ProgressState | null} entry
   * @param {number} [generation] */
  async function restoreFormat(mode, entry, generation = readerContext.beginReaderNavigation()) {
    try {
      if (![Boolean(entry), readerContext.isReaderGenerationCurrent("navigation", generation)].every(Boolean)) return false;
      const chapters = mode === "epub-chapters";
      const chapterEntry = [chapters, Number.isInteger(entry?.chapterIndex)].every(Boolean);
      const pageEntry = [!chapters, Boolean(readerContext.documentState.pageCount), Boolean(entry?.page)].every(Boolean);
      let restored;
      if (chapterEntry) {
        restored = await readerContext.restoreChapterPosition(/** @type {import('../../../typings/reader-progress-strict').ProgressState} */ (entry), generation);
      } else if (pageEntry) {
        restored = await restorePageFormat(mode, /** @type {import('../../../typings/reader-progress-strict').ProgressState} */ (entry), generation);
      } else {
        restored = await readerContext.restoreProgressState(/** @type {import('../../../typings/reader-progress-strict').ProgressState} */ (entry), generation);
      }
      if (![restored, readerContext.isReaderGenerationCurrent("navigation", generation)].every(Boolean)) return false;
      readerContext.consumeBookmarkHandoff(/** @type {import('../../../typings/reader-progress-strict').ProgressState} */ (entry));
      return true;
    } catch (error) {
      readerContext.reportNavigationError(error, generation);
      return false;
    }
  }

  /** @param {import('../../../typings/reader-progress-strict').ProgressState | null} entry
   * @param {number} generation */
  async function restoreInitialPosition(entry, generation) {
    if (!entry || !readerContext.isReaderGenerationCurrent("navigation", generation)) return;
    const restored = await readerContext.formatAdapters.active?.restore(entry, generation);
    if (!restored && readerContext.isReaderGenerationCurrent("navigation", generation))
      throw Object.assign(new Error("阅读位置恢复失败，原进度已保留，请重试加载。"), {
        code: "READER_RESTORE"
      });
  }

  /** @param {import('../../../typings/reader-progress-strict').ProgressState | null} entry */
  function currentChapterPosition(entry) {
    // Ignore stale indices, not failures to load a chapter that still exists.
    const loader = readerContext.chapterManifestLoader, index = entry?.chapterIndex;
    const invalid = [
      readerContext.capability.mode === "epub-chapters", Boolean(loader), Number.isInteger(index),
      !chapterIndexInRange(index, loader ? loader.count : 0)
    ].every(Boolean);
    return invalid ? null : entry;
  }

  function hasSavedHtmlZoomPreference() {
    // Reflowable HTML follows the last explicit Reader zoom across documents.
    // Older entries can still restore a zoom if no preference was ever saved.
    if (readerContext.capability.mode !== "html") return false;
    try {
      const saved = Number(localStorage.getItem("reader-zoom"));
      return [saved >= 25, saved <= 400].every(Boolean);
    } catch (_) { return false; }
  }

  /** @param {import('../../../typings/reader-progress-strict').ProgressState | null} entry
   * @param {number} generation @param {boolean} hasHtmlZoomPreference */
  function restoreInitialZoom(entry, generation, hasHtmlZoomPreference) {
    // Reapplying an identical value needlessly invalidates PDF canvases.
    if (![Boolean(entry?.zoom), !hasHtmlZoomPreference, !readerContext.zoomChangedByUser,
        readerContext.isReaderGenerationCurrent("navigation", generation)].every(Boolean)) return;
    const savedZoom = /** @type {number} */ (entry?.zoom);
    if (VoiceOfMLReader.clampNumber(savedZoom, 25, 400, 100) / 100 !== readerContext.documentState.zoom)
      readerContext.setZoom(savedZoom, false);
  }

  /** @param {import('../../../typings/reader-progress-strict').ProgressState | null} entry
   * @param {number} generation */
  async function applyInitialRestoration(entry, generation) {
    entry = currentChapterPosition(entry);
    readerContext.updateDocumentState({ restoredEntry: entry });
    const hasHtmlZoomPreference = hasSavedHtmlZoomPreference();
    restoreInitialZoom(entry, generation, hasHtmlZoomPreference);
    await restoreInitialPosition(entry, generation);
  }

  /** @param {number} [percent] */
  function updateReadingProgressSummary(percent) {
    const noToc = hasStandaloneProgress();
    if (readerContext.readingProgressSummary.hidden !== !noToc) readerContext.readingProgressSummary.hidden = !noToc;
    if (noToc) {
      const value = progressSummaryValue ??= /** @type {HTMLElement} */ (
        readerContext.readingProgressSummary.querySelector(".reader-progress-summary-value")),
        label = `${(percent ?? readerContext.readerProgressPercent()).toFixed(1)}%`;
      if (value.textContent !== label) value.textContent = label;
    }
  }

  function progressSeekingDisabled() {
    const mode = readerContext.capability.mode;
    const lacksChapterLoader = [mode === "epub-chapters", !readerContext.chapterManifestLoader].every(Boolean);
    const mediaMode = [mediaModes.has(mode), Boolean(readerContext.mediaElement)].some(Boolean);
    return [lacksChapterLoader, [mediaMode, !mediaSeekDuration()].every(Boolean)].some(Boolean);
  }

  /** @param {number} percent */
  function updateProgressRange(percent) {
    const value = String(percent), label = `${percent.toFixed(1)}%`;
    if (readerContext.progressRange.value !== value) readerContext.progressRange.value = value;
    if (readerContext.progressPercent.textContent !== label) readerContext.progressPercent.textContent = label;
    if (readerContext.progressRange.getAttribute("aria-valuetext") !== label)
      readerContext.progressRange.setAttribute("aria-valuetext", label);
  }

  function updateChapterProgressButtons() {
    const hasChapters = readerContext.navigationState.tocEntries.some(isChapterDestination),
      hasPreviousChapter = readerContext.adjacentTocIndex(-1) >= 0,
      hasNextChapter = readerContext.adjacentTocIndex(1) >= 0;
    /** @type {Array<[HTMLButtonElement, "hidden" | "disabled", boolean]>} */ const updates = [
      [readerContext.chapterPrev, "hidden", !hasChapters],
      [readerContext.chapterNext, "hidden", !hasChapters],
      [readerContext.chapterPrev, "disabled", !hasPreviousChapter],
      [readerContext.chapterNext, "disabled", !hasNextChapter]
    ];
    for (const [control, property, value] of updates)
      if (control[property] !== value) control[property] = value;
  }

  function updateProgressTools() {
    const disabled = progressSeekingDisabled();
    if (readerContext.progressRange.disabled !== disabled) readerContext.progressRange.disabled = disabled;
    if ([readerContext.progressSeeking, !disabled].every(Boolean)) return;
    const percent = readerContext.readerProgressPercent();
    updateProgressRange(percent);
    updateChapterProgressButtons();
    if (readerContext.progressUndo.hidden !== !readerContext.previousProgressState)
      readerContext.progressUndo.hidden = !readerContext.previousProgressState;
    updateReadingProgressSummary(percent);
    readerContext.placeReadingProgress();
  }

  function captureProgressState() {
    const htmlFrame = readerContext.htmlFrame;
    const htmlWindow = htmlFrame && htmlFrame.contentWindow ? htmlFrame.contentWindow : null;
    /** @type {Array<[boolean, () => import('../../../typings/reader-progress-strict').ProgressState | null]>} */
    const builders = [
      [readerContext.capability.mode === "epub-chapters", () => readerContext.captureChapterPosition()],
      [Boolean(readerContext.mediaElement), () => ({ mediaTime: /** @type {HTMLMediaElement} */ (readerContext.mediaElement).currentTime })],
      [Boolean(htmlWindow), () => ({ htmlScrollTop: /** @type {Window} */ (htmlWindow).scrollY, ...captureHtmlDisclosure(htmlFrame) })],
      [true, () => ({ scrollTop: readerContext.viewport.scrollTop })]
    ];
    const selected = builders.find(([active]) => active);
    if (!selected) return null;
    return selected[1]();
  }

  /** @param {NonNullable<import('../../../typings/reader-progress-strict').ProgressContext['mediaElement']>} media */
  function waitForMediaMetadata(media) {
    return /** @type {Promise<void>} */ (new Promise((resolve, reject) => {
      /** @param {Error} [error] */
      const finish = (error) => {
        media.removeEventListener("loadedmetadata", loaded);
        media.removeEventListener("error", failed);
        untrack();
        if (error) reject(error);
        else resolve();
      };
      const loaded = () => finish(),
        failed = () => {
          if (!media._readerSourceRetry) finish(new Error("Media metadata unavailable"));
        };
      const untrack = readerContext.trackReaderResource(() => finish(readerContext.readerAbortError()));
      media.addEventListener("loadedmetadata", loaded, { once: true });
      media.addEventListener("error", failed);
    }));
  }

  /** @param {NonNullable<import('../../../typings/reader-progress-strict').ProgressContext['mediaElement']>} media
   * @param {import('../../../typings/reader-progress-strict').ProgressState} state @param {number} generation */
  function applyMediaProgress(media, state, generation) {
    if (!readerContext.isReaderGenerationCurrent("navigation", generation)) return false;
    media.currentTime = /** @type {number} */ (state.mediaTime);
    return true;
  }

  /** @param {NonNullable<import('../../../typings/reader-progress-strict').ProgressContext['mediaElement']>} media
   * @param {import('../../../typings/reader-progress-strict').ProgressState} state @param {number} generation */
  async function restoreMediaAfterMetadata(media, state, generation) {
    await waitForMediaMetadata(media);
    return applyMediaProgress(media, state, generation);
  }

  /** @param {import('../../../typings/reader-progress-strict').ProgressState} state
   * @param {number} generation */
  function restoreMediaProgress(state, generation) {
    const media = readerContext.mediaElement;
    if (![Boolean(media), Number.isFinite(state.mediaTime)].every(Boolean)) return;
    const activeMedia = /** @type {NonNullable<typeof media>} */ (media);
    if (!activeMedia.readyState) return restoreMediaAfterMetadata(activeMedia, state, generation);
    return applyMediaProgress(activeMedia, state, generation);
  }

  /** @param {import('../../../typings/reader-progress-strict').ProgressState} state */
  function restoreHtmlProgress(state) {
    const htmlFrame = readerContext.htmlFrame;
    if (![Boolean(htmlFrame), Boolean(htmlFrame?.contentWindow), Number.isFinite(state.htmlScrollTop)].every(Boolean)) return;
    const thread = htmlFrame?.contentDocument?.querySelector("article[data-reader-reviewed-thread]");
    if ([
      Boolean(thread), thread?.getAttribute("data-reader-reviewed-thread") === state.htmlReplySource,
      Array.isArray(state.htmlOpenReplies), (state.htmlOpenReplies?.length ?? 0) <= 256
    ].every(Boolean)) {
      // Membership uses strict identity against positive integer indices.
      // Invalid stored values cannot match and need not be copied first.
      const open = new Set(state.htmlOpenReplies);
      /** @type {Element} */ (thread).querySelectorAll("details.reader-clean-web-reply")
        .forEach((reply, i) => reply.toggleAttribute("open", open.has(i + 1)));
    }
    /** @type {Window} */ (/** @type {HTMLIFrameElement} */ (htmlFrame).contentWindow)
      .scrollTo(0, /** @type {number} */ (state.htmlScrollTop));
    return true;
  }

  /** @param {import('../../../typings/reader-progress-strict').ProgressState} state
   * @param {number} generation */
  async function restoreScrollProgress(state, generation) {
    if (!Number.isFinite(state.scrollTop)) return;
    if (readerContext.capability.mode === "text") {
      let measured = 0, batch = 0, started = performance.now();
      for (const block of /** @type {NodeListOf<HTMLElement>} */ (readerContext.content.querySelectorAll(".reader-text-block"))) {
        if (!readerContext.isReaderGenerationCurrent("navigation", generation)) return false;
        block.style.contentVisibility = "visible";
        const height = block.getBoundingClientRect().height;
        block.style.containIntrinsicBlockSize = `auto ${height}px`;
        block.style.contentVisibility = "auto";
        measured += height;
        if (measured > /** @type {number} */ (state.scrollTop) + readerContext.viewport.clientHeight) break;
        if ([++batch >= 8, performance.now() - started >= 8].some(Boolean)) {
          await readerContext.waitForReader();
          batch = 0;
          started = performance.now();
        }
      }
    }
    if (!readerContext.isReaderGenerationCurrent("navigation", generation)) return false;
    readerContext.viewport.scrollTop = /** @type {number} */ (state.scrollTop);
    return true;
  }

  /** @param {import('../../../typings/reader-progress-strict').ProgressState} state
   * @param {number} generation */
  async function restoreProgressTarget(state, generation) {
    const media = restoreMediaProgress(state, generation);
    if (media !== undefined) return media;
    const html = restoreHtmlProgress(state);
    if (html !== undefined) return html;
    return restoreScrollProgress(state, generation);
  }

  /** @param {import('../../../typings/reader-progress-strict').ProgressState | null} state
   * @param {number} [generation] */
  async function restoreProgressState(state, generation = readerContext.beginReaderNavigation()) {
    if (![Boolean(state), readerContext.isReaderGenerationCurrent("navigation", generation)].every(Boolean)) return false;
    const savedState = /** @type {import('../../../typings/reader-progress-strict').ProgressState} */ (state);
    const chapterState = [readerContext.capability.mode === "epub-chapters", Number.isInteger(savedState.chapterIndex)].every(Boolean);
    if (chapterState) return readerContext.restoreChapterPosition(savedState, generation);
    try {
      if ((await restoreProgressTarget(savedState, generation)) === false) return false;
      readerContext.updateProgressTools();
      readerContext.scheduleSave();
      return true;
    } catch (error) {
      readerContext.reportNavigationError(error, generation);
      return false;
    }
  }

  function flushEpubSeek() {
    return readerContext.epubSeekPromise;
  }

  /** @param {string | number} value */
  function progressSeekTarget(value) {
    const numeric = Number(value), media = readerContext.mediaElement, duration = mediaSeekDuration();
    // Duration can only be positive when there is a media element. A pending
    // media seek must not turn into a viewport scroll or a history write.
    const pendingMedia = [Boolean(media), mediaModes.has(readerContext.capability.mode)].some(Boolean);
    if ([!Number.isFinite(numeric), [pendingMedia, !duration].every(Boolean)].some(Boolean)) return null;
    const percent = Math.max(0, Math.min(100, numeric));
    let chapter;
    if ([!media, readerContext.capability.mode === "epub-chapters"].every(Boolean)) {
      // A seek without a chapter target must not supersede initial restoration.
      const loader = readerContext.chapterManifestLoader;
      chapter = loader ? loader.progressTarget(percent / 100) : undefined;
      if (!chapter) return null;
    }
    return { media, duration, percent, chapter };
  }

  /** @param {HTMLIFrameElement} frame @param {number} percent */
  function seekHtmlProgress(frame, percent) {
    const doc = /** @type {Document} */ (frame.contentDocument);
    const win = /** @type {Window} */ (frame.contentWindow);
    win.scrollTo(0, (Math.max(0, doc.documentElement.scrollHeight - win.innerHeight) * percent) / 100);
  }

  /** @param {number} percent */
  function seekViewportProgress(percent) {
    readerContext.viewport.scrollTop =
      (Math.max(0, readerContext.viewport.scrollHeight - readerContext.viewport.clientHeight) * percent) / 100;
  }

  /** @param {NonNullable<ReturnType<typeof progressSeekTarget>>} target @param {number} generation */
  function applyProgressSeek(target, generation) {
    if (target.media) target.media.currentTime = (target.duration * target.percent) / 100;
    else if (target.chapter) {
      readerContext.epubSeekPromise = readerContext.restoreChapterPosition({
        chapterIndex: target.chapter.chapterIndex,
        chapterManifest: readerContext.chapterManifestUrl || readerContext.sourceUrl
      }, generation, target.chapter.fraction).catch(error => {
        readerContext.reportNavigationError(error, generation);
        return false;
      });
    } else if ([Boolean(readerContext.htmlFrame), Boolean(readerContext.htmlFrame?.contentWindow)].every(Boolean))
      seekHtmlProgress(/** @type {HTMLIFrameElement} */ (readerContext.htmlFrame), target.percent);
    else seekViewportProgress(target.percent);
  }

  /** @param {string | number} value
   * @param {boolean} [preserve] */
  function seekProgress(value, preserve = false) {
    const target = progressSeekTarget(value);
    if (!target) return false;
    if ([!preserve, readerContext.previousProgressState == null].some(Boolean))
      readerContext.previousProgressState = readerContext.captureProgressState();
    const generation = readerContext.beginReaderNavigation();
    if (!readerContext.isReaderGenerationCurrent("navigation", generation)) return false;
    applyProgressSeek(target, generation);
    readerContext.updateProgressTools();
    readerContext.scheduleSave();
    return true;
  }

  /** @param {number} index */
  async function activateChapter(index) {
    if ([index < 0, index >= readerContext.navigationState.tocEntries.length,
      index === readerContext.navigationState.currentChapterIndex].some(Boolean))
      return;
    try {
      await readerContext.navigateTocEntry(index, { closePanel: false });
    } finally {
      readerContext.updateProgressTools();
    }
  }

  /** @param {unknown} entry */
  function isChapterDestination(entry) {
    if (![typeof entry === "object", Boolean(entry)].every(Boolean)) return false;
    const destination = /** @type {{group?: unknown, page?: number}} */ (entry);
    if (destination.group) return false;
    // Native PDF and DjVu share this mode. Other TOCs need not have page metadata.
    if (readerContext.capability.mode !== "pdf") return true;
    const page = /** @type {number} */ (destination.page);
    return [Number.isSafeInteger(page), page > 0].every(Boolean);
  }

  /** @param {number} direction */
  function adjacentTocIndex(direction) {
    for (let index = readerContext.navigationState.currentChapterIndex + direction;
      [index >= 0, index < readerContext.navigationState.tocEntries.length].every(Boolean); index += direction) {
      if (isChapterDestination(readerContext.navigationState.tocEntries[index])) return index;
    }
    return -1;
  }

  return {
    progressNotSaved,
    scheduleSave,
    saveProgress,
    captureProgressEntry,
    placeReadingProgress,
    currentReaderUrl,
    loadReaderRestoration,
    getInitialReaderRestoration,
    initialReaderPage,
    readerProgressPercent,
    pageAtMarker,
    syncCurrentPageFromMarker,
    scheduleMarkerSync,
    restoreFormat,
    applyInitialRestoration,
    updateReadingProgressSummary,
    updateProgressTools,
    captureProgressState,
    restoreProgressState,
    flushEpubSeek,
    seekProgress,
    activateChapter,
    adjacentTocIndex
  };
}
