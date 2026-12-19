/** @typedef {{ shell: import('../../../typings/reader-pdf-scheduler-strict').PdfShell,
 *   canvas: HTMLCanvasElement | null, image: HTMLImageElement | null }} PdfSurfaceEntry */
/** @typedef {{ pixels: number, budget: number, canvases: number, canvasLimit: number, images: number }} PdfRetentionState */
const PDF_PAGE_MODES = ["pdf", "pdf-pages", "image-pages"];
const PDF_SLOW_CONNECTIONS = ["slow-2g", "2g"];
const PDF_PREFETCH_MAX_PAGES = new Map([["slow-2g", 8], ["2g", 8], ["3g", 16]]);
/** @returns {{effectiveType?: string, saveData?: boolean}} */
function pdfConnection() {
  return /** @type {Navigator & {connection?: {effectiveType?: string, saveData?: boolean}}} */ (navigator).connection || {};
}
/** @param {import('../../../typings/reader-pdf-scheduler-strict').SchedulerContext} readerContext */
export function createReaderPdfScheduler(readerContext) {
  let pdfVisibleReconcileFrame = 0;
  /** @typedef {import('../../../typings/reader-pdf-scheduler-strict').PdfShell} PdfShell */
  /** @type {HTMLCollectionOf<PdfShell> | undefined} */
  let reconciliationPages;
  // Ordinary image-page downloads use a pool separate from canvas renders.
  const PDF_PREVIEW_SLOTS = 2;
  /** @type {Map<import('../../../typings/reader-pdf-scheduler-strict').PdfShell | null, { shell: import('../../../typings/reader-pdf-scheduler-strict').PdfShell | null, cancel(): void }>} */
  const pdfPreviewActive = new Map();
  /** @type {import('../../../typings/reader-pdf-scheduler-strict').PreviewWaiter[]} */
  const pdfPreviewWaiters = [];

  function pdfManifestPrefetchConcurrency() {
    if (["slow-2g", "2g", "3g"].includes(/** @type {string} */ (pdfConnection().effectiveType))) return 1;
    return matchMedia("(max-width: 700px)").matches ? 2 : readerContext.PDF_MANIFEST_PREFETCH_CONCURRENCY;
  }

  function pdfManifestPrefetchMaxPages() {
    const fixed = PDF_PREFETCH_MAX_PAGES.get(/** @type {string} */ (pdfConnection().effectiveType));
    if (fixed) return fixed;
    return matchMedia("(max-width: 700px)").matches ? 24 : readerContext.PDF_MANIFEST_PREFETCH_MAX_PAGES;
  }

  function canPrefetchPdfImages() {
    const connection = pdfConnection();
    // Detached <img> prefetches bypass byte verification. AVIF is loaded only
    // through the bounded page renderer (including its nearby-page queue).
    return [readerContext.pdfPageManifest?.codec !== "avif", !connection.saveData,
      !PDF_SLOW_CONNECTIONS.includes(/** @type {string} */ (connection.effectiveType))].every(Boolean);
  }

  /** @param {import('../../../typings/reader-pdf-scheduler-strict').PrefetchRecord | null} record */
  function cancelPdfManifestPrefetch(record) {
    if (!record) return;
    readerContext.pdfManifestPrefetchActive.delete(record);
    clearTimeout(record.timeout);
    if (readerContext.pdfManifestPrefetches.get(record.url) === record) readerContext.pdfManifestPrefetches.delete(record.url);
    record.image.onload = record.image.onerror = null;
    record.image.removeAttribute("src");
  }

  function stopPdfManifestPrefetch() {
    clearTimeout(readerContext.pdfManifestPrefetchTimer);
    readerContext.pdfManifestPrefetchTimer = 0;
    for (const record of [...readerContext.pdfManifestPrefetchActive]) cancelPdfManifestPrefetch(record);
  }

  function trimPdfManifestPrefetches() {
    const records = readerContext.pdfManifestPrefetches;
    if (!records.size) return;
    let pixels = null, budget = null;
    for (const record of records.values()) {
      if (readerContext.pdfManifestPrefetchActive.has(record)) continue;
      // The count limit can free slots before any pixel scan. Evicting a
      // detached image then changes only its own contribution to the total.
      if (records.size <= readerContext.PDF_MANIFEST_PREFETCH_LIMIT) {
        pixels ??= readerContext.pdfRetainedPixels();
        budget ??= readerContext.pdfPixelBudget();
        if (pixels <= budget) return;
      }
      if (pixels !== null) pixels -= readerContext.pdfSurfacePixels(record.image);
      records.delete(record.url);
      record.image.onload = record.image.onerror = null;
      record.image.removeAttribute("src");
    }
  }

  function pdfPixelBudget() {
    const lowMemory = Number(navigator.deviceMemory) > 0 && Number(navigator.deviceMemory) <= 2;
    return (lowMemory ? 32 : matchMedia("(max-width: 700px)").matches ? 48 : 96) * 1024 * 1024 / 4;
  }

  /** @param {HTMLCanvasElement | HTMLImageElement | null} surface */
  function pdfSurfacePixels(surface) {
    const canvas = /** @type {HTMLCanvasElement} */ (surface);
    const image = /** @type {HTMLImageElement | null} */ (surface);
    return surface?.tagName === "CANVAS" ? canvas.width * canvas.height :
      (image?.naturalWidth || 0) * (image?.naturalHeight || 0);
  }

  function pdfRetainedPixels() {
    let pixels = 0;
    for (const surface of /** @type {NodeListOf<HTMLCanvasElement | HTMLImageElement>} */ (readerContext.content.querySelectorAll(".reader-page > canvas, .reader-page > img")))
      pixels += readerContext.pdfSurfacePixels(surface);
    for (const record of readerContext.pdfManifestPrefetches.values()) pixels += readerContext.pdfSurfacePixels(record.image);
    return pixels;
  }

  /** @returns {{ surfaces: PdfSurfaceEntry[], canvases: number, images: number }} */
  function collectPdfRenderedSurfaces() {
    const shells = /** @type {NodeListOf<import('../../../typings/reader-pdf-scheduler-strict').PdfShell>} */ (readerContext.content.querySelectorAll('.reader-page[data-render-state="rendered"]'));
    let canvases = 0, images = 0;
    const surfaces = Array.from(shells, shell => {
      const canvas = /** @type {HTMLCanvasElement | null} */ (shell.querySelector("canvas.ready"));
      const image = /** @type {HTMLImageElement | null} */ (shell.querySelector("img.ready"));
      canvases += Number(!!canvas);
      images += Number(!!image);
      return { shell, canvas, image };
    });
    return { surfaces, canvases, images };
  }

  /** @param {number} pixels @param {number} budget @param {number} canvases
   * @param {number} canvasLimit @param {number} images */
  function isWithinPdfRetentionLimits(pixels, budget, canvases, canvasLimit, images) {
    return pixels <= budget && canvases <= canvasLimit && images <= 25;
  }

  /** @param {HTMLCanvasElement | null} canvas @param {HTMLImageElement | null} image
   * @param {PdfRetentionState} state */
  function isWithinPdfSurfaceLimits(canvas, image, state) {
    return state.pixels <= state.budget &&
      !(canvas && state.canvases > state.canvasLimit) &&
      !(image && state.images > 25);
  }

  /** @param {PdfSurfaceEntry[]} surfaces @param {number} retentionPage */
  function sortPdfSurfacesForEviction(surfaces, retentionPage) {
    /** @param {import('../../../typings/reader-pdf-scheduler-strict').PdfShell} shell */
    const distance = shell => {
      const delta = Number(shell.dataset.page) - retentionPage;
      return Math.abs(delta) * (delta * readerContext.pdfScrollDirection < 0 ? 2 : 1);
    };
    surfaces.sort((a, b) => distance(b.shell) - distance(a.shell) ||
      Number(a.shell.dataset.renderUsedAt || 0) - Number(b.shell.dataset.renderUsedAt || 0));
  }

  /** @param {import('../../../typings/reader-pdf-scheduler-strict').PdfShell} shell
   * @param {import('../../../typings/reader-pdf-scheduler-strict').PdfShell | null | undefined} protectedShell */
  function isProtectedPdfDemand(shell, protectedShell) {
    return shell === protectedShell || readerContext.isPdfPageVisible(shell) || readerContext.pdfSelectionIntersects(shell);
  }

  /** @param {import('../../../typings/reader-pdf-scheduler-strict').PdfShell} shell
   * @param {import('../../../typings/reader-pdf-scheduler-strict').PdfShell | null | undefined} protectedShell
   * @param {number} retentionPage */
  function isProtectedPdfSurface(shell, protectedShell, retentionPage) {
    return isProtectedPdfDemand(shell, protectedShell) || Number(shell.dataset.page) === retentionPage ||
      Boolean(shell.querySelector('.full-search-highlight, .reader-text-hit-box'));
  }

  /** @param {PdfSurfaceEntry} entry @param {PdfRetentionState} state */
  function evictPdfSurface(entry, state) {
    const { shell, canvas, image } = entry;
    shell._textEpoch = (shell._textEpoch || 0) + 1;
    if (canvas) {
      state.pixels -= readerContext.pdfSurfacePixels(canvas);
      canvas.width = canvas.height = 0;
      canvas.classList.remove("ready");
      state.canvases--;
    }
    if (image) {
      state.pixels -= readerContext.pdfSurfacePixels(image);
      // Completion schedules nearby pages again. Remember this viewing state
      // so a page discarded for memory cannot immediately download itself in
      // that same speculative pass. Visible/explicit demand always wins.
      shell._pdfImageEvictedAt = {
        page: readerContext.documentState.page, zoom: readerContext.documentState.zoom,
        direction: readerContext.pdfScrollDirection, budget: state.budget,
        width: readerContext.viewport.clientWidth, height: readerContext.viewport.clientHeight
      };
      image.removeAttribute("src");
      image.remove();
      state.images--;
    }
    shell.querySelector(".reader-pdf-text")?.replaceChildren();
    shell._bookmarkTextItems = [];
    delete shell._pdfTextPage;
    clearTimeout(shell._pdfTextTimer);
    shell._pdfTextTimer = 0;
    shell._pdfTextPending = false;
    shell.dataset.textReady = "0";
    delete shell.dataset.nativeTextFallback;
    shell.dataset.renderState = "idle";
    const pageState = shell.querySelector(".reader-page-state");
    if (pageState) readerContext.setPdfPageLoadingState(pageState, shell.dataset.page);
  }

  /** @param {import('../../../typings/reader-pdf-scheduler-strict').PdfShell | null} [protectedShell] @param {number} [incomingPixels] */
  function trimPdfSurfaces(protectedShell, incomingPixels = 0) {
    readerContext.trimPdfManifestPrefetches();
    const { surfaces, canvases, images } = collectPdfRenderedSurfaces();
    const canvasLimit = 11 - 4 * Number(matchMedia("(max-width: 700px)").matches);
    // The target canvas may already have a backing store that resizing replaces.
    // Account for the larger of its current and incoming allocations, not both.
    const currentCanvas = protectedShell?.querySelector("canvas");
    const currentPixels = currentCanvas ? readerContext.pdfSurfacePixels(currentCanvas) : 0;
    const pixels = readerContext.pdfRetainedPixels() + Math.max(0, incomingPixels - currentPixels);
    const budget = readerContext.pdfPixelBudget();
    if (isWithinPdfRetentionLimits(pixels, budget, canvases, canvasLimit, images)) {
      readerContext.domSearch.pruneMarks();
      return;
    }
    const retentionPage = Number(readerContext.pageAtMarker()?.dataset.page) || readerContext.documentState.page;
    sortPdfSurfacesForEviction(surfaces, retentionPage);
    const state = { pixels, budget, canvases, canvasLimit, images };
    for (const entry of surfaces) {
      if (isWithinPdfSurfaceLimits(entry.canvas, entry.image, state)) continue;
      if (isProtectedPdfSurface(entry.shell, protectedShell, retentionPage)) continue;
      evictPdfSurface(entry, state);
    }
    readerContext.domSearch.pruneMarks();
  }

  function clearPdfManifestPrefetches() {
    readerContext.stopPdfManifestPrefetch();
    readerContext.pdfManifestPrefetchNext = 0;
    readerContext.pdfManifestPrefetchOrigin = 0;
    readerContext.pdfManifestPrefetchCount = 0;
    readerContext.pdfManifestPrefetchWrapped = false;
    readerContext.pdfManifestShells.length = 0;
    for (const { image } of readerContext.pdfManifestPrefetches.values()) {
      image.onload = image.onerror = null;
      image.removeAttribute("src");
    }
    readerContext.pdfManifestPrefetches.clear();
  }

  /** @param {string} target */
  function takePdfManifestPrefetch(target) {
    const record = readerContext.pdfManifestPrefetches.get(target);
    if (!record) return null;
    readerContext.pdfManifestPrefetches.delete(target);
    readerContext.pdfManifestPrefetchActive.delete(record);
    clearTimeout(record.timeout);
    record.image.onload = record.image.onerror = null;
    return record.image;
  }

  function pdfManifestPrefetchPaused() {
    return [readerContext.readerAbortController.signal.aborted, document.hidden, !navigator.onLine,
      readerContext.pdfManifestPrefetchActive.size >= pdfManifestPrefetchConcurrency(),
      readerContext.pdfManifestPrefetchCount >= pdfManifestPrefetchMaxPages(),
      (readerContext.pdfActiveRenders + pdfPreviewActive.size > 0) &&
        Boolean(readerContext.content.querySelector('.reader-page[data-render-visible="1"][data-render-state="rendering"]'))].some(Boolean);
  }

  /** @param {string} url */
  function startPdfManifestPrefetch(url) {
    const image = new Image();
    const record = { image, url, timeout: 0 };
    image.decoding = "async";
    image.fetchPriority = "low";
    /** @param {boolean} failed */
    const finish = (failed) => {
      if (!readerContext.pdfManifestPrefetchActive.has(record)) return;
      readerContext.pdfManifestPrefetchActive.delete(record);
      clearTimeout(record.timeout);
      image.onload = image.onerror = null;
      if (failed) {
        readerContext.pdfManifestPrefetches.delete(url);
        image.removeAttribute("src");
      }
      readerContext.trimPdfManifestPrefetches();
      readerContext.queuePdfManifestPrefetch();
    };
    image.onload = () => finish(false);
    image.onerror = () => finish(true);
    readerContext.pdfManifestPrefetches.set(url, record);
    readerContext.pdfManifestPrefetchActive.add(record);
    readerContext.pdfManifestPrefetchCount++;
    record.timeout = setTimeout(() => finish(true), 15000);
    image.src = url;
    readerContext.trimPdfManifestPrefetches();
  }

  function fillPdfManifestPrefetchQueue() {
    while (readerContext.pdfManifestPrefetchActive.size < pdfManifestPrefetchConcurrency()) {
      if (readerContext.pdfManifestPrefetchCount >= pdfManifestPrefetchMaxPages()) return;
      if (readerContext.pdfManifestPrefetchWrapped && readerContext.pdfManifestPrefetchNext >= readerContext.pdfManifestPrefetchOrigin) return;
      if (readerContext.pdfManifestPrefetchNext > readerContext.documentState.pageCount) {
        readerContext.pdfManifestPrefetchNext = 1;
        readerContext.pdfManifestPrefetchWrapped = true;
      }
      const next = readerContext.pdfManifestPrefetchNext++;
      const shell = readerContext.pdfManifestShells[next];
      if (shell && /** @type {(string | undefined)[]} */ (["rendering", "rendered"]).includes(shell.dataset.renderState)) continue;
      const url = /** @type {{ pageUrl(page: number): string }} */ (readerContext.pdfPageManifest).pageUrl(next);
      if (readerContext.pdfManifestPrefetches.has(url)) continue;
      startPdfManifestPrefetch(url);
    }
  }

  function runPdfManifestPrefetch() {
    readerContext.pdfManifestPrefetchTimer = 0;
    if (pdfManifestPrefetchPaused()) return;
    fillPdfManifestPrefetchQueue();
  }

  function queuePdfManifestPrefetch(delay = 250) {
    if ([readerContext.readerAbortController.signal.aborted, !readerContext.pdfManifestPrefetchOrigin,
      !canPrefetchPdfImages()].some(Boolean)) return;
    clearTimeout(readerContext.pdfManifestPrefetchTimer);
    readerContext.pdfManifestPrefetchTimer = setTimeout(runPdfManifestPrefetch, delay);
  }

  /** @param {string} target */
  function prioritizePdfManifestPrefetch(target) {
    for (const record of [...readerContext.pdfManifestPrefetchActive]) {
      if (record.url !== target) cancelPdfManifestPrefetch(record);
    }
    const record = readerContext.pdfManifestPrefetches.get(target);
    if (record && readerContext.pdfManifestPrefetchActive.has(record)) record.image.fetchPriority = "high";
  }

  /** @param {number} page */
  function schedulePdfManifestPrefetch(page) {
    if ([readerContext.capability.mode !== "image-pages", !readerContext.pdfPageManifest].some(Boolean)) return;
    const origin = Math.max(1, Math.min(readerContext.documentState.pageCount + 1, page + 1));
    if ([readerContext.pdfManifestPrefetchOrigin === origin, Boolean(readerContext.pdfManifestPrefetchNext)].every(Boolean)) {
      if (![readerContext.pdfManifestPrefetchActive.size, readerContext.pdfManifestPrefetchTimer].some(Boolean)) readerContext.queuePdfManifestPrefetch();
      return;
    }
    readerContext.stopPdfManifestPrefetch();
    readerContext.pdfManifestPrefetchOrigin = readerContext.pdfManifestPrefetchNext = origin;
    readerContext.pdfManifestPrefetchWrapped = false;
    readerContext.queuePdfManifestPrefetch();
  }

  /** @param {import('../../../typings/reader-pdf-scheduler-strict').PdfShell | null} [protectedShell] */
  function trimPdfManifestImages(protectedShell) {
    readerContext.trimPdfSurfaces(protectedShell);
  }

  /** @param {import('../../../typings/reader-pdf-scheduler-strict').PdfShell | null} [protectedShell] */
  function cancelSpeculativePdfRenders(protectedShell) {
    for (const shell of /** @type {NodeListOf<import('../../../typings/reader-pdf-scheduler-strict').PdfShell>} */ (readerContext.content.querySelectorAll('.reader-page'))) {
      if ([shell.dataset.renderState !== "rendering", !shell._pdfRenderOwnsSlot, !shell._renderStarted].every(Boolean)) continue;
      if (isProtectedPdfDemand(shell, protectedShell)) continue;
      shell._pdfRenderCancelled = true;
      shell._pdfRenderNeedsRequeue = true;
      shell._renderCancel?.();
    }
  }

  /** @param {import('../../../typings/reader-pdf-scheduler-strict').PdfShell} shell */
  function promotePdfRenderWaiter(shell) {
    for (const waiter of readerContext.pdfRenderWaiters) {
      if (waiter.shell === shell) waiter.priority = Math.max(waiter.priority, readerContext.pdfPagePriority(shell));
    }
    for (const waiter of pdfPreviewWaiters) {
      if (waiter.shell !== shell) continue;
      waiter.priority = Math.max(waiter.priority, readerContext.pdfPagePriority(shell));
      preemptPdfPreview(waiter.priority, shell);
    }
  }

  // Index of the waiter to admit next: live priority first, then the nearest
  // page, with pages behind the scroll direction counted at twice the distance.
  /** @param {import('../../../typings/reader-pdf-scheduler-strict').PreviewWaiter} waiter @param {DOMRect} bounds */
  function pdfWaiterDistance(waiter, bounds) {
    const rect = waiter.shell?.getBoundingClientRect();
    if (!rect) return Infinity;
    const gap = Math.max(bounds.top - rect.bottom, rect.top - bounds.bottom, 0);
    const behind = readerContext.pdfScrollDirection < 0 ? rect.top >= bounds.bottom : rect.bottom <= bounds.top;
    return gap * (behind ? 2 : 1);
  }

  /** @param {import('../../../typings/reader-pdf-scheduler-strict').PreviewWaiter[]} waiters */
  function nextPdfWaiterIndex(waiters) {
    let index = -1, best = -1, nearest = Infinity;
    const bounds = readerContext.viewport.getBoundingClientRect();
    for (let i = 0; i < waiters.length; i++) {
      const waiter = waiters[i];
      if (!waiter) continue;
      const value = waiter.shell ? readerContext.pdfPagePriority(waiter.shell) : waiter.priority;
      const distance = pdfWaiterDistance(waiter, bounds);
      if (value > best || (value === best && distance < nearest)) {
        best = value; nearest = distance; index = i;
      }
    }
    return Math.max(0, index);
  }

  // Visible demand must not wait behind speculative image downloads: cancel
  // the least useful offscreen holder; its page is requeued if it is needed.
  /** @param {number} priority @param {import('../../../typings/reader-pdf-scheduler-strict').PdfShell | null} shell */
  function preemptPdfPreview(priority, shell) {
    if (priority < 2 || pdfPreviewActive.size < PDF_PREVIEW_SLOTS) return false;
    let victim = null, lowest = Infinity;
    for (const [holder, entry] of pdfPreviewActive) {
      if (!holder || holder === shell) continue;
      if ([readerContext.isPdfPageVisible(holder), readerContext.pdfSelectionIntersects(holder)].some(Boolean)) continue;
      const value = readerContext.pdfPagePriority(holder);
      if (value < lowest) { lowest = value; victim = entry; }
    }
    if (!victim || lowest >= 2) return false;
    const victimShell = /** @type {import('../../../typings/reader-pdf-scheduler-strict').PdfShell} */ (victim.shell);
    victimShell._pdfRenderCancelled = true;
    victimShell._pdfRenderNeedsRequeue = true;
    victim.cancel();
    return true;
  }

  /** @param {boolean | number} [priority] @param {import('../../../typings/reader-pdf-scheduler-strict').PdfShell | null} [shell] @param {AbortSignal | null} [signal] */
  function acquirePdfPreviewSlot(priority = false, shell = null, signal = null) {
    if ([readerContext.readerAbortController.signal.aborted, signal?.aborted].some(Boolean))
      return Promise.reject(readerContext.readerAbortError());
    priority = readerContext.normalizePdfPriority(priority);
    const admit = () => {
      pdfPreviewActive.set(shell, { shell, cancel: () => shell?._renderCancel?.() });
    };
    if (pdfPreviewActive.size < PDF_PREVIEW_SLOTS && !pdfPreviewWaiters.length) {
      admit();
      return Promise.resolve();
    }
    return /** @type {Promise<void>} */ (new Promise((resolve, reject) => {
      const lifetime = signal ? AbortSignal.any([signal, readerContext.readerAbortController.signal])
        : readerContext.readerAbortController.signal;
      const waiter = {
        shell, priority,
        resolve: () => { lifetime.removeEventListener("abort", abort); admit(); resolve(); }
      };
      function abort() {
        const index = pdfPreviewWaiters.indexOf(waiter);
        if (index >= 0) pdfPreviewWaiters.splice(index, 1);
        reject(readerContext.readerAbortError());
        drainPdfPreviewWaiters();
      }
      lifetime.addEventListener("abort", abort, { once: true });
      pdfPreviewWaiters.push(waiter);
      if (!preemptPdfPreview(priority, shell)) drainPdfPreviewWaiters();
    }));
  }

  function drainPdfPreviewWaiters() {
    // Disposal rejects each waiter through its own abort listener.
    if (readerContext.readerAbortController.signal.aborted) return;
    while (pdfPreviewActive.size < PDF_PREVIEW_SLOTS && pdfPreviewWaiters.length)
      pdfPreviewWaiters.splice(nextPdfWaiterIndex(pdfPreviewWaiters), 1)[0]?.resolve();
  }

  /** @param {import('../../../typings/reader-pdf-scheduler-strict').PdfShell | null} shell */
  function releasePdfPreviewSlot(shell) {
    pdfPreviewActive.delete(shell);
    drainPdfPreviewWaiters();
    scheduleVisiblePdfRenderReconciliation();
  }

  /** @param {boolean | number} [priority] @param {import('../../../typings/reader-pdf-scheduler-strict').PdfShell | null} [shell] @param {AbortSignal | null} [signal] */
  function acquirePdfRenderSlot(priority = false, shell = null, signal = null) {
    if ([readerContext.readerAbortController.signal.aborted, signal?.aborted].some(Boolean))
      return Promise.reject(readerContext.readerAbortError());
    const limit = matchMedia("(max-width: 700px)").matches ? 1 : 2;
    if (readerContext.pdfActiveRenders < limit) {
      readerContext.pdfActiveRenders++;
      return Promise.resolve();
    }
    return /** @type {Promise<void>} */ (new Promise((resolve, reject) => {
      let settled = false;
      const settle = () => {
        if (settled) return false;
        settled = true;
        signal?.removeEventListener("abort", abort);
        return true;
      };
      const remove = () => {
        const index = readerContext.pdfRenderWaiters.indexOf(waiter);
        if (index >= 0) readerContext.pdfRenderWaiters.splice(index, 1);
        signal?.removeEventListener("abort", abort);
      };
      const abort = () => {
        if (!settle()) return;
        remove();
        reject(readerContext.readerAbortError());
      };
      priority = readerContext.normalizePdfPriority(priority);
      const waiter = {
        shell,
        priority,
        resolve: () => {
          if (!settle()) return;
          readerContext.pdfActiveRenders++;
          resolve();
        },
        reject: (/** @type {unknown} */ error) => {
          if (!settle()) return;
          reject(error);
        }
      };
      signal?.addEventListener("abort", abort, { once: true });
      const index = readerContext.pdfRenderWaiters.findIndex((item) => item.priority < /** @type {number} */ (priority));
      if (index < 0) readerContext.pdfRenderWaiters.push(waiter);
      else readerContext.pdfRenderWaiters.splice(index, 0, waiter);
    }));
  }

  function releasePdfRenderSlot() {
    readerContext.pdfActiveRenders = Math.max(0, readerContext.pdfActiveRenders - 1);
    if (readerContext.readerAbortController.signal.aborted) return;
    const waiter = readerContext.pdfRenderWaiters.splice(nextPdfWaiterIndex(readerContext.pdfRenderWaiters), 1)[0];
    if (waiter) waiter.resolve();
    scheduleVisiblePdfRenderReconciliation();
  }

  /** @param {boolean} [priority] @param {import('../../../typings/reader-pdf-scheduler-strict').TextRequest | null} [request] @returns {Promise<boolean>} */
  function acquirePdfTextSlot(priority = false, request = null) {
    if (readerContext.readerAbortController.signal.aborted) return Promise.reject(readerContext.readerAbortError());
    return new Promise((resolve, reject) => {
      readerContext.pdfTextWaiters.push({ priority, request, resolve, reject });
      readerContext.drainPdfTextWaiters();
    });
  }

  /** @param {import('../../../typings/reader-pdf-scheduler-strict').TextRequest} request */
  function isStalePdfTextRequest(request) {
    return !request.demanded &&
      (request.generation === null || !readerContext.isReaderGenerationCurrent("search", request.generation));
  }

  function retireStalePdfTextPromises() {
    // Remove ownership before aborting so a new generation cannot join a
    // retiring DjVu extraction, even during synchronous abort listeners.
    for (const [page, task] of readerContext.pdfTextContentPromises) {
      const request = task.request;
      if (request.controller && isStalePdfTextRequest(request)) {
        readerContext.pdfTextContentPromises.delete(page);
        request.controller.abort(readerContext.readerAbortError());
      }
    }
  }

  function rejectStalePdfTextWaiters() {
    for (let index = readerContext.pdfTextWaiters.length - 1; index >= 0; index--) {
      const request = readerContext.pdfTextWaiters[index]?.request;
      if (request && isStalePdfTextRequest(request)) {
        if (readerContext.pdfTextContentPromises.get(request.page)?.request === request)
          readerContext.pdfTextContentPromises.delete(request.page);
        readerContext.pdfTextWaiters.splice(index, 1)[0]?.reject(readerContext.readerAbortError());
      }
    }
  }

  /** @param {number} limit */
  function admitPdfTextWaiters(limit) {
    while (readerContext.pdfActiveTextLoads < limit) {
      let index = readerContext.pdfTextWaiters.findIndex(waiter => waiter.priority || waiter.request?.demanded);
      if (index < 0) index = readerContext.pdfTextWaiters.findIndex(waiter =>
        !waiter.request || readerContext.pdfActiveSearchTextLoads < limit - 1);
      if (index < 0) return;
      const waiter = readerContext.pdfTextWaiters.splice(index, 1)[0];
      if (!waiter) return;
      const background = !!waiter.request && !waiter.request.demanded;
      readerContext.pdfActiveTextLoads++;
      if (background) readerContext.pdfActiveSearchTextLoads++;
      waiter.resolve(background);
    }
  }

  function drainPdfTextWaiters() {
    if (readerContext.readerAbortController.signal.aborted) return;
    const limit = matchMedia("(max-width: 700px)").matches ? 2 : 3;
    retireStalePdfTextPromises();
    rejectStalePdfTextWaiters();
    admitPdfTextWaiters(limit);
  }

  function releasePdfTextSlot(background = false) {
    readerContext.pdfActiveTextLoads = Math.max(0, readerContext.pdfActiveTextLoads - 1);
    if (background) readerContext.pdfActiveSearchTextLoads = Math.max(0, readerContext.pdfActiveSearchTextLoads - 1);
    readerContext.drainPdfTextWaiters();
  }

  /** @param {import('../../../typings/reader-pdf-scheduler-strict').PdfShell | null} [protectedShell] */
  function trimPdfCanvases(protectedShell) {
    readerContext.trimPdfSurfaces(protectedShell);
  }

  function rerenderVisiblePdfPages() {
    readerContext.nextReaderGeneration("pdf");
    const shells = [.../** @type {NodeListOf<import('../../../typings/reader-pdf-scheduler-strict').PdfShell>} */ (readerContext.content.querySelectorAll(".reader-page"))].filter(shell => {
      const rect = shell.getBoundingClientRect();
      return rect.bottom >= -1200 && rect.top <= innerHeight + 1200;
    });
    const marker = readerContext.pageAtMarker();
    const ranked = shells.map(shell => ({ shell, priority: shell === marker ? 4 : readerContext.pdfPagePriority(shell) }));
    ranked.sort((a, b) => b.priority - a.priority);
    for (const { shell } of ranked) {
      if (shell._renderPromise) shell.dataset.pendingRerender = "1";
      else readerContext.renderPdfInBackground(shell, true);
    }
  }

  function refreshNearbyPdfPages() {
    if ([!readerContext.documentState.restorationReady, !PDF_PAGE_MODES.includes(/** @type {string} */ (readerContext.capability.mode))].some(Boolean)) return;
    const page = readerContext.documentState.page;
    for (const offset of [0, 1, 2, 3, -1]) {
      const candidate = page + offset * readerContext.pdfScrollDirection;
      const shell = /** @type {import('../../../typings/reader-pdf-scheduler-strict').PdfShell | null} */ (readerContext.content.querySelector(`.reader-page[data-page="${candidate}"]`));
      if (shell && shell.dataset.renderState !== "rendered") readerContext.renderPdfInBackground(shell);
    }
  }

  /** @param {HTMLCollectionOf<PdfShell>} pages @param {number} top */
  function firstPageBelowTop(pages, top) {
    let low = 0, high = pages.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      const shell = pages.item(middle);
      if (shell && shell.getBoundingClientRect().bottom > top) high = middle;
      else low = middle + 1;
    }
    return low;
  }

  /** @param {import('../../../typings/reader-pdf-scheduler-strict').PdfShell} shell @param {boolean} force */
  function reconcileVisiblePdfShell(shell, force) {
    if (shell.dataset.renderState === "rendered" || shell._backgroundRender || shell.dataset.renderFailed === "1") return;
    if (!force && !shell._pdfRenderNeedsRequeue) return;
    delete shell._pdfRenderNeedsRequeue;
    readerContext.renderPdfInBackground(shell, false, readerContext.pdfPagePriority(shell))?.catch?.(() => {});
  }

  /** @param {boolean} force */
  function reconcileVisiblePdfRenders(force) {
    // Page shells are in vertical document order, including partially mounted
    // chunks. The live collection follows replacement and window movement.
    const pages = reconciliationPages ??= /** @type {HTMLCollectionOf<PdfShell>} */ (
      readerContext.content.getElementsByClassName("reader-page"));
    if (!pages.length) return;
    const view = readerContext.viewport.getBoundingClientRect();
    for (let i = firstPageBelowTop(pages, view.top); i < pages.length; i++) {
      const shell = pages.item(i);
      if (!shell) break;
      if (shell.getBoundingClientRect().top >= view.bottom) break;
      reconcileVisiblePdfShell(shell, force);
    }
  }

  function scheduleVisiblePdfRenderReconciliation(force = false) {
    if ([!PDF_PAGE_MODES.includes(/** @type {string} */ (readerContext.capability?.mode)), pdfVisibleReconcileFrame,
      readerContext.readerAbortController.signal.aborted,
      typeof readerContext.content?.getElementsByClassName !== "function"].some(Boolean)) return;
    const enqueue = typeof requestAnimationFrame === "function"
      ? requestAnimationFrame
      : (/** @type {FrameRequestCallback} */ callback) => setTimeout(callback, 0);
    pdfVisibleReconcileFrame = enqueue(() => {
      pdfVisibleReconcileFrame = 0;
      if (!readerContext.readerAbortController.signal.aborted) reconcileVisiblePdfRenders(force);
    });
  }

  return {
    stopPdfManifestPrefetch,
    trimPdfManifestPrefetches,
    pdfPixelBudget,
    pdfSurfacePixels,
    pdfRetainedPixels,
    trimPdfSurfaces,
    clearPdfManifestPrefetches,
    takePdfManifestPrefetch,
    queuePdfManifestPrefetch,
    prioritizePdfManifestPrefetch,
    schedulePdfManifestPrefetch,
    trimPdfManifestImages,
    cancelSpeculativePdfRenders,
    promotePdfRenderWaiter,
    acquirePdfRenderSlot,
    releasePdfRenderSlot,
    acquirePdfPreviewSlot,
    releasePdfPreviewSlot,
    acquirePdfTextSlot,
    drainPdfTextWaiters,
    releasePdfTextSlot,
    trimPdfCanvases,
    rerenderVisiblePdfPages,
    refreshNearbyPdfPages,
    scheduleVisiblePdfRenderReconciliation
  };
}
