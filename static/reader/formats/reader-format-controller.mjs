const IMAGE_FALLBACK_EXTENSIONS = new Set(["jpg", "jpeg", "png", "gif", "bmp", "webp"]);

/**
 * @template T
 * @param {T | null | undefined} value
 * @param {(value: T) => void} callback
 */
function whenPresent(value, callback) {
  if (value) callback(value);
}

/** @param {unknown} value @param {string} [fallback] @returns {string} */
function stringOr(value, fallback = "") {
  return typeof value === "string" ? value : fallback;
}

/** @param {unknown} original */
function originalImageFallbackExtension(original) {
  const extension = typeof original === "string" ? original.toLowerCase() : "";
  return IMAGE_FALLBACK_EXTENSIONS.has(extension) ? extension : "";
}

/** @param {import('../../../typings/reader-controller-strict').ReaderFormatControllerContext} readerContext */
export function createReaderFormatController(readerContext) {
  function disposePagedFormat() {
    readerContext.fullSearchController.resetAvailability();
    readerContext.pdfDocument = null;
    readerContext.pdfPageManifest = null;
    readerContext.pdfOcrManifest = null;
    readerContext.pdfOcrManifestPromise = null;
    whenPresent(readerContext.pdfV3Repository, value => value.dispose());
    whenPresent(readerContext.pdfTextLayerRepository, value => value.dispose());
    readerContext.pdfV3Repository = readerContext.pdfTextLayerRepository = null;
    readerContext.pdfV3Manifest = readerContext.pdfV3Map = null;
    readerContext.pdfTextContentCache.clear();
    readerContext.pdfTextContentPromises.clear();
    readerContext.pdfTextContentCacheBytes = 0;
    readerContext.pdfOcrPageCache.clear();
    readerContext.pdfOcrPageCacheBytes = 0;
    readerContext.clearPdfManifestPrefetches();
    whenPresent(readerContext.pdfBookSearchClient, value => value.dispose());
    readerContext.pdfBookSearchClient = null;
    whenPresent(readerContext.pdfShellWindow, value => value.dispose());
    whenPresent(readerContext.pdfFirstPagePreload, value => value.removeAttribute("src"));
    readerContext.pdfFirstPagePreload = null;
    for (const canvas of /** @type {NodeListOf<HTMLCanvasElement>} */ (readerContext.content.querySelectorAll(".reader-page canvas"))) {
      canvas.width = 0;
      canvas.height = 0;
    }
    for (const image of readerContext.content.querySelectorAll(".reader-page img")) image.removeAttribute("src");
  }

  function disposeMediaResources() {
    if (!readerContext.mediaElement) return;
    readerContext.mediaElement.pause();
    readerContext.mediaElement.removeAttribute("src");
    readerContext.mediaElement.load();
    readerContext.mediaElement = null;
  }

  /** @param {string} mode */
  function disposeFormatResources(mode) {
    /** @type {Record<string, (() => void) | undefined>} */
    const disposers = {
      "epub-chapters": () => {
        whenPresent(readerContext.chapterManifestCleanup, cleanup => cleanup());
        readerContext.chapterManifestCleanup = null;
      },
      swf: () => {
        whenPresent(readerContext.swfPlayer, player => player.remove());
        readerContext.swfPlayer = null;
      },
      pdf: disposePagedFormat, "pdf-pages": disposePagedFormat, "image-pages": disposePagedFormat,
      html: () => {
        whenPresent(readerContext.htmlFrame, frame => frame.remove());
        readerContext.htmlFrame = null;
        readerContext.content.classList.remove("reader-content--spreadsheet");
      },
      audio: disposeMediaResources, video: disposeMediaResources
    };
    whenPresent(disposers[mode], dispose => dispose());
  }

  function registerReaderFormatAdapters() {
    /** @template T @param {() => T | PromiseLike<T>} open @param {(value: Awaited<T>) => unknown} render */
    function pair(open, render) {
      return { open, render: /** @param {unknown} value */ (value) => render(/** @type {Awaited<T>} */ (value)) };
    }
    // Media rendering assigns the source directly to the native player.
    const openMedia = () => null;
    const formats = {
      "pdf-pages": pair(() => readerContext.fetchReaderResponse(), readerContext.renderPdfPages),
      "image-pages": pair(() => readerContext.fetchReaderResponse(), readerContext.renderImagePages),
      pdf: pair(() => {
        if (readerContext.extension !== "djvu") return readerContext.loadPdfDocument();
        readerContext.releasePdfWorker?.();
        // Keep the loader separate: its worker URL is relative to the loader module.
        const loaderUrl = "/search/static/reader/pdf/reader-djvu-loader.mjs";
        return import(loaderUrl).then(/** @param {typeof import('../pdf/reader-djvu-loader.mjs')} module */ module => module.openNativeDjvu(readerContext));
      }, readerContext.renderPdf),
      image: pair(readerContext.loadImageDocument, readerContext.renderImageDocument),
      text: pair(readerContext.loadTextDocument, readerContext.renderTextDocument),
      markdown: pair(readerContext.loadMarkdownDocument, readerContext.renderMarkdownDocument),
      html: pair(readerContext.loadHtmlDocument, readerContext.renderHtml),
      "epub-chapters": pair(readerContext.loadChapterManifestDocument, readerContext.renderChapterManifest),
      audio: pair(openMedia, () => readerContext.renderMedia("audio")),
      video: pair(openMedia, () => readerContext.renderMedia("video")),
      swf: pair(readerContext.loadSwfDocument, readerContext.renderSwf)
    };
    for (const [mode, {open, render}] of Object.entries(formats))
      readerContext.formatAdapters.register(mode, {
        open,
        render,
        restore: (entry, generation) => readerContext.restoreFormat(mode, entry, generation),
        dispose: () => readerContext.disposeFormatResources(mode)
      });
  }

  async function resolveReaderSource() {
    if ([!readerContext.readerId, Boolean(readerContext.sourceUrl)].some(Boolean)) return;
    readerContext.setReaderStage("resolve");
    let resolved = readerContext.cachedReaderData;
    if (!resolved?.url) {
      try {
        resolved = await readerContext.resolveReaderId(readerContext.readerId);
      } catch (error) {
        readerContext.assertReaderActive();
        if (!readerContext.localReaderData?.url) throw error;
        resolved = readerContext.localReaderData;
      }
    }
    readerContext.assertReaderActive();
    if (!resolved) throw new Error("Invalid reader metadata");
    applyResolvedSource(normalizeLegacyDjvuSource(resolved));
  }

  /** @param {import('../../../typings/reader-controller-strict').ReaderMetadata} resolved */
  function normalizeLegacyDjvuSource(resolved) {
    const originalExtension = typeof resolved.original_extension === "string"
      ? resolved.original_extension.toLowerCase().replace(/^\./, "") : "";
    const extension = typeof resolved.extension === "string" ? resolved.extension.toLowerCase() : "";
    if ([originalExtension === "djvu", extension === "pdf-pages"].every(Boolean)) {
      // Links saved before the direct reader may still resolve to an old page
      // stream. Use their original download URL, never the legacy page images.
      if (typeof resolved.download !== "string" || !readerContext.validSource(resolved.download) || !/\.djvu$/i.test(new URL(resolved.download).pathname))
        throw new Error('DJVU_ORIGINAL_SOURCE_REQUIRED');
      return {...resolved,url:resolved.download,extension:'djvu'};
    }
    return resolved;
  }

  /** @param {import('../../../typings/reader-controller-strict').ReaderMetadata} resolved */
  function applyResolvedSource(resolved) {
    readerContext.sourceUrl = readerContext.normalizeSourceUrl(stringOr(resolved.url));
    readerContext.contentUrl = readerContext.readerContentUrl(readerContext.sourceUrl);
    readerContext.downloadUrl = stringOr(resolved.download) || readerContext.sourceUrl;
    readerContext.chapterManifestUrl = stringOr(resolved.chapter_manifest);
    const extension = stringOr(resolved.extension);
    if (extension) readerContext.extension = extension.toLowerCase();
    readerContext.capability = readerContext.readerRuntime.negotiate(VoiceOfMLReader.capability(readerContext.extension));
    if ([readerContext.capability.mode !== "pdf", !readerContext.pdfPrimarySource()].every(Boolean))
      whenPresent(readerContext.releasePdfWorker, release => release());
    readerContext.readerRuntime.update("source", {
      url: readerContext.sourceUrl,
      contentUrl: readerContext.contentUrl,
      downloadUrl: readerContext.downloadUrl,
      extension: readerContext.extension,
      metadata: resolved
    });
    readerContext.applyReaderMetadata(resolved);
  }

  async function start() {
    const generation = readerContext.readerRuntime.currentGeneration("navigation");
    // Resolve the original source and import its known engine concurrently.
    if ([readerContext.extension === "pdf", /\.pdf(?:$|[?#])/i.test(readerContext.sourceUrl)].some(Boolean))
      readerContext.preloadPdfEngine().catch(() => {});
    readerContext.readerSourcePromise = readerContext.measurePdf(readerContext.resolveReaderSource(), "resolve");
    await readerContext.readerSourcePromise;
    readerContext.assertReaderActive();
    readerContext.syncCapabilityControls();
    readerContext.downloadButton.href = readerContext.readerDownloadUrl(readerContext.documentState.title, readerContext.downloadUrl);
    if ([!hasReaderSource(), readerContext.capability.readerMode === VoiceOfMLReader.ReaderMode.UNSUPPORTED].some(Boolean) ||
      !readerContext.capability.mode)
      return readerContext.fail("此文件暂不支持在线阅读，请下载原文件。", "READER_UNSUPPORTED");
    readerContext.formatAdapters.activate(readerContext.capability.mode);
    readerContext.applyReaderMetadata(readerContext.resolvedReaderData);
    try {
      readerContext.setReaderStage("prepare");
      const restorationPromise = readerContext.loadReaderRestoration();
      readerContext.readerRestorationPromise = restorationPromise;
      const prepareResources = new Set(readerContext.readerResources);
      let pagedImageFallback = false;
      try {
        const active = readerContext.formatAdapters.active;
        if (!active) throw new Error("READER_ADAPTER_MISSING");
        const prepared = await readerContext.awaitReader(active.open());
        readerContext.assertReaderActive();
        const renderer = readerContext.formatAdapters.active;
        if (!renderer) throw new Error("READER_ADAPTER_MISSING");
        await renderer.render(prepared);
      } catch (error) {
        readerContext.assertReaderActive();
        pagedImageFallback = activateOriginalImageFallback(error, prepareResources);
        await readerContext.renderImageDocument(await readerContext.loadImageDocument(readerContext.downloadUrl));
      }
      readerContext.assertReaderActive();
      readerContext.markReaderContentReady();
      await finishStartupRestoration(restorationPromise, generation, pagedImageFallback);
    } catch (error) {
      reportStartupError(error);
    }
  }

  function hasReaderSource() {
    return [readerContext.validSource(readerContext.sourceUrl),
      readerContext.validSource(readerContext.chapterManifestUrl), Boolean(readerContext.readerId)].some(Boolean);
  }

  /** @param {unknown} error @param {Set<() => void>} prepareResources */
  function activateOriginalImageFallback(error, prepareResources) {
    const originalExtension = originalImageFallbackExtension(readerContext.resolvedReaderData?.original_extension);
    const mode = readerContext.capability.mode;
    const unsupportedMode = mode === "image-pages" ? false :
      [mode !== "image", readerContext.sourceUrl === readerContext.downloadUrl].some(Boolean);
    if ([unsupportedMode, !readerContext.validSource(readerContext.downloadUrl), !originalExtension].some(Boolean)) throw error;
    for (const cleanup of [...readerContext.readerResources]) {
      if (prepareResources.has(cleanup)) continue;
      cleanup();
      readerContext.readerResources.delete(cleanup);
    }
    readerContext.formatAdapters.dispose();
    readerContext.content.replaceChildren();
    readerContext.extension = originalExtension;
    readerContext.capability = readerContext.readerRuntime.negotiate(VoiceOfMLReader.capability(readerContext.extension));
    readerContext.readerRuntime.update("source", { extension: readerContext.extension });
    readerContext.updateDocumentState({ page: 1, pageCount: 0 });
    if (!readerContext.capability.mode) throw new Error("READER_ADAPTER_MISSING");
    readerContext.formatAdapters.activate(readerContext.capability.mode);
    readerContext.syncCapabilityControls();
    // Single-image coordinates must not replace the converted document's history or consume its bookmark.
    return mode === "image-pages";
  }

  /** @typedef {ReturnType<typeof readerContext.loadReaderRestoration>} RestorationPromise */

  /** @param {RestorationPromise} restorationPromise @param {number} generation @param {boolean} pagedImageFallback */
  async function finishStartupRestoration(restorationPromise, generation, pagedImageFallback) {
    const lookup = restorationPromise.then(entry => ({ entry }));
    const history = pagedImageFallback ? null : await readerContext.awaitReader(Promise.race([
      lookup, readerContext.waitForReader(150).then(() => null)
    ]));
    if (history) await restoreStartupEntry(history.entry, generation);
    if (!readerContext.setReaderPhase("ready")) return;
    if (history) enableSaving();
    else if (pagedImageFallback) readerContext.updateDocumentState({ restorationReady: false });
    else {
      // Keep the UI usable even if IndexedDB never responds. The old
      // position is protected until the read is known to have succeeded.
      void readerContext.awaitReader(lookup).then(async ({ entry }) => {
        await restoreStartupEntry(entry, generation);
        enableSaving();
      }).catch(error => {
        if (!readerContext.readerAbortController.signal.aborted)
          readerContext.reportNavigationError(error, generation);
      });
    }
    readerContext.schedulePdfBookSearchPrefetch();
    readerContext.updateProgressTools();
    if (readerContext.fullSearchInput.value.trim()) readerContext.runFullSearch();
  }

  function enableSaving() {
    readerContext.updateDocumentState({ restorationReady: !readerContext.restorationFailed });
    readerContext.syncHeadingLocation();
    readerContext.updateProgressTools();
    readerContext.scheduleSave();
  }

  /** @param {Awaited<RestorationPromise>} restored @param {number} generation */
  async function restoreStartupEntry(restored, generation) {
    // Capture the match before restoration consumes the bookmark parameters.
    const explicitBookmark = readerContext.capability.mode === "markdown" && restored?.id && restored.id === readerContext.params.get("bookmark") &&
      restored.url === readerContext.params.get("bookmark_source");
    await readerContext.applyInitialRestoration(restored, generation);
    readerContext.assertReaderActive();
    // A Markdown anchor overrides ordinary progress, but not a matched bookmark.
    if (readerContext.capability.mode === "markdown" && !explicitBookmark && location.hash &&
        readerContext.isReaderGenerationCurrent("navigation", generation)) scrollToMarkdownFragment();
  }

  function scrollToMarkdownFragment() {
    try {
      const id = decodeURIComponent(location.hash.slice(1));
      const article = readerContext.content.querySelector(".reader-markdown");
      const nodes = article ? article.querySelectorAll("[id], [name]") : [];
      const target = [...nodes].find(element => element.id === id || element.getAttribute("name") === id);
      target?.scrollIntoView({ block: "start" });
    } catch (_) {}
  }

  /** @param {unknown} error */
  function reportStartupError(error) {
    const detail = [error !== null, ["object", "function"].includes(typeof error)].every(Boolean)
      ? /** @type {Record<string, unknown>} */ (error) : null;
    const isAbort = detail ? ["name" in detail, detail.name === "AbortError"].every(Boolean) : false;
    if ([readerContext.readerAbortController.signal.aborted, isAbort].some(Boolean)) return;
    console.error(error);
    const message = startupErrorMessage(detail);
    const fallback = "READER_PARSE";
    const code = readerContext.classifyReaderError(error, fallback);
    readerContext.fail(message, typeof code === "string" ? code : fallback);
  }

  /** @param {object | null} detail */
  function startupErrorMessage(detail) {
    if (detail && "code" in detail && detail.code === "READER_PDF_RATE_LIMIT") return "请求过于频繁，请稍后重试加载。";
    return detail && "message" in detail && typeof detail.message === "string" && detail.message ? detail.message : "原文件加载失败";
  }

  function syncCapabilityControls() {
    readerContext.content.dataset.mode = readerContext.capability.mode || "unsupported";
    readerContext.pageInvertToggle.hidden = ![readerContext.capability.mode === "pdf",
      readerContext.capability.mode === "pdf-pages"].some(Boolean);
    /** @type {HTMLElement} */ (document.querySelector(".page-controls")).hidden = !readerContext.capability.features.pagination;
    /** @type {HTMLElement} */ (document.querySelector(".zoom-controls")).hidden = !readerContext.capability.features.zoom;
    readerContext.mediaTab.hidden = !readerContext.capability.features.media;
    syncSearchControl();
    readerContext.bookmarkRibbon.hidden = !readerContext.capability.features.bookmarks;
    /** @type {HTMLElement} */ (readerContext.readingProgressSummary.querySelector(".reader-progress-bookmark")).hidden =
      !readerContext.capability.features.bookmarks;
    closeUnavailablePanel();
  }

  function syncSearchControl() {
    const noNativeText = [
      !readerContext.ocrManifestUrl,
      [Boolean(readerContext.pdfDocument?.readerNoSearchableText), readerContext.capability.mode === "pdf-pages"].some(Boolean)
    ].every(Boolean);
    const searchOpen = readerContext.panelState.selected === "full-search";
    if ([noNativeText, !searchOpen, document.activeElement === readerContext.fullSearchButton].every(Boolean))
      /** @type {HTMLElement} */ (document.querySelector("#history")).focus({ preventScroll: true });
    readerContext.fullSearchButton.hidden = [
      !readerContext.capability.features.search, [noNativeText, !searchOpen].every(Boolean)
    ].some(Boolean);
  }

  function closeUnavailablePanel() {
    const selected = readerContext.panelState.selected;
    const searchUnavailable = [selected === "full-search", readerContext.fullSearchButton.hidden].every(Boolean);
    if (searchUnavailable) readerContext.closeFullSearchView();
    const unavailable = [
      searchUnavailable, [selected === "media", readerContext.mediaTab.hidden].every(Boolean)
    ].some(Boolean);
    if (unavailable) readerContext.selectPanel("toc");
  }

  return {
    disposeFormatResources,
    registerReaderFormatAdapters,
    resolveReaderSource,
    start,
    syncCapabilityControls
  };
}
