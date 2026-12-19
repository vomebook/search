/** @template T @param {Map<number, T>} cache @param {number} page */
function touchPageCache(cache, page) {
  const record = cache.get(page);
  if (record !== undefined) {
    cache.delete(page);
    cache.set(page, record);
  }
  return record;
}

/** @template {{bytes: number}} T @param {Map<number, T>} cache @param {number} page
 * @param {T} record @param {number} total @param {number} limit */
function storePageCache(cache, page, record, total, limit) {
  // An oversized result must not evict valid cached pages, including its own.
  if (record.bytes > limit) return total;
  const previous = cache.get(page);
  total += record.bytes - (previous ? previous.bytes : 0);
  cache.delete(page);
  cache.set(page, record);
  if (total > limit) {
    for (const [oldest, entry] of cache) {
      total -= entry.bytes;
      cache.delete(oldest);
      if (total <= limit) break;
    }
  }
  return total;
}

/** @param {import('../../../typings/reader-pdf-text-runtime-strict').Context} readerContext */
export function createReaderPdfTextRuntime(readerContext) {
  // Remounts and visibility changes must not spin on a failed OCR object.
  // Keep the existing retry after zoom, but bound retries per page even then.
  /** @type {Map<number, {zoom: number, attempts: number}>} */
  const failedOcrPages = new Map();
  /** @param {number} page */
  function automaticOcrBlocked(page) {
    const failed = failedOcrPages.get(page);
    if (!failed) return false;
    return [failed.attempts >= 3, failed.zoom === readerContext.documentState.zoom].some(Boolean);
  }
  /** @returns {import('../../../typings/reader-pdf-text-runtime-strict').OcrSource | null} */
  function pdfOcrSource() {
    return /** @type {import('../../../typings/reader-pdf-text-runtime-strict').OcrSource | null} */ (VoiceOfMLReader.pdfPageSource(readerContext.ocrManifestUrl, location.href, "https://voiceofml-search.hf.space", "ocr-manifest.json"));
  }

  /** @param {import('../../../typings/reader-pdf-text-runtime-strict').V3Resource} ref */
  function v3ResourceUrl(ref) {
    if (ref?.kind === 'dataset-source') return readerContext.datasetPrimaryUrl(/** @type {import('../../../typings/reader-v3-strict').DatasetPrimary} */ (ref));
    readerContext.validateResource(/** @type {import('../../../typings/reader-v3-strict').Resource} */ (ref));
    return new URL(readerContext.readerDownloadApiUrl(`/api/reader-bucket-resource?path=${encodeURIComponent(ref.path)}`), location.href).href;
  }

  /** @param {string} sourceSha @param {number} pageCount */
  function createPdfV3Repository(sourceSha, pageCount) {
    return readerContext.createV3Repository({ sourceSha, pageCount, signal: readerContext.readerAbortController.signal,
      resourceUrl: readerContext.v3ResourceUrl,
      readJson: (url, ref) => readerContext.readPdfOcrJson(url,
        VoiceOfMLReaderSecurity.LIMITS.chapterBytes, ref.sha256, ref.bytes)
    });
  }

  /** @param {Uint8Array<ArrayBuffer>} bytes @param {string} digest */
  async function verifyPdfOcrDigest(bytes, digest) {
    if (!digest) return;
    const actual = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
      .map((value) => value.toString(16).padStart(2, "0")).join("");
    if (actual !== digest) throw new Error("PDF_OCR_HASH_MISMATCH");
  }

  /** @param {Uint8Array<ArrayBuffer>} bytes @param {string} url @param {number} limit */
  async function decompressPdfOcrJson(bytes, url, limit) {
    const parsed = new URL(url, location.href);
    const searchPath = parsed.searchParams.get("path");
    if (!/\.gz$/i.test(/** @type {string} */ ([parsed.pathname, searchPath][Number(!!searchPath)]))) return bytes;
    if (typeof DecompressionStream !== "function") throw new Error("PDF_OCR_GZIP_UNSUPPORTED");
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
    return VoiceOfMLReaderSecurity.readBytes(new Response(stream), limit);
  }

  /** @param {string} url @param {number} [limit] @param {string} [digest] @param {number} [size] @param {RequestPriority} [priority] @returns {Promise<unknown>} */
  async function readPdfOcrJson(url, limit = VoiceOfMLReaderSecurity.LIMITS.chapterBytes, digest = "", size = 0, priority = "auto") {
    const response = await readerContext.fetchReaderUrl(url, { priority });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    let bytes = await VoiceOfMLReaderSecurity.readBytes(response, limit);
    if ([!!size, bytes.byteLength !== size].every(Boolean)) throw new Error("PDF_OCR_SIZE_MISMATCH");
    await verifyPdfOcrDigest(bytes, digest);
    bytes = await decompressPdfOcrJson(bytes, url, limit);
    return JSON.parse(new TextDecoder().decode(bytes));
  }

  async function loadPdfOcrManifest() {
    if (readerContext.pdfOcrManifest) return readerContext.pdfOcrManifest;
    if (!readerContext.ocrManifestUrl) return null;
    if (!readerContext.pdfOcrManifestPromise) {
      if (!readerContext.pdfOcrSource()) throw new Error("PDF_OCR_SOURCE_INVALID");
      readerContext.pdfOcrManifestPromise = readerContext.readPdfOcrJson(readerContext.ocrManifestUrl, VoiceOfMLReaderSecurity.LIMITS.manifestBytes, "", 0, "high").then((manifest) => {
        readerContext.assertReaderActive();
        const validated = VoiceOfMLReaderSecurity.validatePdfOcrManifest(manifest);
        if (validated.page_count !== readerContext.documentState.pageCount) throw new Error("PDF_OCR_PAGE_COUNT_MISMATCH");
        readerContext.pdfOcrManifest = validated;
        return validated;
      });
    }
    try { return await readerContext.pdfOcrManifestPromise; }
    catch (error) { readerContext.pdfOcrManifestPromise = null; throw error; }
  }

  /** @param {unknown} ref @returns {ref is import('../../../typings/reader-v3-strict').Resource} */
  function isPdfOcrTextResource(ref) {
    const candidate = /** @type {Record<string, unknown>} */ (ref);
    if (typeof ref !== "object") return false;
    return [typeof candidate.path === "string", typeof candidate.bucket === "string",
      typeof candidate.role === "string", typeof candidate.sha256 === "string",
      typeof candidate.bytes === "number"].every(Boolean);
  }

  /** @param {import('../../../typings/reader-pdf-text-runtime-strict').OcrManifest} manifest @param {number} page */
  async function loadPdfTextLayerPage(manifest, page) {
    const ref = manifest.text_layer;
    if (!isPdfOcrTextResource(ref)) throw new Error("PDF_OCR_MANIFEST_INVALID");
    readerContext.pdfTextLayerRepository ||= readerContext.createPdfV3Repository(manifest.source_sha256, manifest.page_count);
    const payload = await readerContext.pdfTextLayerRepository.textPage(ref, page);
    if (readerContext.pdfV3Map) {
      const geometry = readerContext.pdfV3Map.pages[page - 1];
      if (!geometry || Math.abs((payload.geometry.width / payload.geometry.height) / (geometry.width / geometry.height) - 1) > .01)
        throw new Error("PDF_V3_TEXT_GEOMETRY_MISMATCH");
    }
    readerContext.assertReaderActive();
    readerContext.cachePdfOcrPage(page, payload);
    return payload;
  }

  /** @param {import('../../../typings/reader-pdf-text-runtime-strict').OcrManifest | null} manifest @param {number} page @param {RequestPriority} priority */
  async function loadLegacyPdfOcrPage(manifest, page, priority) {
    const entry = manifest?.pages?.[page - 1];
    if (!entry || entry.p !== page) throw new Error("PDF_OCR_PAGE_MISSING");
    // Legacy manifests may omit integrity metadata for book search, not page fetches.
    const bytes = /** @type {number} */ (entry.ob);
    if ([typeof entry.os !== 'string', !/^[0-9a-f]{64}$/.test(String(entry.os)),
        typeof entry.ob !== 'number', !Number.isSafeInteger(bytes), bytes < 1].some(Boolean))
      throw new Error("PDF_OCR_MANIFEST_INVALID");
    const payload = await readerContext.readPdfOcrJson((/** @type {import('../../../typings/reader-pdf-text-runtime-strict').OcrSource} */ (readerContext.pdfOcrSource())).assetUrl(entry.o),
      VoiceOfMLReaderSecurity.LIMITS.chapterBytes, /** @type {string} */ (entry.os), /** @type {number} */ (entry.ob), priority);
    VoiceOfMLReaderSecurity.validatePdfOcrPage(payload, page);
    const validated = /** @type {import('../../../typings/reader-pdf-text-runtime-strict').OcrPage} */ (payload);
    readerContext.cachePdfOcrPage(page, validated);
    return validated;
  }

  /** @param {import('../../../typings/reader-pdf-text-runtime-strict').OcrManifest | null} manifest @param {number} page @param {RequestPriority} priority @returns {Promise<import('../../../typings/reader-pdf-text-runtime-strict').OcrPayload>} */
  function loadPdfOcrPayload(manifest, page, priority) {
    return manifest?.text_layer ? loadPdfTextLayerPage(/** @type {import('../../../typings/reader-pdf-text-runtime-strict').OcrManifest} */ (manifest), page) :
      loadLegacyPdfOcrPage(manifest, page, priority);
  }

  /** @param {number} page @param {RequestPriority} [priority] @param {boolean} [retry] */
  function loadPdfOcrPage(page, priority = "high", retry = false) {
    const cached = readerContext.cachedPdfOcrPage(page);
    if (cached) return Promise.resolve(cached);
    const pending = readerContext.pdfOcrPagePromises.get(page);
    if (pending) return pending;
    if ([!retry, automaticOcrBlocked(page)].every(Boolean)) return Promise.reject(new Error("PDF_OCR_PAGE_UNAVAILABLE"));
    return beginPdfOcrPageLoad(page, priority);
  }

  /** @param {number} page @param {RequestPriority} priority */
  function beginPdfOcrPageLoad(page, priority) {
    const pageZoom = readerContext.documentState.zoom;
    const task = Promise.resolve().then(() => {
      // OCR is published as its own manifest. The image page manifest may be
      // intentionally lean and contain only page_count.
      return readerContext.loadPdfOcrManifest().then(/** @returns {Promise<import('../../../typings/reader-pdf-text-runtime-strict').OcrPayload>} */ (manifest) =>
        loadPdfOcrPayload(manifest, page, priority));
    }).then(payload => {
      failedOcrPages.delete(page);
      return payload;
    }, error => {
      rememberFailedPdfOcrPage(page, pageZoom, error);
      throw error;
    }).finally(() => readerContext.pdfOcrPagePromises.delete(page));
    readerContext.pdfOcrPagePromises.set(page, task);
    return task;
  }

  /** @param {number} page @param {number} zoom @param {unknown} error */
  function rememberFailedPdfOcrPage(page, zoom, error) {
    if ([readerContext.readerAbortController.signal.aborted,
        /** @type {{name?: string} | null} */ (error)?.name === "AbortError"].some(Boolean)) return;
    const previous = failedOcrPages.get(page);
    failedOcrPages.set(page, {zoom, attempts: (previous ? previous.attempts : 0) + 1});
  }

  /** @param {import('../../../typings/reader-pdf-text-runtime-strict').TextContent} content */
  function estimatePdfTextContentBytes(content) {
    let bytes = 0;
    const items = content?.items;
    for (const item of /** @type {any[]} */ ([[], items][Number(!!items)])) {
      const transformLength = item.transform ? item.transform.length : 0;
      bytes += /** @type {string} */ (["", String(item.str)][Number(!!item.str)]).length * 2 + transformLength * 8 + 64;
    }
    const styles = content?.styles;
    for (const style of Object.values(/** @type {Record<string, unknown>} */ ([{}, styles][Number(!!styles)])))
      bytes += Object.entries(/** @type {Record<string, unknown>} */ ([{}, style][Number(!!style)])).reduce(
        (total, [key, value]) => total + key.length + String(value).length * 2 + 16, 0
      );
    return Math.max(128, bytes);
  }

  /** @param {import('../../../typings/reader-pdf-text-runtime-strict').PdfDocument | null} pdf */
  function nativePdfEvidenceDocument(pdf) {
    return [!!pdf, readerContext.capability?.mode === "pdf", !readerContext.ocrManifestUrl,
      pdf === readerContext.pdfDocument].every(Boolean);
  }

  /** @param {import('../../../typings/reader-pdf-text-runtime-strict').PdfDocument} pdf @param {number} page */
  function nativePdfEvidencePage(pdf, page) {
    return [!pdf._pdfInfo?.readerPageCountPending, Number.isInteger(pdf.numPages),
      Number.isInteger(page), page >= 1, page <= pdf.numPages].every(Boolean);
  }

  /** @param {import('../../../typings/reader-pdf-text-runtime-strict').PdfDocument | null} pdf @param {number} page @param {import('../../../typings/reader-pdf-text-runtime-strict').TextContent} content */
  function nativePdfEvidenceApplies(pdf, page, content) {
    // Do not fetch extra pages to decide this: only successful, already
    // extracted pages count. A blank cover alone says nothing about the book.
    if (!nativePdfEvidenceDocument(pdf)) return false;
    return [nativePdfEvidencePage(/** @type {import('../../../typings/reader-pdf-text-runtime-strict').PdfDocument} */ (pdf), page),
      Array.isArray(content?.items)].every(Boolean);
  }

  /** @param {import('../../../typings/reader-pdf-text-runtime-strict').PdfDocument} pdf */
  function nativePdfTextEvidence(pdf) {
    let evidence = pdf.readerNativeTextEvidence;
    if (!evidence || evidence.count !== pdf.numPages)
      evidence = pdf.readerNativeTextEvidence = {count: pdf.numPages, pages: new Set(), hasText: false};
    return evidence;
  }

  /** @param {import('../../../typings/reader-pdf-text-runtime-strict').PdfDocument} pdf @param {number} page @param {import('../../../typings/reader-pdf-text-runtime-strict').TextContent} content */
  function recordNativePdfText(pdf, page, content) {
    const evidence = nativePdfTextEvidence(pdf);
    if (content.items.some(item => typeof item?.str === "string" && !!item.str.trim())) {
      evidence.hasText = true;
      evidence.pages.clear();
      if (pdf.readerNoSearchableText) {
        pdf.readerNoSearchableText = false;
        readerContext.fullSearchController.resetAvailability();
        readerContext.syncCapabilityControls();
      }
      return;
    }
    if (evidence.hasText) return;
    evidence.pages.add(page);
    if ([evidence.pages.size === evidence.count,
        !readerContext.readerAbortController.signal.aborted, readerContext.pdfDocument === pdf,
        !readerContext.ocrManifestUrl].every(Boolean)) {
      pdf.readerNoSearchableText = true;
      readerContext.syncCapabilityControls();
    }
  }

  /** @param {import('../../../typings/reader-pdf-text-runtime-strict').PdfDocument | null} pdf @param {number} page @param {import('../../../typings/reader-pdf-text-runtime-strict').TextContent} content */
  function recordNativePdfTextEvidence(pdf, page, content) {
    if (!nativePdfEvidenceApplies(pdf, page, content)) return;
    recordNativePdfText(/** @type {import('../../../typings/reader-pdf-text-runtime-strict').PdfDocument} */ (pdf), page, content);
  }

  /** @param {number} page @param {import('../../../typings/reader-pdf-text-runtime-strict').TextContent} content */
  function cachePdfTextContent(page, content) {
    const cache = readerContext.pdfTextContentCache;
    // Render may re-touch the same read-only extraction result. Keep its LRU
    // refresh, but only reuse the accounting if that exact result is resident.
    if (cache.get(page)?.content === content) {
      touchPageCache(cache, page);
      return;
    }
    const bytes = readerContext.estimatePdfTextContentBytes(content);
    readerContext.pdfTextContentCacheBytes = storePageCache(cache, page, { content, bytes },
      readerContext.pdfTextContentCacheBytes, readerContext.PDF_TEXT_CONTENT_CACHE_BYTES);
  }

  /** @param {number} page */
  function cachedPdfTextContent(page) {
    const record = touchPageCache(readerContext.pdfTextContentCache, page);
    return record ? record.content : null;
  }

  /** @param {number} page @param {import('../../../typings/reader-pdf-text-runtime-strict').PdfPage} pdfPage @param {number | null} [generation] */
  function loadPdfTextContent(page, pdfPage, generation = null) {
    readerContext.assertReaderActive();
    const sourcePdf = readerContext.pdfDocument;
    const cached = readerContext.cachedPdfTextContent(page);
    if (cached) { recordNativePdfTextEvidence(sourcePdf, page, cached); return Promise.resolve(cached); }
    const pending = readerContext.pdfTextContentPromises.get(page);
    if (pending && !pending.request.controller?.signal.aborted) {
      if (generation === null) pending.request.demanded = true;
      else pending.request.generation = generation;
      readerContext.drainPdfTextWaiters();
      return pending;
    }
    // Rendering and search share extraction, but retain their own cancellation
    // and result ownership. Only active work lives here, not another text cache.
    const request = { demanded: generation === null, generation, page,
      controller: pdfPage.readerDjvuText === true ? new AbortController() : null };
    const task = Object.assign(Promise.resolve().then(async () => {
      const background = await readerContext.acquirePdfTextSlot(request.demanded, request);
      try {
        readerContext.assertReaderActive();
        if (!request.demanded && !readerContext.isReaderGenerationCurrent("search", request.generation)) throw readerContext.readerAbortError();
        const priority = Number(request.demanded) * 3 - 1;
        const text = await readerContext.awaitReader(request.controller
          ? pdfPage.getTextContent(/** @type {{signal: AbortSignal}} */ ({signal: request.controller.signal, priority}))
          : pdfPage.getTextContent());
        request.controller?.signal.throwIfAborted();
        readerContext.cachePdfTextContent(page, text);
        recordNativePdfTextEvidence(sourcePdf, page, text);
        return text;
      } finally {
        readerContext.releasePdfTextSlot(background);
      }
    })
      .finally(() => {
        if (readerContext.pdfTextContentPromises.get(page) === task) readerContext.pdfTextContentPromises.delete(page);
      }), { request });
    readerContext.pdfTextContentPromises.set(page, task);
    return task;
  }

  /** @param {import('../../../typings/reader-pdf-text-runtime-strict').OcrPayload} payload */
  function estimatePdfOcrPageBytes(payload) {
    if (payload?.kind === "pdf-text-layer") return Math.max(128, JSON.stringify(payload).length * 2);
    const blocks = payload?.blocks;
    return Math.max(128, /** @type {any[]} */ ([[], blocks][Number(!!blocks)]).reduce(
      (total, block) => total + String(block?.t || "").length * 2 + 48, 0
    ));
  }

  /** @param {number} page @param {import('../../../typings/reader-pdf-text-runtime-strict').OcrPayload} payload */
  function cachePdfOcrPage(page, payload) {
    const bytes = readerContext.estimatePdfOcrPageBytes(payload);
    readerContext.pdfOcrPageCacheBytes = storePageCache(readerContext.pdfOcrPageCache, page, { payload, bytes },
      readerContext.pdfOcrPageCacheBytes, readerContext.PDF_OCR_PAGE_CACHE_BYTES);
  }

  /** @param {number} page */
  function cachedPdfOcrPage(page) {
    const record = touchPageCache(readerContext.pdfOcrPageCache, page);
    return record ? record.payload : null;
  }

  /** @param {import('../../../typings/reader-pdf-text-runtime-strict').Shell} shell */
  function hasOcrText(shell) {
    return [shell.dataset.textReady === "1", shell.dataset.nativeTextFallback !== "1"].every(Boolean);
  }

  /** @param {import('../../../typings/reader-pdf-text-runtime-strict').Shell} shell */
  function keepNativePdfText(shell) {
    // Native search offsets belong to the embedded text, not the OCR layer.
    const search = readerContext.fullSearchController?.state;
    return [shell.dataset.nativeTextFallback === "1",
      [readerContext.pdfSelectionIntersects?.(shell),
        [!!search?.nativePdfSearch, !!search?.highlightsEnabled].every(Boolean)].some(Boolean)].every(Boolean);
  }

  /** @param {import('../../../typings/reader-pdf-text-runtime-strict').OcrPayload} payload */
  function pdfOcrPayloadHasText(payload) {
    const value = /** @type {{text?: string, blocks?: {t?: unknown}[], kind?: string}} */ (/** @type {unknown} */ (payload));
    const text = value.text;
    const hasLayerText = !!text?.trim();
    const hasBlocks = (value.blocks || []).some(block => {
      const blockText = block?.t;
      return /** @type {string} */ (["", String(blockText)][Number(!!blockText)]).trim();
    });
    return [hasBlocks, hasLayerText][Number(value.kind === "pdf-text-layer")];
  }

  /** @param {import('../../../typings/reader-pdf-text-runtime-strict').Shell} shell @param {Element} layer @param {number} page @param {import('../../../typings/reader-pdf-text-runtime-strict').OcrPayload} payload */
  function renderPdfOcrPayload(shell, layer, page, payload) {
    if (payload.kind === "pdf-text-layer") {
      readerContext.populateIndependentTextLayer(layer, payload);
      shell._bookmarkTextItems = payload.regions.flatMap(region => {
        const y = region.box[1];
        return /** @type {{text: string | undefined, y: number}[]} */ ([[], [{ text: region.text, y }]][Number(y !== undefined)]);
      });
      return;
    }
    VoiceOfMLReaderSecurity.validatePdfOcrPage(payload, page);
    readerContext.populateOcrTextLayer(layer, payload.blocks, payload.layout);
    shell._bookmarkTextItems = payload.blocks.map((block) => ({ text: block.t, y: block.b?.[1] || 0 }));
  }

  /** @param {import('../../../typings/reader-pdf-text-runtime-strict').Shell} shell @param {Element} layer @param {number} page @param {number} epoch @param {import('../../../typings/reader-pdf-text-runtime-strict').OcrPayload | undefined} loaded */
  async function populatePdfOcrPage(shell, layer, page, epoch, loaded) {
    if (epoch !== [0, shell._textEpoch][Number(!!shell._textEpoch)]) return;
    const payload = loaded ?? await readerContext.loadPdfOcrPage(page,
      /** @type {RequestPriority} */ (["low", "high"][Number(readerContext.isPdfPageVisible(shell))]));
    readerContext.assertReaderActive();
    // An empty external layer must not mask text embedded in the original.
    if ([epoch !== [0, shell._textEpoch][Number(!!shell._textEpoch)], keepNativePdfText(shell),
        !pdfOcrPayloadHasText(payload)].some(Boolean)) return;
    renderPdfOcrPayload(shell, layer, page, payload);
    shell.dataset.textReady = "1";
    delete shell.dataset.nativeTextFallback;
    readerContext.highlightPdfText(shell);
  }

  /** @param {import('../../../typings/reader-pdf-text-runtime-strict').Shell} shell @param {Element} layer @param {number} page @param {number} epoch @param {import('../../../typings/reader-pdf-text-runtime-strict').OcrPayload | undefined} loaded */
  async function renderPdfOcrTask(shell, layer, page, epoch, loaded) {
    try {
      if (keepNativePdfText(shell)) return;
      await readerContext.acquirePdfTextSlot(readerContext.isPdfPageVisible(shell));
      try {
        await populatePdfOcrPage(shell, layer, page, epoch, loaded);
      } finally {
        readerContext.releasePdfTextSlot();
      }
    } catch (error) {
      if (!readerContext.readerAbortController.signal.aborted)
        console.warn(`PDF page ${shell.dataset.page} OCR text failed`, error);
    }
  }

  /** @param {import('../../../typings/reader-pdf-text-runtime-strict').Shell} shell @param {import('../../../typings/reader-pdf-text-runtime-strict').OcrPayload} [loaded] */
  async function renderPdfOcrText(shell, loaded) {
    if ([hasOcrText(shell), !readerContext.ocrManifestUrl].some(Boolean)) return;
    if (shell._ocrPromise) {
      await shell._ocrPromise;
      if (loaded) return renderPdfOcrText(shell, loaded);
      return;
    }
    const layer = shell.querySelector(".reader-pdf-text"), page = Number(shell.dataset.page);
    if (!Number.isSafeInteger(page)) return;
    if ([!layer, [!loaded, automaticOcrBlocked(page)].every(Boolean)].some(Boolean)) return;
    const epoch = /** @type {number} */ ([0, shell._textEpoch][Number(!!shell._textEpoch)]);
    const task = renderPdfOcrTask(shell, /** @type {Element} */ (layer), page, epoch, loaded)
      .finally(() => { if (shell._ocrPromise === task) delete shell._ocrPromise; });
    shell._ocrPromise = task;
    return task;
  }

  /** @param {import('../../../typings/reader-pdf-text-runtime-strict').Shell} shell
   * @param {(() => boolean) | undefined} ownsNativeResult */
  function canRenderNativePdfText(shell, ownsNativeResult) {
    const owned = ownsNativeResult ? ownsNativeResult() : true;
    if (!owned) return false;
    if (shell.dataset.textReady !== "1") return true;
    return [!!ownsNativeResult, !!readerContext.ocrManifestUrl, shell.dataset.nativeTextFallback !== "1",
      !readerContext.pdfSelectionIntersects?.(shell)].every(Boolean);
  }

  /** @param {import('../../../typings/reader-pdf-text-runtime-strict').TextContent} text */
  function hasNativePdfText(text) {
    return text.items?.some(item => /** @type {string} */ (["", String(item.str)][Number(!!item.str)]).trim());
  }

  /** @param {Element} layer @param {import('../../../typings/reader-pdf-text-runtime-strict').Shell} shell
   * @param {import('../../../typings/reader-pdf-text-runtime-strict').TextItem[]} items
   * @param {{text: string; start: number; end: number; box: number[]}[]} zones */
  function renderPdfTextZones(layer, shell, items, zones) {
    const raw = readerContext.pdfTextContent(items);
    const regions = zones.flatMap(zone => {
      const [rawX, rawY, rawRight, rawBottom] = zone.box;
      if ([[rawX, rawY, rawRight, rawBottom].includes(undefined), !(zone.end > zone.start),
          !(/** @type {number} */ (rawX) < /** @type {number} */ (rawRight)),
          !(/** @type {number} */ (rawY) < /** @type {number} */ (rawBottom))].some(Boolean)) return [];
      const x = /** @type {number} */ (rawX), y = /** @type {number} */ (rawY);
      const right = /** @type {number} */ (rawRight), bottom = /** @type {number} */ (rawBottom);
      return [{ text: zone.text, start: zone.start, end: zone.end, y,
        quad: [[x,y],[right,y],[right,bottom],[x,bottom]], writing_mode: 'horizontal-tb' }];
    });
    readerContext.populateIndependentTextLayer(layer,{text:raw,regions});
    shell._bookmarkTextItems=regions.map(region=>({text:region.text,y:region.y}));
  }

  /** @param {Element} layer @param {import('../../../typings/reader-pdf-text-runtime-strict').Shell} shell
   * @param {import('../../../typings/reader-pdf-text-runtime-strict').TextContent} text
   * @param {ReturnType<import('../../../typings/reader-pdf-text-runtime-strict').PdfPage['getViewport']>} pdfViewport */
  function renderPdfTextItems(layer, shell, text, pdfViewport) {
    shell._bookmarkTextItems = text.items
      .filter((item) => /** @type {string} */ (["", String(item.str)][Number(!!item.str)]).trim())
      .map((item) => {
        const tx = item.transform?.[4], ty = item.transform?.[5];
        const y = [tx !== undefined, ty !== undefined].every(Boolean)
          ? pdfViewport.convertToViewportPoint?.(/** @type {number} */ (tx), /** @type {number} */ (ty))?.[1] : undefined;
        return {
          text: item.str,
          y: /** @type {number} */ ([0, Math.max(0, Math.min(1, /** @type {number} */ (y) / Math.max(1, pdfViewport.height)))][Number(y !== undefined)])
        };
      });
    readerContext.populatePdfTextLayer(layer, text.items, pdfViewport, text.styles);
  }

  /** @param {Element} layer @param {import('../../../typings/reader-pdf-text-runtime-strict').Shell} shell
   * @param {import('../../../typings/reader-pdf-text-runtime-strict').TextContent} text
   * @param {ReturnType<import('../../../typings/reader-pdf-text-runtime-strict').PdfPage['getViewport']>} pdfViewport */
  function renderPdfTextContent(layer, shell, text, pdfViewport) {
    if (Array.isArray(text.readerTextZones))
      renderPdfTextZones(layer, shell, text.items, text.readerTextZones);
    else renderPdfTextItems(layer, shell, text, pdfViewport);
    if (readerContext.ocrManifestUrl) shell.dataset.nativeTextFallback = "1";
    shell.dataset.textReady = "1";
  }

  /** @param {import('../../../typings/reader-pdf-text-runtime-strict').Shell} shell
   * @param {AbortSignal | null} signal @param {(() => boolean) | undefined} ownsNativeResult */
  async function preparePdfOcrTextRender(shell, signal, ownsNativeResult) {
    await readerContext.renderPdfOcrText(shell);
    // If a historical external text object disappeared or failed to load,
    // the source's own text remains usable without creating another copy.
    if ([signal?.aborted, hasOcrText(shell)].some(Boolean)) return false;
    return canRenderNativePdfText(shell, ownsNativeResult);
  }

  /** @param {import('../../../typings/reader-pdf-text-runtime-strict').PdfPage} page
   * @param {import('../../../typings/reader-pdf-text-runtime-strict').Shell} shell
   * @param {HTMLElement} layer @param {AbortSignal | null} signal
   * @param {(() => boolean) | undefined} ownsNativeResult @param {number} epoch */
  async function renderLoadedPdfText(page, shell, layer, signal, ownsNativeResult, epoch) {
    const pageNumber = Number(shell.dataset.page);
    const text = await readerContext.loadPdfTextContent(pageNumber, page);
    readerContext.assertReaderActive();
    if (signal?.aborted) return;
    if ([!!readerContext.ocrManifestUrl, !hasNativePdfText(text)].every(Boolean)) return;
    if (!canRenderNativePdfText(shell, ownsNativeResult)) return;
    readerContext.cachePdfTextContent(pageNumber, text);
    if ([epoch !== [0, shell._textEpoch][Number(!!shell._textEpoch)], !shell.isConnected].some(Boolean)) return;
    if ([!!ownsNativeResult, shell.dataset.textReady === "1"].every(Boolean)) delete layer.dataset.textGeneration;
    const pdfViewport = page.getViewport({ scale: 1 });
    renderPdfTextContent(layer, shell, text, pdfViewport);
    readerContext.highlightPdfText(shell);
  }

  /** @param {import('../../../typings/reader-pdf-text-runtime-strict').Shell} shell
   * @param {AbortSignal | null} signal @param {unknown} error */
  function reportPdfTextFailure(shell, signal, error) {
    if ([[!readerContext.readerAbortController.signal.aborted, !signal?.aborted].every(Boolean)].some(Boolean))
      console.warn(`PDF page ${shell.dataset.page} text extraction failed`, error);
  }

  /** @param {import('../../../typings/reader-pdf-text-runtime-strict').PdfPage} page @param {import('../../../typings/reader-pdf-text-runtime-strict').Shell} shell @param {AbortSignal | null} [signal]
   * @param {() => boolean} [ownsNativeResult] */
  async function renderPdfText(page, shell, signal = null, ownsNativeResult) {
    if ([!!readerContext.ocrManifestUrl, !ownsNativeResult].every(Boolean)) {
      if (!await preparePdfOcrTextRender(shell, signal, ownsNativeResult)) return;
    } else if (!canRenderNativePdfText(shell, ownsNativeResult)) return;
    const layer = /** @type {HTMLElement | null} */ (shell.querySelector(".reader-pdf-text"));
    if ([!layer, typeof page.getTextContent !== "function"].some(Boolean)) return;
    const epoch = [0, shell._textEpoch][Number(!!shell._textEpoch)];
    try {
      await renderLoadedPdfText(page, shell, /** @type {HTMLElement} */ (layer), signal, ownsNativeResult, /** @type {number} */ (epoch));
    } catch (error) {
      reportPdfTextFailure(shell, signal, error);
    }
  }

  /** @param {Element} layer
   * @returns {{raw: string; runs: {node: Text; start: number; end: number}[]}} */
  function collectPdfTextRuns(layer) {
    const walker = document.createTreeWalker(layer, NodeFilter.SHOW_TEXT), runs = [];
    let raw = "";
    while (walker.nextNode()) {
      const node = /** @type {Text} */ (walker.currentNode), start = raw.length;
      raw += node.data;
      runs.push({ node, start, end: raw.length });
    }
    return { raw, runs };
  }

  /** @param {import('../../../typings/reader-pdf-text-runtime-strict').Shell | null} shell @param {string} query @param {{start: number, value: string} | undefined} selected
   * @returns {boolean} */
  function canHighlightPdfText(shell, query, selected) {
    if (!shell) return false;
    if (readerContext.readerAbortController.signal.aborted) return false;
    if (selected) return true;
    if (!query) return false;
    const state = readerContext.fullSearchController?.state ??
      /** @type {{highlightsEnabled?: boolean, nativePdfSearch?: boolean}} */ ({});
    if (state.highlightsEnabled === false) return false;
    return ![!!state.nativePdfSearch, !!readerContext.ocrManifestUrl,
      shell.dataset.nativeTextFallback !== "1"].every(Boolean);
  }

  /** @param {{text: string}} mapping @param {string} query @param {{start: number, value: string} | undefined} selected
   * @returns {{start: number; value: string}[]} */
  function collectPdfHighlightHits(mapping, query, selected) {
    /** @type {{start: number; value: string}[]} */
    const hits = [];
    if (selected) {
      if (mapping.text.slice(selected.start, selected.start + selected.value.length) !== selected.value) return hits;
      hits.push(selected);
    } else {
      const pattern = new RegExp(readerContext.fullSearchEscape(readerContext.normalizePdfSearchText(query)), "giu");
      for (const hit of mapping.text.matchAll(pattern)) {
        hits.push({ start: /** @type {number} */ (hit.index), value: hit[0] });
        if (hits.length === 100) break;
      }
    }
    return hits;
  }

  /** @param {{text: string; offsets: Uint32Array | null}} mapping @param {Array<{node: Text; start: number; end: number}>} runs
   * @param {{start: number, value: string}} hit */
  function highlightPdfTextHit(mapping, runs, hit) {
    const start = readerContext.pdfSourceOffset(mapping, hit.start), end = readerContext.pdfSourceOffset(mapping, hit.start + hit.value.length - 1) + 1;
    // Runs have monotonically increasing boundaries; seek to the first
    // possible overlap instead of filtering every text node for each hit.
    let low = 0, high = runs.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if ((/** @type {{node: Text; start: number; end: number}} */ (runs[middle])).end <= start) low = middle + 1;
      else high = middle;
    }
    const parts = [];
    for (let index = low; index < runs.length; index++) {
      const run = /** @type {{node: Text; start: number; end: number}} */ (runs[index]);
      if (run.start >= end) break;
      parts.push({ node: run.node, start: Math.max(start, run.start) - run.start,
        end: Math.min(end, run.end) - run.start });
    }
    return readerContext.highlightTextParts(parts)[0];
  }

  /** @param {import('../../../typings/reader-pdf-text-runtime-strict').Shell | null} shell @param {string} [query] @param {{start: number, value: string}} [selected] */
  function highlightPdfText(shell, query = readerContext.searchState.query, selected) {
    if (!canHighlightPdfText(shell, query, selected)) return;
    const pageShell = /** @type {import('../../../typings/reader-pdf-text-runtime-strict').Shell} */ (shell);
    const layer = pageShell.querySelector(".reader-pdf-text");
    if (!layer || layer.querySelector("mark.full-search-highlight")) return;
    const { raw, runs } = collectPdfTextRuns(layer), mapping = readerContext.pdfSearchText(raw);
    let target;
    for (const hit of collectPdfHighlightHits(mapping, query, selected).reverse())
      target = highlightPdfTextHit(mapping, runs, hit);
    return target;
  }

  return {
    pdfOcrSource,
    v3ResourceUrl,
    createPdfV3Repository,
    readPdfOcrJson,
    loadPdfOcrManifest,
    loadPdfOcrPage,
    estimatePdfTextContentBytes,
    cachePdfTextContent,
    cachedPdfTextContent,
    loadPdfTextContent,
    estimatePdfOcrPageBytes,
    cachePdfOcrPage,
    cachedPdfOcrPage,
    renderPdfOcrText,
    renderPdfText,
    highlightPdfText
  };
}
