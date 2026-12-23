const SIGNED_TARGET_EXTENSIONS = /^(?:audio|video|mp3|wav|m4a|flac|mpga|wma|ape|amr|mp4|mov|image|jpg|jpeg|png|gif|bmp|tif|tiff|webp)$/i;

/** @param {unknown} original */
function originalImageFallbackExtension(original) {
  const extension = typeof original === "string" ? original.toLowerCase() : "";
  return ["jpg", "jpeg", "png", "gif", "bmp", "webp"].includes(extension) ? extension : "";
}

/** @param {import('../../../typings/reader-controller-strict').ReaderFormatControllerContext} readerContext */
export function createReaderFormatController(readerContext) {
  function disposePagedFormat() {
    readerContext.fullSearchController.resetAvailability();
    readerContext.pdfDocument = null;
    readerContext.pdfPageManifest = null;
    readerContext.pdfOcrManifest = null;
    readerContext.pdfOcrManifestPromise = null;
    readerContext.pdfV3Repository?.dispose(); readerContext.pdfTextLayerRepository?.dispose();
    readerContext.pdfV3Repository = readerContext.pdfTextLayerRepository = null;
    readerContext.pdfV3Manifest = readerContext.pdfV3Map = null;
    readerContext.pdfTextContentCache.clear();
    readerContext.pdfTextContentPromises.clear();
    readerContext.pdfTextContentCacheBytes = 0;
    readerContext.pdfOcrPageCache.clear();
    readerContext.pdfOcrPageCacheBytes = 0;
    readerContext.clearPdfManifestPrefetches();
    readerContext.pdfBookSearchClient?.dispose();
    readerContext.pdfBookSearchClient = null;
    readerContext.pdfShellWindow?.dispose();
    readerContext.pdfFirstPagePreload?.removeAttribute("src");
    readerContext.pdfFirstPagePreload = null;
    for (const canvas of /** @type {NodeListOf<HTMLCanvasElement>} */ (readerContext.content.querySelectorAll(".reader-page canvas"))) {
      canvas.width = 0;
      canvas.height = 0;
    }
    for (const image of readerContext.content.querySelectorAll(".reader-page img")) image.removeAttribute("src");
  }

  /** @param {string} [keepMode] */
  function discardEarlyMedia(keepMode = "") {
    if (typeof window === "undefined" || !window.__VOICE_READER_EARLY_MEDIA__) return;
    const entry = /** @type {{mode: string, media: HTMLMediaElement, adopted: boolean}} */ (window.__VOICE_READER_EARLY_MEDIA__);
    if ((keepMode === "audio" || keepMode === "video") && entry.mode === keepMode) return;
    entry.adopted = true;
    entry.media.pause?.();
    entry.media.removeAttribute?.("src");
    entry.media.remove?.();
    delete window.__VOICE_READER_EARLY_MEDIA__;
  }

  /** @param {string} mode */
  function disposeFormatResources(mode) {
    if (mode === "epub-chapters") {
      readerContext.chapterManifestCleanup?.();
      readerContext.chapterManifestCleanup = null;
    }
    if (mode === "swf") {
      readerContext.swfPlayer?.remove();
      readerContext.swfPlayer = null;
    }
    if (["pdf", "pdf-pages", "image-pages"].includes(mode)) disposePagedFormat();
    if (mode === "html") {
      readerContext.htmlFrame?.remove();
      readerContext.htmlFrame = null;
      readerContext.content.classList.remove("reader-content--spreadsheet");
    }
    if (["audio", "video"].includes(mode)) discardEarlyMedia();
    if (["audio", "video"].includes(mode) && readerContext.mediaElement) {
      readerContext.mediaElement.pause();
      readerContext.mediaElement.removeAttribute("src");
      readerContext.mediaElement.load();
      readerContext.mediaElement = null;
    }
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
    if (!readerContext.readerId || readerContext.sourceUrl) return;
    readerContext.setReaderStage("resolve");
    let resolved = readerContext.cachedReaderData;
    const cachedExtension = resolved && (
      typeof resolved.extension === "string" && resolved.extension ||
      typeof resolved.original_extension === "string" && resolved.original_extension
    );
    const signedTargetExtension = SIGNED_TARGET_EXTENSIONS.test(readerContext.extension || cachedExtension || "");
    const signedTarget = typeof resolved?.content_cdn === "string" && !!resolved.content_cdn;
    if (!resolved?.url || (signedTargetExtension && !signedTarget)) {
      try {
        resolved = await readerContext.resolveReaderId(readerContext.readerId);
      } catch (error) {
        readerContext.assertReaderActive();
        if (!resolved?.url && !readerContext.localReaderData?.url) throw error;
        if (!resolved?.url) resolved = readerContext.localReaderData;
      }
    }
    readerContext.assertReaderActive();
    if (!resolved) throw new Error("Invalid reader metadata");
    applyResolvedSource(resolved);
  }

  /** @param {import('../../../typings/reader-controller-strict').ReaderMetadata} resolved */
  function applyResolvedSource(resolved) {
    readerContext.sourceUrl = readerContext.normalizeSourceUrl(typeof resolved.url === "string" ? resolved.url : "");
    readerContext.contentUrl = readerContext.readerContentUrl(readerContext.sourceUrl);
    readerContext.downloadUrl = typeof resolved.download === "string" && resolved.download || readerContext.sourceUrl;
    readerContext.chapterManifestUrl = typeof resolved.chapter_manifest === "string" ? resolved.chapter_manifest : "";
    if (typeof resolved.extension === "string" && resolved.extension) readerContext.extension = resolved.extension.toLowerCase();
    readerContext.capability = readerContext.readerRuntime.negotiate(VoiceOfMLReader.capability(readerContext.extension));
    if (readerContext.capability.mode !== "pdf" && !readerContext.pdfPrimarySource()) readerContext.releasePdfWorker?.();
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
    if (readerContext.extension === "pdf" || /\.pdf(?:$|[?#])/i.test(readerContext.sourceUrl)) readerContext.preloadPdfEngine().catch(() => {});
    readerContext.readerSourcePromise = readerContext.measurePdf(readerContext.resolveReaderSource(), "resolve");
    await readerContext.readerSourcePromise;
    readerContext.assertReaderActive();
    discardEarlyMedia(readerContext.capability.mode || "");
    readerContext.syncCapabilityControls();
    readerContext.downloadButton.href = readerContext.readerDownloadUrl(readerContext.documentState.title, readerContext.downloadUrl);
    if (
      !hasReaderSource() ||
      readerContext.capability.readerMode === VoiceOfMLReader.ReaderMode.UNSUPPORTED ||
      !readerContext.capability.mode
    )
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
    return readerContext.validSource(readerContext.sourceUrl) ||
      readerContext.validSource(readerContext.chapterManifestUrl) || readerContext.readerId;
  }

  /** @param {unknown} error @param {Set<() => void>} prepareResources */
  function activateOriginalImageFallback(error, prepareResources) {
    const originalExtension = originalImageFallbackExtension(readerContext.resolvedReaderData?.original_extension);
    const mode = readerContext.capability.mode;
    if ((mode !== "image-pages" && (mode !== "image" || readerContext.sourceUrl === readerContext.downloadUrl)) ||
        !readerContext.validSource(readerContext.downloadUrl) || !originalExtension) throw error;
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
      const target = [...(article?.querySelectorAll("[id], [name]") || [])]
        .find(element => element.id === id || element.getAttribute("name") === id);
      target?.scrollIntoView({ block: "start" });
    } catch (_) {}
  }

  /** @param {unknown} error */
  function reportStartupError(error) {
    const detail = error !== null && (typeof error === "object" || typeof error === "function") ? error : null;
    if (readerContext.readerAbortController.signal.aborted || (detail && "name" in detail && detail.name === "AbortError")) return;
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
    readerContext.pageInvertToggle.hidden = readerContext.capability.mode !== "pdf" && readerContext.capability.mode !== "pdf-pages";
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
    const noNativeText = !readerContext.ocrManifestUrl
      && (!!readerContext.pdfDocument?.readerNoSearchableText || readerContext.capability.mode === "pdf-pages");
    const searchOpen = readerContext.panelState.selected === "full-search";
    if (noNativeText && !searchOpen && document.activeElement === readerContext.fullSearchButton)
      /** @type {HTMLElement} */ (document.querySelector("#history")).focus({ preventScroll: true });
    readerContext.fullSearchButton.hidden = !readerContext.capability.features.search || (noNativeText && !searchOpen);
  }

  function closeUnavailablePanel() {
    if (readerContext.panelState.selected === "full-search" && readerContext.fullSearchButton.hidden)
      readerContext.closeFullSearchView();
    if (
      (readerContext.panelState.selected === "media" && readerContext.mediaTab.hidden) ||
      (readerContext.panelState.selected === "full-search" && readerContext.fullSearchButton.hidden)
    )
      readerContext.selectPanel("toc");
  }

  return {
    disposeFormatResources,
    registerReaderFormatAdapters,
    resolveReaderSource,
    start,
    syncCapabilityControls
  };
}
