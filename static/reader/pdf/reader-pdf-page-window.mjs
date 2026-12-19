import { pdfTextRunCaret } from "./reader-pdf-text.js";

const LEGACY_API_ORIGIN = "https://voiceofml-search.hf.space";
/** @returns {string} */
function apiOrigin() {
  const host = /** @type {typeof globalThis & {VoiceOfMLReaderResources?: {apiOrigin?: () => string}}} */ (globalThis);
  const worker = typeof self !== "undefined"
    ? /** @type {{VoiceOfMLReaderResources?: {apiOrigin?: () => string}}} */ (self) : null;
  const resources = host.VoiceOfMLReaderResources || worker?.VoiceOfMLReaderResources;
  if (resources && typeof resources.apiOrigin === "function") {
    try {
      const parsed = new URL(resources.apiOrigin());
      if (parsed.protocol === "http:" || parsed.protocol === "https:") return parsed.origin;
    } catch (_) {}
  }
  return LEGACY_API_ORIGIN;
}


/** @param {import('../../../typings/reader-page-window-strict').PageWindowContext} readerContext */
export function createReaderPdfPageWindow(readerContext) {
  /** @param {number} page @param {string} target */
  function startOpeningImage(page, target) {
    const url = new URL(target, location.href).href;
    if (readerContext.pdfFirstPagePreload?.src === url) return;
    readerContext.pdfFirstPagePreload?.removeAttribute("src");
    const image = readerContext.pdfFirstPagePreload = new Image();
    readerContext.pdfFirstPagePreloadPage = page;
    image.alt = `第 ${page} 页`;
    image.decoding = "async";
    image.fetchPriority = "high";
    image.src = url;
  }

  function pdfManifestSource() {
    const origin = apiOrigin();
    if (String(readerContext.sourceUrl).includes("reading-manifest.json"))
      return VoiceOfMLReader.pdfPageSource(readerContext.sourceUrl, location.href, origin, "reading-manifest.json");
    return readerContext.capability.mode === "image-pages"
      ? VoiceOfMLReader.imagePageSource(readerContext.sourceUrl, location.href, origin)
      : VoiceOfMLReader.pdfPageSource(readerContext.sourceUrl, location.href, origin);
  }

  /** @param {number} page */
  function pdfPageEntry(page) {
    if (!readerContext.pdfPageManifest || page < 1 || page > readerContext.pdfPageManifest.pageCount) return null;
    return { page };
  }

  // Geometry state is shared by direct PDF and ordinary image-page formats.
  let pdfPagesBook = { seedRatio: 0 };

  /** @typedef {import('../../../typings/reader-page-window-strict').PdfOutlineItem} OutlineItem */
  /** @typedef {import('../../../typings/reader-page-window-strict').PdfOutlineDocument} PdfOutlineDocument */
  /** @typedef {import('../../../typings/reader-page-window-strict').DjvuOutlineDocument} DjvuOutlineDocument */

  /** @param {number} index @param {PdfOutlineDocument | DjvuOutlineDocument} pdf */
  function outlinePageNumber(index, pdf) {
    return Number.isSafeInteger(index) && index >= 0 && index < pdf.numPages ? index + 1 : null;
  }

  /** @param {OutlineItem} item @param {PdfOutlineDocument | DjvuOutlineDocument} pdf @param {boolean} isDjvu */
  async function resolveOutlinePage(item, pdf, isDjvu) {
    try {
      const destination = typeof item.dest === "string" ? await pdf.getDestination?.(item.dest) : item.dest;
      readerContext.assertReaderActive();
      const ref = destination?.[0];
      let index = -1;
      if (typeof ref === "number" && Number.isInteger(ref)) {
        // PDF.js numeric destinations are zero-based. DjVu normalizes through its adapter.
        index = isDjvu ? await /** @type {DjvuOutlineDocument} */ (pdf).getPageIndex(ref) : ref;
      } else if (!isDjvu && ref && typeof ref === "object") {
        index = await /** @type {PdfOutlineDocument} */ (pdf).getPageIndex(ref);
      }
      return outlinePageNumber(index, pdf);
    } catch (_) { /* A broken destination does not discard the remaining outline. */ }
    return null;
  }

  /** @param {OutlineItem[] | null} outline
   * @returns {Generator<{item: OutlineItem, depth: number}, undefined, unknown>} */
  function* outlineItems(outline) {
    const stack = [(outline || []).values()];
    while (stack.length) {
      const row = stack.at(-1)?.next();
      if (!row || row.done) { stack.pop(); continue; }
      const item = row.value;
      yield { item, depth: stack.length - 1 };
      if (item.items?.length) stack.push(item.items.values());
    }
    return undefined;
  }

  /** @param {PdfOutlineDocument | DjvuOutlineDocument} pdf */
  async function loadPdfOutline(pdf, isDjvu = false) {
    if (typeof pdf?.getOutline !== "function") return undefined;
    try {
      const outline = await readerContext.awaitReader(pdf.getOutline());
      if (!outline?.length) return [];
      /** @type {import('../../../typings/reader-page-window-strict').PdfOutlineEntry[]} */
      const entries = [];
      const items = outlineItems(outline);
      let nextIndex = 0;
      // Lookups can wait for independent PDF ranges. Bound the queue and assign
      // each entry's original slot before any await; leave DjVu serial.
      await readerContext.awaitReader(Promise.all(Array.from({ length: isDjvu ? 1 : 4 }, async () => {
        while (true) {
          readerContext.assertReaderActive();
          const next = items.next().value;
          if (next === undefined) return;
          const { item, depth } = next;
          const slot = nextIndex++;
          const page = await resolveOutlinePage(item, pdf, isDjvu);
          readerContext.assertReaderActive();
          const label = String(item.title || "未命名章节").replace(/[\u2610-\u2612\u25a1]\s*[xX×]?\s*$/u, "").trim() || "未命名章节";
          entries[slot] = {
            label: page === null ? label : `${label} · 第 ${page} 页`,
            depth,
            page,
            activate: (generation) => page === null ? false : readerContext.goToPage(page, generation)
          };
        }
      })));
      readerContext.assertReaderActive();
      return entries;
    } catch (error) {
      if (!readerContext.readerAbortController.signal.aborted)
        console.warn("PDF outline could not be loaded", error);
      return undefined;
    }
  }

  // The first measured page geometry replaces the A4 estimate for unrendered
  // shells and virtual chunk heights. Callers run inside applyPdfShellGeometry,
  // which keeps the reading anchor in place.
  /** @param {number} width @param {number} height */
  function seedPdfPageGeometry(width, height) {
    if (pdfPagesBook.seedRatio || readerContext.pdfV3Map || !(width > 0 && height > 0)) return;
    const ratio = height / width;
    pdfPagesBook.seedRatio = ratio;
    if (Math.abs(ratio / 1.414 - 1) < .001) return;
    for (const shell of /** @type {NodeListOf<HTMLElement>} */ (readerContext.content.querySelectorAll(".reader-page:not([data-page-geometry])")))
      shell.style.aspectRatio = `1 / ${ratio}`;
    readerContext.pdfShellWindow?.setDefaultRatio(ratio);
  }

  /**
   * @param {(page: number) => HTMLElement} createShell
   * @param {number} total
   * @param {number} batchSize
   * @param {(endPage: number) => void} [onBatchMounted]
   */
  async function appendShellsBatched(createShell, total, batchSize, onBatchMounted) {
    for (let start = 2; start <= total; start += batchSize) {
      readerContext.assertReaderActive();
      const fragment = document.createDocumentFragment();
      for (let page = start; page < Math.min(start + batchSize, total + 1); page++) {
        const shell = createShell(page);
        // An already-mounted provisional shell may contain a live selection.
        // Leave it in place and insert only missing predecessors before it.
        if (shell.isConnected) readerContext.content.insertBefore(fragment, shell);
        else fragment.appendChild(shell);
      }
      // Any remaining shells follow the last retained shell in document order.
      readerContext.content.appendChild(fragment);
      onBatchMounted?.(Math.min(start + batchSize - 1, total));
      await readerContext.waitForReader();
    }
  }

  /** @typedef {import('../../../typings/reader-page-window-strict').WindowShell} WindowShell */
  /** @typedef {import('../../../typings/reader-page-window-strict').PdfWindowChunk} PdfWindowChunk */

  /** @param {(page: number) => HTMLElement} createShell @param {number} total @param {number} batchSize @param {number} earlyPage */
  function startShellLayout(createShell, total, batchSize, earlyPage) {
    const mounted = !readerContext.pdfShellWindow && earlyPage > 1 ? Promise.withResolvers() : null;
    const shellsReady = readerContext.pdfShellsReady = readerContext.pdfShellWindow
      ? Promise.resolve() : appendShellsBatched(createShell, total, batchSize, mounted
        ? endPage => { if (endPage >= earlyPage) mounted.resolve(undefined); } : undefined);
    shellsReady.catch(() => {});
    // Start racing only when the caller needs the opening shell. The remaining
    // batches still own the full-layout promise used by navigation and restore.
    const waitForOpeningBatch = mounted && (() => Promise.race([mounted.promise, shellsReady]));
    return {shellsReady, waitForOpeningBatch};
  }

  /** @param {boolean} imagePages */
  function createPageObservers(imagePages) {
    const root = readerContext.viewport;
    const {signal} = readerContext.readerAbortController;
    const prefetch = new IntersectionObserver(entries => {
      for (const {target, isIntersecting} of entries) {
        if (signal.aborted) return;
        const shell = /** @type {HTMLElement} */ (target);
        if (isIntersecting) {
          shell.dataset.renderVisible = readerContext.isPdfPageVisible(shell) ? "1" : "0";
          readerContext.renderPdfInBackground(shell);
        } else if (!imagePages) shell.dataset.renderVisible = "0";
      }
    }, {root, rootMargin: `${readerContext.PDF_PREFETCH_MARGIN}px 0px`});
    const visibleObserver = new IntersectionObserver(entries => {
      for (const {target, isIntersecting} of entries) {
        if (signal.aborted) return;
        const shell = /** @type {HTMLElement} */ (target);
        shell.dataset.renderVisible = isIntersecting ? "1" : "0";
        if (!isIntersecting) continue;
        readerContext.promotePdfRenderWaiter(shell);
        // Don't restart an in-flight first PDF draw before the user scrolls.
        if (imagePages || readerContext.pdfUserHasScrolled || shell.dataset.renderState !== "rendering")
          readerContext.renderPdfInBackground(shell, false, readerContext.pdfPagePriority(shell));
        if (imagePages && shell.dataset.renderState === "rendered") readerContext.renderPdfOcrText(shell);
      }
    }, {root, threshold: 0});
    const observers = [prefetch, visibleObserver];
    if (!imagePages) observers.push(new IntersectionObserver(() => readerContext.scheduleMarkerSync(), {
      root, threshold: [0, 0.5, 1]
    }));
    readerContext.trackReaderResource(() => { for (const observer of observers) observer.disconnect(); });
    let gated = true;
    /** @param {WindowShell} shell */
    const attach = shell => { for (const observer of observers) observer.observe(shell); };
    return {
      /** @param {WindowShell} shell */
      observe(shell) {
        if (gated) shell._pdfObserversPending = true;
        else attach(shell);
      },
      /** @param {WindowShell} shell */
      unobserve(shell) {
        for (const observer of observers) observer.unobserve(shell);
      },
      release() {
        gated = false;
        // Query mounted shells at release, not the original batch: a jump can
        // retire an unopened virtual chunk before its observers are attached.
        for (const shell of /** @type {NodeListOf<WindowShell>} */ (readerContext.content.querySelectorAll(".reader-page"))) {
          if (!shell._pdfObserversPending) continue;
          delete shell._pdfObserversPending;
          attach(shell);
        }
      }
    };
  }

  /** @param {Element} element */
  function pdfSelectionIntersects(element) {
    const selection = document.getSelection();
    if (!selection?.rangeCount) return false;
    if (element.contains(selection.anchorNode) || element.contains(selection.focusNode)) return true;
    return !selection.isCollapsed && selection.getRangeAt(0).intersectsNode(element);
  }

  /**
   * @param {number} x
   * @param {number} y
   * @param {{anchorNode: Node | null, anchorOffset: number} | null} [start]
   */
  function correctPdfCrossPageSelection(x, y, start = null) {
    const selection = document.getSelection();
    if (!selection?.rangeCount) return;
    const fromDrag = !!start?.anchorNode;
    if (!fromDrag && selection.isCollapsed) return;
    extendPdfSelection(selection, fromDrag ? start : selection, fromDrag, x, y);
  }

  /** @param {Selection} selection @param {import('../../../typings/reader-page-window-strict').PdfSelectionAnchor} anchor
   * @param {boolean} fromDrag @param {number} x @param {number} y */
  function extendPdfSelection(selection, {anchorNode, anchorOffset}, fromDrag, x, y) {
    const origin = anchorNode?.parentElement?.closest(".reader-page");
    const hit = document.elementFromPoint(x, y)?.closest(".reader-page");
    if (fromDrag && extendToIndependentCaret(selection, anchorNode, anchorOffset, origin, x, y)) return;
    extendToPdfPage(selection, anchorNode, anchorOffset, origin, hit || nearestPdfShell(y), x, y);
  }

  /** @param {Selection} selection @param {Node | null} anchorNode @param {number} anchorOffset
   * @param {Element | null | undefined} origin @param {number} x @param {number} y */
  function extendToIndependentCaret(selection, anchorNode, anchorOffset, origin, x, y) {
    const caret = readerContext.independentTextCaret(document, x, y);
    if (!caret || !anchorNode || !origin?.contains(anchorNode) || !readerContext.content.contains(caret.node)) return false;
    selection.setBaseAndExtent(anchorNode, anchorOffset, caret.node, caret.offset);
    return true;
  }

  /** @param {number} y */
  function nearestPdfShell(y) {
    let nearest = null, distance = Infinity;
    for (const shell of readerContext.content.querySelectorAll(".reader-page")) {
      const rect = shell.getBoundingClientRect();
      const gap = Math.max(rect.top - y, y - rect.bottom, 0);
      if (gap < distance) { distance = gap; nearest = shell; }
    }
    return nearest;
  }

  /** @param {Selection} selection @param {Node | null} anchorNode @param {number} anchorOffset
   * @param {Element | null | undefined} origin @param {Element | null} target @param {number} x @param {number} y */
  function extendToPdfPage(selection, anchorNode, anchorOffset, origin, target, x, y) {
    if (!anchorNode || !origin || !target || origin === target || !readerContext.content.contains(origin) || !readerContext.content.contains(target)) return;
    const endpoint = nearestPdfTextCaret(target, x, y);
    if (endpoint) selection.setBaseAndExtent(anchorNode, anchorOffset, endpoint.node, endpoint.offset);
  }

  /** @param {Element} target @param {number} x @param {number} y */
  function nearestPdfTextCaret(target, x, y) {
    const runs = target.querySelectorAll(".reader-pdf-text-run");
    let nearest = null, distance = Infinity;
    for (const run of runs) {
      if (!run.textContent) continue;
      const rect = run.getBoundingClientRect();
      const dx = Math.max(rect.left - x, x - rect.right, 0);
      const dy = Math.max(rect.top - y, y - rect.bottom, 0);
      const gap = Math.hypot(dx, dy);
      if (gap < distance) { nearest = run; distance = gap; }
    }
    return nearest && pdfTextRunCaret(nearest, x, y);
  }

  /** @param {Selection | null} selection @param {Map<number, WindowShell>} retainedShells */
  function snapshotRetainedSelection(selection, retainedShells) {
    if (!selection?.rangeCount || ![...retainedShells.values()].some(shell => readerContext.pdfSelectionIntersects(shell))) return null;
    return {
      anchor: selection.anchorNode, anchorOffset: selection.anchorOffset,
      focus: selection.focusNode, focusOffset: selection.focusOffset,
      ranges: Array.from({length: selection.rangeCount}, (_, index) => {
        const range = selection.getRangeAt(index);
        return {start: range.startContainer, startOffset: range.startOffset, end: range.endContainer, endOffset: range.endOffset};
      })
    };
  }

  /** @param {Selection | null} selection @param {ReturnType<typeof snapshotRetainedSelection>} savedSelection */
  function restoreRetainedSelection(selection, savedSelection) {
    if (!savedSelection?.anchor?.isConnected || !savedSelection.focus?.isConnected || !selection) return;
    try {
      selection.removeAllRanges();
      if (savedSelection.ranges.length === 1 && selection.setBaseAndExtent) {
        selection.setBaseAndExtent(savedSelection.anchor, savedSelection.anchorOffset, savedSelection.focus, savedSelection.focusOffset);
      } else restoreSelectionRanges(selection, savedSelection.ranges);
    } catch (_) { /* A concurrent selection edit must not break the document. */ }
  }

  /** @param {Selection} selection @param {NonNullable<ReturnType<typeof snapshotRetainedSelection>>['ranges']} ranges */
  function restoreSelectionRanges(selection, ranges) {
    for (const saved of ranges) {
      if (!saved.start.isConnected || !saved.end.isConnected) continue;
      const range = document.createRange();
      range.setStart(saved.start, saved.startOffset);
      range.setEnd(saved.end, saved.endOffset);
      selection.addRange(range);
    }
  }

  /** @param {PdfWindowChunk} chunk @param {Map<number, WindowShell>} retainedShells
   * @param {(page: number) => WindowShell} createShell */
  function mountRetainedChunk(chunk, retainedShells, createShell) {
    const retained = [];
    for (let page = chunk.start; page <= chunk.end; page++) {
      const shell = retainedShells.get(page);
      if (shell?.isConnected) retained.push(shell);
    }
    if (!retained.length) return;
    chunk.element.style.height = "";
    chunk.element.removeAttribute("aria-hidden");
    chunk.mounted = true;
    for (const shell of retained) {
      chunk.element.appendChild(shell);
      retainedShells.delete(Number(shell.dataset.page));
    }
    for (let page = chunk.start; page <= chunk.end; page++) {
      if (chunk.element.querySelector(`.reader-page[data-page="${page}"]`)) continue;
      const next = [...chunk.element.children].find(node => Number(/** @type {HTMLElement} */ (node).dataset.page) > page);
      chunk.element.insertBefore(createShell(page), next || null);
    }
  }

  /**
   * @param {number} total
   * @param {import('../../../typings/reader-page-window-strict').WindowShell} firstShell
   * @param {(page: number) => import('../../../typings/reader-page-window-strict').WindowShell} createShell
   * @param {(shell: import('../../../typings/reader-page-window-strict').WindowShell) => void} unobserve
   * @param {number} defaultRatio
   * @param {Map<number, import('../../../typings/reader-page-window-strict').WindowShell> | null} [retainedShells]
   * @param {number} [openingPage] When set, mount only this page's chunk until the first draw or navigation.
   */
  function createPdfShellWindow(total, firstShell, createShell, unobserve, defaultRatio, retainedShells = null, openingPage) {
    // `defaultRatio` may be replaced once a real page geometry is known.
    if (total <= 256) return null;
    const chunkSize = 32;
    /** @type {import('../../../typings/reader-page-window-strict').PdfWindowChunk[]} */
    const chunks = [];
    const ratios = new Map();
    let frame = 0, disposed = false, opening = openingPage !== undefined;
    /** @type {import('../../../typings/reader-page-window-strict').WindowShell | null} */
    let seedShell = firstShell;
    const readWidth = () => {
      const style = getComputedStyle(readerContext.content);
      return (readerContext.content.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)) * readerContext.documentState.zoom;
    };
    /** @param {import('../../../typings/reader-page-window-strict').PdfWindowChunk} chunk @param {number} width */
    const chunkHeight = (chunk, width) => {
      let height = 0;
      for (let page = chunk.start; page <= chunk.end; page++)
        height += Math.max(160, width * (ratios.get(page) || defaultRatio)) + 18;
      return height;
    };
    const fragment = document.createDocumentFragment();
    const initialWidth = readWidth();
    for (let start = 1; start <= total; start += chunkSize) {
      const element = document.createElement("div");
      element.className = "reader-pdf-chunk";
      element.setAttribute("aria-hidden", "true");
      const chunk = { element, start, end: Math.min(total, start + chunkSize - 1), mounted: false };
      chunks.push(chunk);
      element.style.height = `${chunkHeight(chunk, initialWidth)}px`;
      fragment.appendChild(element);
    }
    // Keep previously selected text nodes connected to the document while
    // assigning the verified prefix to its virtual chunks. Unvisited chunks
    // remain placeholders and are mounted/retired by the ordinary window.
    if (retainedShells?.size) readerContext.content.insertBefore(fragment, retainedShells.values().next().value || null);
    else readerContext.content.appendChild(fragment);
    if (retainedShells) {
      const selection = document.getSelection();
      const savedSelection = snapshotRetainedSelection(selection, retainedShells);
      for (const chunk of chunks) mountRetainedChunk(chunk, retainedShells, createShell);
      restoreRetainedSelection(selection, savedSelection);
    }
    /** @param {import('../../../typings/reader-page-window-strict').PdfWindowChunk} chunk */
    function mount(chunk) {
      if (chunk.mounted) return;
      const pages = document.createDocumentFragment();
      for (let page = chunk.start; page <= chunk.end; page++) {
        const shell = page === (openingPage ?? 1) && seedShell?.isConnected ? seedShell : createShell(page);
        if (ratios.has(page)) shell.style.aspectRatio = `1 / ${ratios.get(page)}`;
        pages.appendChild(shell);
      }
      chunk.element.style.height = "";
      chunk.element.removeAttribute("aria-hidden");
      chunk.element.appendChild(pages);
      chunk.mounted = true;
    }
    /** @param {import('../../../typings/reader-page-window-strict').PdfWindowChunk} chunk */
    function canUnmount(chunk) {
      return chunk.mounted && !chunk.element.contains(document.activeElement) &&
        !readerContext.pdfSelectionIntersects(chunk.element);
    }
    /** @param {WindowShell} shell */
    function measureShell(shell) {
      const bounds = shell.getBoundingClientRect();
      if (bounds.width && bounds.height) ratios.set(Number(shell.dataset.page), bounds.height / bounds.width);
    }
    /** @param {import('../../../typings/reader-page-window-strict').PdfWindowChunk} chunk @param {number} width */
    function unmount(chunk, width) {
      if (!canUnmount(chunk)) return;
      for (const shell of /** @type {HTMLCollectionOf<import('../../../typings/reader-page-window-strict').WindowShell>} */ (chunk.element.children)) {
        const page = Number(shell.dataset.page);
        shell._textEpoch = (shell._textEpoch || 0) + 1;
        shell._renderCancel?.();
        unobserve(shell);
        readerContext.pdfManifestShells[page] = undefined;
      }
      chunk.element.replaceChildren();
      chunk.element.style.height = `${chunkHeight(chunk, width)}px`;
      chunk.element.setAttribute("aria-hidden", "true");
      chunk.mounted = false;
    }
    /** @param {() => void} update */
    function preserveViewportAnchor(update) {
      const anchor = readerContext.pageAtMarker();
      const before = readerContext.isPdfPageVisible(anchor) ? /** @type {Element} */ (anchor).getBoundingClientRect().top : undefined;
      update();
      if (anchor?.isConnected && before !== undefined)
        readerContext.viewport.scrollTop += anchor.getBoundingClientRect().top - before;
    }
    /** @param {number} index */
    function show(index) {
      if (disposed) return;
      preserveViewportAnchor(() => {
        const retiring = chunks.filter((chunk, i) => Math.abs(i - index) > 2 && canUnmount(chunk));
        const width = retiring.length ? readWidth() : 0;
        // Capture all retiring page geometry before mounting or removing any chunks.
        for (const chunk of retiring)
          for (const shell of /** @type {HTMLCollectionOf<WindowShell>} */ (chunk.element.children)) measureShell(shell);
        for (let i = Math.max(0, index - 2); i <= Math.min(chunks.length - 1, index + 2); i++)
          mount(/** @type {import('../../../typings/reader-page-window-strict').PdfWindowChunk} */ (chunks[i]));
        for (const chunk of retiring) unmount(chunk, width);
      });
    }
    function sync() {
      frame = 0;
      if (disposed) return;
      const { viewport } = readerContext;
      const marker = viewport.scrollTop + viewport.clientHeight / 2;
      /** @param {import('../../../typings/reader-page-window-strict').PdfWindowChunk} chunk */
      const endsAfterMarker = ({ element }) => element.offsetTop + element.offsetHeight > marker;
      // The flow-root block stack is ordered until layout coordinates saturate
      // or wrap. Gecko can wrap chunk offsets once the stack exceeds ~35.8M px;
      // the viewport then reports ~8.95M px. Retain the linear rule for large stacks.
      if (viewport.scrollHeight >= 8 * 1024 * 1024) {
        const index = chunks.findIndex(endsAfterMarker);
        show(index < 0 ? chunks.length - 1 : index);
        return;
      }
      let low = 0, high = chunks.length;
      while (low < high) {
        const mid = (low + high) >>> 1;
        if (endsAfterMarker(/** @type {import('../../../typings/reader-page-window-strict').PdfWindowChunk} */ (chunks[mid]))) high = mid;
        else low = mid + 1;
      }
      show(Math.min(low, chunks.length - 1));
    }
    const firstChunkIndex = Math.floor(((openingPage ?? 1) - 1) / chunkSize);
    mount(/** @type {import('../../../typings/reader-page-window-strict').PdfWindowChunk} */ (chunks[firstChunkIndex]));
    seedShell = null;
    const resizeObserver = new ResizeObserver(() => resize());
    resizeObserver.observe(readerContext.viewport);
    function resizePlaceholders() {
      const width = readWidth();
      for (const chunk of chunks) if (!chunk.mounted) chunk.element.style.height = `${chunkHeight(chunk, width)}px`;
    }
    function resize() {
      if (disposed) return;
      preserveViewportAnchor(resizePlaceholders);
      schedule();
    }
    function schedule() {
      if (opening && !readerContext.pdfUserHasScrolled) return;
      leaveOpening();
      if (!disposed && !frame) frame = requestAnimationFrame(sync);
    }
    function finishOpening() {
      if (!opening || disposed || frame) return;
      // Give the completed canvas a paint before filling adjacent chunks.
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => { opening = false; sync(); });
      });
    }
    function leaveOpening() {
      if (!opening) return;
      opening = false;
      if (frame) { cancelAnimationFrame(frame); frame = 0; }
    }
    const window = {
      get opening() { return opening; },
      /** @param {number} page Integer in [1, total]; outside this range may return null or throw. Throws after disposal. */
      ensure(page) {
        const index = Math.floor((page - 1) / chunkSize);
        // Applying the saved offset on the already-mounted page must not
        // fill neighboring chunks in the same turn as its first draw.
        if (!opening || page !== openingPage) {
          leaveOpening();
          show(index);
        }
        return (/** @type {import('../../../typings/reader-page-window-strict').PdfWindowChunk} */ (chunks[index])).element.querySelector(`.reader-page[data-page="${page}"]`);
      },
      /** @param {import('../../../typings/reader-page-window-strict').WindowShell} shell */
      remember(shell) {
        if (shell.isConnected) measureShell(shell);
      },
      // The caller owns anchor compensation (see seedPdfPageGeometry).
      /** @param {number} ratio */
      setDefaultRatio(ratio) {
        if (disposed || !(ratio > 0)) return;
        defaultRatio = ratio;
        resizePlaceholders();
      },
      schedule,
      resize,
      finishOpening,
      dispose() {
        disposed = true;
        if (frame) cancelAnimationFrame(frame);
        resizeObserver.disconnect();
        chunks.length = 0;
        ratios.clear();
        readerContext.pdfShellWindow = null;
      }
    };
    readerContext.trackReaderResource(() => window.dispose());
    return window;
  }

  /** @typedef {import('../../../typings/reader-v3-strict').ReadingManifest} ReadingManifest */
  /** @typedef {import('../../../typings/reader-page-window-strict').PageWindowRepository} PageWindowRepository */

  /** @param {Response | Promise<Response>} prepared */
  async function renderPdfPages(prepared) {
    pdfPagesBook = { seedRatio: 0 };
    const book = pdfPagesBook;
    const response = await prepared;
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const decoded = JSON.parse(await VoiceOfMLReaderSecurity.readText(response, VoiceOfMLReaderSecurity.LIMITS.manifestBytes));
    const manifest = decoded?.kind === "pdf-reading"
      ? readerContext.validateReadingManifest(decoded, VoiceOfMLReaderSecurity.LIMITS.pdfPages)
      : VoiceOfMLReaderSecurity.validatePdfPageManifest(decoded);
    if (manifest.kind === "pdf-reading") {
      const repository = attachReadingManifest(manifest);
      useDirectPdfPageWindow();
      return manifest.primary.kind === "pdf" ? renderReadingPdf(manifest, repository) : renderReadingDjvu(manifest, repository);
    }
    if (readerContext.capability.mode !== "image-pages") {
      const primary = legacyPdfPrimary(manifest);
      useDirectPdfPageWindow();
      return readerContext.renderPdf(readerContext.loadPdfDocument(primary));
    }
    return renderImagePageWindow(manifest.page_count, book, manifest.toc);
  }

  function useDirectPdfPageWindow() {
    readerContext.extension = "pdf";
    readerContext.capability = readerContext.readerRuntime.negotiate(VoiceOfMLReader.capability("pdf"));
    readerContext.readerRuntime.update("source", { extension: "pdf" });
    readerContext.syncCapabilityControls();
  }

  /** @param {ReadingManifest} manifest */
  function attachReadingManifest(manifest) {
    if (readerContext.pdfManifestSource()?.root.split("/").slice(0, 3).join("/") !==
        `objects/${manifest.source_sha256.slice(0, 2)}/${manifest.source_sha256}`)
      throw new Error("PDF_V3_SOURCE_MISMATCH");
    const repository = readerContext.pdfV3Repository =
      readerContext.createPdfV3Repository(manifest.source_sha256, manifest.page_count);
    readerContext.pdfV3Manifest = manifest;
    readerContext.pdfOcrManifest = manifest.text_layer ? manifest : null;
    readerContext.ocrManifestUrl = manifest.text_layer ? readerContext.sourceUrl : "";
    return repository;
  }

  /** @param {ReadingManifest} manifest @param {PageWindowRepository} repository */
  async function renderReadingPdf(manifest, repository) {
    // PDF and PDF-converted documents draw the primary directly. Keep the
    // independent text layer/map; never race or fall back to preview images.
    const pending = readerContext.loadPdfDocument(readerContext.v3ResourceUrl(manifest.primary.resource));
    pending.catch(() => {});
    readerContext.pdfV3Map = readerContext.validatePageMap(await repository.read(manifest.page_map), manifest);
    const pdf = await pending;
    readerContext.assertReaderActive();
    if (pdf.numPages !== manifest.page_count) {
      await pdf.destroy?.();
      throw new Error("PDF_PRIMARY_PAGE_COUNT_MISMATCH");
    }
    return readerContext.renderPdf(pdf);
  }

  /** @param {ReadingManifest} manifest @param {PageWindowRepository} repository */
  async function renderReadingDjvu(manifest, repository) {
    /** @type {string} */
    const djvuLoaderUrl = "/search/static/reader/pdf/reader-djvu-loader.mjs";
    // The checked map is independent of decoder bootstrap. Start it as soon
    // as the manifest is validated, not after the loader module graph arrives.
    const pageMap = repository.read(manifest.page_map).then(map => readerContext.validatePageMap(map, manifest));
    const loading = import(djvuLoaderUrl);
    // Fail on a bad map even if the import is stalled. The loader can still
    // prepare the decoder and read the primary while a valid map is pending.
    const { openDirectDjvu } = /** @type {typeof import('./reader-djvu-loader.mjs')} */ (await readerContext.awaitReader(
      Promise.race([loading, pageMap.then(() => loading)])));
    readerContext.assertReaderActive();
    let pdf;
    try {
      pdf = /** @type {import('../../../typings/reader-page-window-strict').DirectDjvuDocument} */ (await openDirectDjvu(readerContext, manifest, pageMap));
      readerContext.pdfV3Map = await pageMap;
      return await readerContext.renderPdf(pdf);
    } catch (error) {
      pdf?.destroy();
      throw error;
    }
  }

  /** @param {import('../../../typings/reader-security-strict').ValidatedPdfPageManifest} manifest */
  function legacyPdfPrimary(manifest) {
    const extension = String(readerContext.resolvedReaderData?.original_extension || "").toLowerCase();
    let originalPath = "";
    try {
      const url = new URL(readerContext.downloadUrl, location.href);
      originalPath = url.searchParams.get("path") || url.pathname;
    } catch (_) {}
    const djvu = manifest.source_format === "djvu" || extension === "djvu" || /\.djvu$/i.test(originalPath);
    if (djvu) throw new Error("DJVU_LEGACY_READING_UNSUPPORTED");
    const primary = readerContext.pdfPrimarySource();
    if (!primary) throw new Error("PDF_PRIMARY_REQUIRED");
    return primary;
  }

  /**
   * @param {number} totalPages
   * @param {{seedRatio: number}} book
   * @param {import('../../../typings/reader-security-strict').ValidatedPdfPageManifest['toc']} [toc]
   * @param {import('../../../typings/reader-page-window-strict').ImagePageIntegrity[]} [avifPages]
   */
  async function renderImagePageWindow(totalPages, book, toc, avifPages) {
    const openingNavigation = readerContext.readerRuntime.currentGeneration("navigation");
    const layout = Promise.withResolvers();
    readerContext.pdfShellLayoutReady = layout.promise;
    try {
      await mountImagePageWindow(totalPages, book, toc,
        () => readerContext.isReaderGenerationCurrent("navigation", openingNavigation),
        () => {
          readerContext.pdfShellLayoutReady = null;
          layout.resolve(true);
        }, avifPages);
    } finally {
      readerContext.pdfShellLayoutReady = null;
      layout.resolve(false);
    }
  }

  /** @param {number} totalPages @param {{seedRatio: number}} book
   * @param {import('../../../typings/reader-security-strict').ValidatedPdfPageManifest['toc']} toc
   * @param {() => boolean} ownsOpeningPosition @param {() => void} publishLayout
   * @param {import('../../../typings/reader-page-window-strict').ImagePageIntegrity[]} [avifPages] */
  async function mountImagePageWindow(totalPages, book, toc, ownsOpeningPosition, publishLayout, avifPages) {
    readerContext.assertReaderActive();
    const {codec, pageUrl} = installImagePageManifest(totalPages, avifPages);
    readerContext.updateDocumentState({ pageCount: totalPages });
    readerContext.pageInput.max = String(totalPages);
    /** @type {HTMLElement} */ (document.querySelector("#page-total")).textContent = `/ ${totalPages}`;
    readerContext.status.textContent = `${totalPages} 页`;
    await readerContext.getInitialReaderRestoration();
    readerContext.assertReaderActive();
    const initialPage = readerContext.initialReaderPage(totalPages);
    // Start the validated opening WebP early, even on Save-Data. AVIF goes
    // through the bounded renderer so that no unchecked bytes reach an <img>.
    if (codec === "webp" && ownsOpeningPosition()) {
      startOpeningImage(initialPage, pageUrl(initialPage));
      // Let the browser process the src update before synchronous shell work.
      await Promise.resolve();
      readerContext.assertReaderActive();
    }
    if (readerContext.ocrManifestUrl && !navigator.connection?.saveData) {
      readerContext.loadPdfOcrPage(initialPage).catch(() => {});
    }
    setImagePageToc(toc);
    const observers = createPageObservers(true);
    /** @param {number} page */
    const createShell = page => {
      const shell = createImagePageShell(page, book, ownsOpeningPosition);
      observers.observe(shell);
      return shell;
    };
    const firstShell = createShell(1);
    readerContext.content.appendChild(firstShell);
    readerContext.markReaderContentReady();
    readerContext.pdfShellWindow = readerContext.createPdfShellWindow(totalPages, firstShell, createShell, observers.unobserve, book.seedRatio || 1.414);
    // The opening image only needs its own shell; history and the background
    // observers still wait for the complete layout.
    const {shellsReady, waitForOpeningBatch} = startShellLayout(createShell, totalPages, 250, initialPage);
    publishLayout();
    try {
      if (ownsOpeningPosition())
        await openImageInLayout(initialPage, totalPages, firstShell, shellsReady, waitForOpeningBatch, ownsOpeningPosition);
    } finally {
      // Restore or fall back only after the batch stops mutating the layout.
      // Keep the original image error if the abandoned batch also fails.
      await shellsReady.catch(() => {});
      readerContext.pdfFirstPagePreload?.removeAttribute("src");
      readerContext.pdfFirstPagePreload = null;
      if (!readerContext.readerAbortController.signal.aborted) observers.release();
    }
    await shellsReady;
  }

  /** @param {number} totalPages
   * @param {import('../../../typings/reader-page-window-strict').ImagePageIntegrity[] | undefined} avifPages */
  function installImagePageManifest(totalPages, avifPages) {
    const source = readerContext.pdfManifestSource();
    if (!source?.pageUrl) throw new Error("PDF_MANIFEST_INVALID");
    const codec = avifPages ? "avif" : "webp";
    const sourcePageUrl = source.pageUrl;
    const pageUrl = (/** @type {number} */ page) => sourcePageUrl(page, codec);
    if (avifPages) pageUrl(1); // Reject unsupported roots before publishing navigation.
    return readerContext.pdfPageManifest = { ...source, pageUrl, avifPages, pageCount: totalPages, codec };
  }

  /** @param {number} page @param {number} total @param {WindowShell} firstShell @param {Promise<void>} shellsReady
   * @param {ReturnType<typeof startShellLayout>['waitForOpeningBatch']} waitForOpeningBatch
   * @param {() => boolean} ownsOpeningPosition */
  async function openImageInLayout(page, total, firstShell, shellsReady, waitForOpeningBatch, ownsOpeningPosition) {
    if (waitForOpeningBatch) await waitForOpeningBatch();
    readerContext.assertReaderActive();
    if (!ownsOpeningPosition()) return;
    const shell = findOpeningImageShell(page, firstShell);
    if (!shell) throw new Error("PDF initial page shell missing");
    try {
      await drawOpeningImagePage(shell, ownsOpeningPosition);
    } catch (error) {
      await recoverOpeningImagePage(error, shellsReady, page, total, ownsOpeningPosition);
    }
    if (waitForOpeningBatch) {
      await shellsReady;
      // The temporary layout can clamp scroll near the end of a batch.
      if (ownsOpeningPosition() && shell.isConnected)
        readerContext.viewport.scrollTop = readerContext.readerPageScrollTop(shell);
    }
  }

  /** @param {import('../../../typings/reader-security-strict').ValidatedPdfPageManifest['toc']} toc */
  function setImagePageToc(toc) {
    if (Array.isArray(toc) && toc.length)
      readerContext.setToc(
        toc.map((item) => ({
          label: `${item.title} · 第 ${item.page} 页`,
          depth: item.depth,
          page: item.page,
          activate: (generation) => readerContext.goToPage(item.page, generation)
        }))
      );
  }

  /** @param {number} page @param {{seedRatio: number}} book @param {() => boolean} ownsOpeningPosition */
  function createImagePageShell(page, book, ownsOpeningPosition) {
    const shell = document.createElement("section");
    shell.className = "reader-page";
    shell.dataset.page = String(page);
    shell.style.aspectRatio = `1 / ${book.seedRatio || 1.414}`;
    applyMappedPageGeometry(shell, page);
    readerContext.pdfManifestShells[page] = shell;
    shell.tabIndex = 0;
    shell.setAttribute("role", "region");
    shell.setAttribute("aria-label", `第 ${page} 页`);
    const pageState = document.createElement("div");
    pageState.className = "reader-page-state";
    readerContext.setPdfPageLoadingState(pageState, page);
    pageState.hidden = true;
    shell.append(pageState, createPdfPageTextLayer(page));
    handOffOpeningImage(shell, page, ownsOpeningPosition);
    shell.addEventListener("focus", () => readerContext.renderPdfInBackground(shell));
    return shell;
  }

  /** @param {WindowShell} shell @param {number} page */
  function applyMappedPageGeometry(shell, page) {
    if (!readerContext.pdfV3Map) return;
    const geometry = /** @type {import('../../../typings/reader-v3-strict').PageMap['pages'][number]} */ (readerContext.pdfV3Map.pages[page - 1]);
    shell.style.aspectRatio = `${geometry.width} / ${geometry.height}`;
  }

  /** @param {WindowShell} shell @param {number} page @param {() => boolean} ownsOpeningPosition */
  function handOffOpeningImage(shell, page, ownsOpeningPosition) {
    const openingImage = readerContext.pdfFirstPagePreload;
    if (!openingImage || page !== readerContext.pdfFirstPagePreloadPage) return;
    // Hand it off once. A later remount must never move a stale image back
    // into the window, and a new jump can abandon an unmounted opening page.
    readerContext.pdfFirstPagePreload = null;
    if (ownsOpeningPosition() && (!openingImage.complete || openingImage.naturalWidth))
      shell.appendChild(openingImage);
    else
      openingImage.removeAttribute("src");
  }

  /** @param {number} page @param {WindowShell} [firstShell] */
  function findOpeningImageShell(page, firstShell) {
    return readerContext.pdfShellWindow?.ensure(page) || (page === 1 && firstShell ? firstShell : findMountedPdfShell(page));
  }

  /** @param {unknown} error @param {Promise<void>} shellsReady @param {number} initialPage
   * @param {number} totalPages @param {() => boolean} ownsOpeningPosition */
  async function recoverOpeningImagePage(error, shellsReady, initialPage, totalPages, ownsOpeningPosition) {
    // An early error can precede a newer, successful page jump while unrelated
    // shells are still mounting. Don't fail that view.
    await shellsReady.catch(() => {});
    readerContext.assertReaderActive();
    if (!ownsOpeningPosition()) return;
    // A speculative first image was not the saved page if history missed the
    // short opening window. Try the newly known target.
    const history = readerContext.readerRestorationPromise;
    const saved = history && await readerContext.awaitReader(Promise.race([
      history, readerContext.waitForReader(150).then(() => null)
    ]));
    readerContext.assertReaderActive();
    if (!ownsOpeningPosition()) return;
    const page = Number(saved?.page);
    if (!Number.isInteger(page) || page < 1 || page > totalPages || page === initialPage) throw error;
    const fallback = findOpeningImageShell(page);
    if (!fallback) throw error;
    try { await drawOpeningImagePage(fallback, ownsOpeningPosition); }
    catch (failure) { if (ownsOpeningPosition()) throw failure; }
  }

  /** @param {Element} target @param {() => boolean} ownsOpeningPosition */
  async function drawOpeningImagePage(target, ownsOpeningPosition) {
    readerContext.viewport.scrollTop = readerContext.readerPageScrollTop(target);
    try {
      await readerContext.renderPdfImageShell(target, false, true);
    } catch (error) {
      readerContext.assertReaderActive();
      // A newer jump can cancel or supersede this image, not the Reader.
      if (ownsOpeningPosition()) throw error;
    }
    readerContext.markReaderContentReady();
    if (ownsOpeningPosition() && target.isConnected)
      readerContext.viewport.scrollTop = readerContext.readerPageScrollTop(target);
  }

  /** @typedef {{path?: unknown, bytes?: unknown, sha256?: unknown} | null} ImageStreamPage */
  /** @typedef {{version: number, kind: string, image_format?: unknown, page_count: number, pages: ImageStreamPage[]}} ImageStream */

  /** @param {Response | Promise<Response>} prepared */
  async function renderImagePages(prepared) {
    const response = await prepared;
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const manifest = validateImageStream(JSON.parse(
      await VoiceOfMLReaderSecurity.readText(response, VoiceOfMLReaderSecurity.LIMITS.manifestBytes)
    ));
    const avifPages = imageStreamAvifPages(manifest);
    pdfPagesBook = { seedRatio: 0 };
    return renderImagePageWindow(manifest.page_count, pdfPagesBook, undefined, avifPages);
  }

  /** @param {ImageStream | null} manifest */
  function validateImageStream(manifest) {
    if (!manifest || manifest.version !== 1 || manifest.kind !== "image-page-stream" ||
        !Number.isInteger(manifest.page_count) || manifest.page_count < 1 ||
        !Array.isArray(manifest.pages) || manifest.pages.length !== manifest.page_count ||
        manifest.pages.includes(null))
      throw new Error("IMAGE_MANIFEST_INVALID");
    if (manifest.page_count > VoiceOfMLReaderSecurity.LIMITS.pdfPages)
      throw Object.assign(new Error("READER_RESOURCE_LIMIT"), { code: "READER_RESOURCE_LIMIT" });
    return manifest;
  }

  /** @param {ImageStream} manifest */
  function imageStreamAvifPages(manifest) {
    // Legacy WebP derives URLs from the root. AVIF also needs ordinal paths
    // and integrity pins from the manifest before the renderer can use it.
    if (manifest.image_format === "avif") return manifest.pages.map(validateAvifPage);
    if (manifest.image_format !== undefined && manifest.image_format !== "webp")
      throw new Error("IMAGE_MANIFEST_INVALID");
    return undefined;
  }

  /** @param {ImageStreamPage} entry @param {number} index */
  function validateAvifPage(entry, index) {
    const path = `pages/page-${String(index + 1).padStart(6, "0")}.avif`;
    if (entry?.path !== path || typeof entry.bytes !== "number" || !Number.isSafeInteger(entry.bytes) ||
        entry.bytes < 1 || entry.bytes > VoiceOfMLReaderSecurity.LIMITS.imagePageBytes ||
        typeof entry.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(entry.sha256))
      throw new Error("IMAGE_MANIFEST_INVALID");
    return { bytes: entry.bytes, sha256: entry.sha256 };
  }

  /** @typedef {import('../../../typings/reader-page-window-strict').PdfPreviewDocument | import('../../../typings/reader-page-window-strict').DirectDjvuDocument} VerifiedPdf */
  /** @typedef {{page: number, top: number | null}} PreviewAnchor */
  /** @typedef {{generation: number, width: number, zoom: number}} PreviewDraw */

  /** @param {WindowShell} shell @param {number} generation @returns {PreviewDraw} */
  function previewDraw(shell, generation) {
    return {generation, width: shell.clientWidth, zoom: readerContext.documentState.zoom};
  }

  /** @param {WindowShell} shell @param {number} page @param {PreviewDraw | undefined} draw @param {boolean} checkDraw */
  function finishPreviewShell(shell, page, draw, checkDraw) {
    // Invalidate completed canvases drawn for an old layout. A requested shell
    // with an incomplete render keeps its in-flight state during the handoff.
    if (checkDraw && (draw?.generation !== readerContext.readerRuntime.currentGeneration("pdf") ||
        draw.width !== shell.clientWidth || draw.zoom !== readerContext.documentState.zoom))
      delete shell.dataset.renderState;
    shell.classList.remove("reader-pdf-opening");
    shell.setAttribute("aria-label", `第 ${page} 页`);
    delete shell.dataset.previewReady;
    delete shell.dataset.previewPageReady;
    shell.tabIndex = 0;
    shell.addEventListener("focus", () => readerContext.renderPdfInBackground(shell));
  }

  /** @typedef {import('../../../typings/reader-page-window-strict').PendingPdfDocument} PendingPdf */
  /** @typedef {import('../../../typings/reader-page-window-strict').PdfPreviewPage} PdfPreviewPage */
  /** @typedef {{shell: WindowShell | null, anchor: PreviewAnchor | null, padding: HTMLDivElement | null, pages: Map<number, WindowShell>}} PreviewHandoff */
  /** @typedef {Awaited<import('../../../typings/reader-page-window-strict').PageWindowContext['readerRestorationPromise']>} SavedPosition */
  /** @typedef {{count: number, refs: unknown[]}} VerifiedPageCount */

  /** @param {SavedPosition | undefined} saved */
  function canPreviewSavedPosition(saved) {
    const savedPage = Number(saved?.page);
    return !saved || (savedPage === 1 && Number(saved.pageOffset || 0) === 0 && !saved.id);
  }

  /** @param {PendingPdf} pdf @param {boolean} canPreview @param {number} navigation */
  function canDrawPdfPreview(pdf, canPreview, navigation) {
    return !readerContext.restorationFailed && canPreview && !readerContext.ocrManifestUrl &&
      !readerContext.pdfV3Map && !pdf.isPureXfa && navigation === readerContext.readerRuntime.currentGeneration("navigation");
  }

  /** @param {WindowShell} shell @param {number} page @param {string} aspectRatio */
  function configurePreviewShell(shell, page, aspectRatio) {
    shell.className = "reader-page reader-pdf-opening";
    shell.dataset.page = String(page);
    shell.style.aspectRatio = aspectRatio;
    shell.setAttribute("role", "region");
    shell.setAttribute("aria-label", `第 ${page} 页，正在检查文档`);
    shell.append(createPdfPageTextLayer(page));
  }

  /** @param {PdfPreviewPage} page @param {PendingPdf} pdf @param {WindowShell} firstShell */
  function startPreviewWarmDraw(page, pdf, firstShell) {
    const base = page.getViewport({scale:1});
    const scale = Math.min(pdf.readerRenderScaleLimit ?? 3, firstShell.clientWidth / base.width);
    const viewport = page.getViewport({scale});
    const outputScale = readerContext.pdfOutputScale(viewport);
    const canvas = document.createElement("canvas");
    const width = Math.ceil(viewport.width * outputScale), height = Math.ceil(viewport.height * outputScale);
    if (width * height > readerContext.pdfPixelBudget()) return null;
    canvas.width = width; canvas.height = height;
    const task = page.render({canvasContext:canvas.getContext("2d"), viewport,
      transform:outputScale === 1 ? null : [outputScale,0,0,outputScale,0,0]});
    return {canvas, task};
  }

  /** @param {unknown[]} prefix @param {unknown[]} refs */
  function matchesPagePrefix(prefix, refs) {
    return !prefix.some((ref, index) => ref !== refs[index]);
  }

  /** @param {{refs: unknown[]} | null | undefined} installed @param {unknown[]} refs */
  function matchesInstalledPrefix(installed, refs) {
    return installed?.refs?.length === refs.length && matchesPagePrefix(installed.refs, refs);
  }

  function startPdfValidationDeadline() {
    const timed = /** @type {PromiseWithResolvers<never>} */ (Promise.withResolvers());
    const timer = setTimeout(() => timed.reject(Object.assign(new Error("PDF 检查超时，请重试加载。"),
      {code:"READER_PDF_TRANSPORT"})), readerContext.READER_PROXY_TIMEOUT_MS);
    return {promise: timed.promise, clear: () => clearTimeout(timer)};
  }

  /** @param {VerifiedPageCount} verified */
  function verifiedPdfPageCount(verified) {
    if (!Number.isSafeInteger(verified?.count) || verified.count < 1 ||
        verified.count > VoiceOfMLReaderSecurity.LIMITS.pdfPages) throw new Error("PDF 页数验证失败");
    return verified.count;
  }

  /** @param {PendingPdf} pdf @param {PreviewHandoff} handoff @param {SavedPosition | undefined} saved */
  function createPdfPreview(pdf, handoff, saved) {
    const lifetime = new AbortController();
    const untrackPreview = readerContext.trackReaderResource(() => {
      lifetime.abort(readerContext.readerAbortError());
      handoff.padding?.remove();
      discardPreviewPages();
    });
    /** @type {HTMLElement | null} */
    let controls = null;
    let inputWasDisabled = false, bookmarkWasDisabled = false;
    /** @type {WeakMap<WindowShell, PreviewDraw>} */
    const previewDraws = new WeakMap();
    let previewNavigationChanged = false;
    let provisionalDocument = false;
    let previewActive = true, previewCount = 1, previewPage = 1, previewTurnUntil = 0;
    /** @type {Promise<void> | null} */
    let prefixTask = null;
    /** @type {Promise<void> | null} */
    let previewMoreTask = null;
    /** @type {unknown[] | null} */
    let previewRefs = null;
    let previewPendingPage = 0, previewExhausted = false, previewPrefixFailed = false, previewPrefixTimer = 0;
    /** @type {(() => void) | null} */
    let cancelWarm = null;
    /** @type {(() => Promise<VerifiedPageCount>) | null} */
    let startValidation = null;
    let validationTimer = 0;
    let removePreviewControls = () => {};
    let disconnectPreviewObserver = () => {};
    let releasePrefixTimeout = () => {};
    readerContext.status.textContent = "正在检查文档";
    /** @type {HTMLElement} */ (document.querySelector("#page-total")).textContent = "";
    const gateControls = /** @type {HTMLElement} */ (document.querySelector(".page-controls")), gateWasHidden = gateControls.hidden;
    gateControls.hidden = true;

    function claimPreviewNavigation() {
      if (!previewNavigationChanged && saved) readerContext.beginReaderNavigation();
      previewNavigationChanged = true;
    }

    async function paintFirstPage() {
      // Use the current catalog, not a possibly stale linearized first-page hint.
      const refs = await readerContext.awaitReader(pdf._transport.messageHandler.sendWithPromise("ReaderPrepareFirstPage", null), lifetime.signal);
      if (!Array.isArray(refs) || refs.length !== 1) throw new Error("PDF_PREFIX_INVALID");
      previewRefs = refs;
      const page = await readerContext.awaitReader(pdf.getPage(1), lifetime.signal);
      const shell = mountFirstPreviewShell(page);
      const generation = readerContext.readerRuntime.currentGeneration("pdf");
      await readerContext.renderPdfShell(shell, false, true);
      readerContext.assertReaderActive();
      shell.dataset.previewReady = "1";
      previewDraws.set(shell, previewDraw(shell, generation));
      readerContext.markReaderContentReady();
    }

    /** @param {PdfPreviewPage} page */
    function mountFirstPreviewShell(page) {
      const base = page.getViewport({scale:1});
      const shell = handoff.shell = document.createElement("section");
      configurePreviewShell(shell, 1, `${base.width} / ${base.height}`);
      readerContext.content.appendChild(shell);
      handoff.pages.set(1, shell);
      inputWasDisabled = readerContext.pageInput.disabled;
      readerContext.pageInput.disabled = true;
      bookmarkWasDisabled = readerContext.bookmarkRibbon.disabled;
      readerContext.bookmarkRibbon.disabled = true;
      readerContext.status.textContent = "正在检查文档";
      /** @type {HTMLElement} */ (document.querySelector("#page-total")).textContent = "";
      controls = /** @type {HTMLElement} */ (document.querySelector(".page-controls"));
      controls.hidden = true;
      readerContext.pdfDocument = pdf;
      provisionalDocument = true;
      return shell;
    }

    function startPrefix() {
      // The bounded prefix is ordered by the page tree, never by unverified /Count.
      const prefixDeadline = Promise.withResolvers();
      const prefixTimer = setTimeout(() => prefixDeadline.resolve(null), 5000);
      releasePrefixTimeout = () => { clearTimeout(prefixTimer); prefixDeadline.resolve(null); };
      const prefix = Promise.race([
        pdf._transport.messageHandler.sendWithPromise("ReaderGetPagePrefix", {limit:2}), prefixDeadline.promise
      ]).finally(() => clearTimeout(prefixTimer));
      prefixTask = prefix.then(installInitialPrefix).catch(() => { startValidation?.(); });
    }

    /** @param {unknown} refs */
    async function installInitialPrefix(refs) {
      if (!previewActive || !Array.isArray(refs) || refs.length < 2 || refs.length > 4) { startValidation?.(); return; }
      const installed = await readerContext.awaitReader(pdf._transport.messageHandler.sendWithPromise("ReaderInstallPagePrefix", null), lifetime.signal);
      if (!previewActive || !matchesInstalledPrefix(installed, refs)) { startValidation?.(); return; }
      publishPrefixRefs(refs);
      // Warm only the next reachable page. Its detached canvas is disposable
      // and visible demand can cancel the queued slot or the running draw.
      pdf.getPage(2).then(warmPreviewPage).catch(() => {});
      enableSequentialPreview();
      startValidation?.();
    }

    /** @param {PdfPreviewPage} page */
    async function warmPreviewPage(page) {
      if (!previewActive) return;
      const warmController = new AbortController();
      const acquire = readerContext.acquirePdfRenderSlot(true, null, warmController.signal);
      let acquired = false;
      const cancelQueued = () => warmController.abort(readerContext.readerAbortError());
      cancelWarm = cancelQueued;
      try {
        await readerContext.awaitReader(acquire, lifetime.signal);
        acquired = true;
        if (!previewActive) return;
        const draw = startPreviewWarmDraw(page, pdf, /** @type {WindowShell} */ (handoff.shell));
        if (!draw) return;
        const {canvas, task} = draw;
        cancelWarm = () => { cancelQueued(); task.cancel?.(); };
        const untrack = readerContext.trackReaderResource(() => task.cancel?.());
        try { await readerContext.awaitReader(task.promise, lifetime.signal); }
        finally { untrack(); canvas.width = canvas.height = 0; }
      } finally {
        cancelWarm = null;
        if (acquired) readerContext.releasePdfRenderSlot();
      }
    }

    /** @param {unknown[]} refs */
    function publishPrefixRefs(refs) {
      previewRefs = refs;
      previewCount = refs.length;
      pdf._transport.pagesMapper.pagesNumber = previewCount;
    }

    /** @param {number} page */
    function createSequentialShell(page) {
      const shell = document.createElement("section");
      configurePreviewShell(shell, page, /** @type {WindowShell} */ (handoff.shell).style.aspectRatio);
      const pageState = document.createElement("div");
      pageState.className = "reader-page-state";
      readerContext.setPdfPageLoadingState(pageState, page);
      shell.append(pageState);
      return shell;
    }

    /** @param {WindowShell} shell @param {number} page @param {WindowShell | undefined} after */
    function insertSequentialShell(shell, page, after) {
      readerContext.content.insertBefore(shell, after || handoff.padding);
      handoff.pages.set(page, shell);
    }

    function ensurePreviewPadding() {
      if (handoff.padding) return;
      // Prevent clamping at the end of the exposed prefix; this is not a page.
      handoff.padding = document.createElement("div");
      handoff.padding.setAttribute("aria-hidden", "true");
      handoff.padding.style.height = `${readerContext.viewport.clientHeight}px`;
      readerContext.content.appendChild(handoff.padding);
    }

    /** @param {WindowShell} shell */
    function cancelDisplacedPreviewDraws(shell) {
      // Explicit next/previous wins even if a sliver of the old page is visible.
      for (const other of handoff.pages.values()) {
        if (other === shell || other.dataset.renderState !== "rendering" || readerContext.pdfSelectionIntersects(other)) continue;
        other._pdfRenderCancelled = true;
        other._pdfRenderNeedsRequeue = true;
        other._renderCancel?.();
      }
    }

    /** @param {WindowShell} shell @param {number | boolean} priority */
    function renderPreview(shell, priority = readerContext.pdfPagePriority(shell)) {
      const generation = readerContext.readerRuntime.currentGeneration("pdf");
      readerContext.renderPdfInBackground(shell, false, priority)?.then(() => {
        if (!previewActive || shell.dataset.renderState !== "rendered") return;
        shell.dataset.previewPageReady = "1";
        previewDraws.set(shell, previewDraw(shell, generation));
      }).catch(() => {});
    }

    function enableSequentialPreview() {
      /** @type {HTMLElement} */ (controls).hidden = false;
      const total = /** @type {HTMLElement} */ (document.querySelector("#page-total")),
        previous = /** @type {HTMLButtonElement} */ (document.querySelector("#page-prev")),
        next = /** @type {HTMLButtonElement} */ (document.querySelector("#page-next"));
      const inputHidden = readerContext.pageInput.hidden, totalHidden = total.hidden;
      const previousLabel = previous.getAttribute("aria-label"), nextLabel = next.getAttribute("aria-label");
      const previousWasDisabled = previous.disabled, nextWasDisabled = next.disabled;
      readerContext.pageInput.hidden = true;
      total.hidden = true;
      previous.disabled = false; next.disabled = false;
      previous.setAttribute("aria-label", "上一页");
      next.setAttribute("aria-label", "下一页");
      readerContext.status.textContent = "正在检查文档，可顺序阅读";

      function queueNextPreviewPage() {
        if (previewExhausted || previewPrefixFailed) return;
        previewPendingPage = previewPage + 1;
        readerContext.status.textContent = "正在检查文档，正在加载下一页";
        clearTimeout(previewPrefixTimer); previewPrefixTimer = 0;
        requestMore();
      }

      /** @param {number} delta */
      function turn(delta) {
        cancelWarm?.();
        if (delta < 0) previewPendingPage = 0;
        if (delta > 0 && previewPage >= previewCount) { queueNextPreviewPage(); return; }
        claimPreviewNavigation();
        previewPage = Math.min(previewCount, Math.max(1, previewPage + delta));
        previewTurnUntil = performance.now() + 1500;
        handoff.anchor = {page:previewPage, top:null};
        let shell = handoff.pages.get(previewPage);
        if (!shell) {
          shell = createSequentialShell(previewPage);
          const after = [...handoff.pages.entries()].find(([number]) => number > previewPage)?.[1];
          insertSequentialShell(shell, previewPage, after);
        }
        ensurePreviewPadding();
        shell.scrollIntoView({block:"start"});
        cancelDisplacedPreviewDraws(shell);
        renderPreview(shell, true);
        if (delta > 0) loadNearFrontier();
      }

      /** @param {Event} event */
      const onPrevious = event => { event.stopImmediatePropagation(); turn(-1); };
      /** @param {Event} event */
      const onNext = event => { event.stopImmediatePropagation(); turn(1); };
      function ensureSequentialShells(start = 2) {
        for (let number = start; number <= previewCount; number++) {
          if (handoff.pages.has(number)) continue;
          const shell = createSequentialShell(number);
          const after = [...handoff.pages.entries()].filter(([page]) => page > number).sort((a, b) => a[0] - b[0])[0]?.[1];
          insertSequentialShell(shell, number, after);
          previewObserver.observe(shell);
        }
      }
      const previewObserver = new IntersectionObserver(entries => {
        for (const {target, isIntersecting} of entries) {
          const shell = /** @type {WindowShell} */ (target);
          if (!previewActive || !isIntersecting || shell.dataset.renderState === "rendered") continue;
          cancelWarm?.();
          renderPreview(shell);
          if (Number(shell.dataset.page) === previewCount && readerContext.isPdfPageVisible(shell)) requestMore();
        }
      }, {root:readerContext.viewport, rootMargin:"200px 0px"});

      function requestMore() {
        // At most one page beyond the exposed prefix, in tree order.
        if (!previewActive || previewMoreTask || previewExhausted || previewPrefixFailed ||
            previewCount > previewPage + 1 ||
            previewCount >= VoiceOfMLReaderSecurity.LIMITS.pdfPages) return previewMoreTask;
        const limit = previewCount + 1;
        const task = extendPreviewPrefix(limit).catch(failFrontierRead).finally(() => {
          if (previewMoreTask === task) previewMoreTask = null;
          if (previewActive && !previewExhausted && !previewPrefixFailed &&
              (previewPendingPage > previewCount || readerContext.isPdfPageVisible(handoff.pages.get(previewCount)))) requestMore();
        });
        previewMoreTask = task;
        return task;
      }

      /** @param {number} limit */
      async function extendPreviewPrefix(limit) {
        const refs = await readerContext.awaitReader(
          pdf._transport.messageHandler.sendWithPromise("ReaderGetPagePrefix", {limit}), lifetime.signal);
        if (!previewActive) return;
        if (!Array.isArray(refs) || refs.length > limit || refs.length < previewCount ||
            !matchesPagePrefix(/** @type {unknown[]} */ (previewRefs), refs)) throw new Error("PDF_PREFIX_INVALID");
        if (refs.length < limit) {
          previewExhausted = true;
          previewPendingPage = 0;
          readerContext.status.textContent = "正在检查文档";
          return;
        }
        const installed = await readerContext.awaitReader(pdf._transport.messageHandler.sendWithPromise("ReaderInstallPagePrefix", null), lifetime.signal);
        if (!previewActive) return;
        if (!matchesInstalledPrefix(installed, refs)) throw new Error("PDF_PREFIX_INVALID");
        publishFrontier(refs);
      }

      /** @param {unknown[]} refs */
      function publishFrontier(refs) {
        const previousCount = previewCount;
        publishPrefixRefs(refs);
        ensureSequentialShells(previousCount + 1);
        readerContext.status.textContent = "正在检查文档，可顺序阅读";
        if (previewPendingPage === previewCount && previewPage === previewCount - 1) {
          previewPendingPage = 0;
          turn(1);
        }
      }

      /** @param {{name?: string} | null} error */
      function failFrontierRead(error) {
        if (!previewActive || error?.name === "AbortError") return;
        previewPrefixFailed = true;
        previewPendingPage = 0;
        readerContext.status.textContent = "正在检查文档，下一页暂不可用";
      }

      function scheduleMore() {
        if (previewPrefixTimer) return;
        previewPrefixTimer = setTimeout(() => {
          previewPrefixTimer = 0;
          requestMore();
        }, 200);
      }

      function loadNearFrontier() {
        if (previewPage === previewCount) requestMore();
        else if (previewPage === previewCount - 1) scheduleMore();
      }

      disconnectPreviewObserver = () => previewObserver.disconnect();
      ensureSequentialShells();
      const onScroll = () => {
        if (performance.now() < previewTurnUntil) return;
        const shell = readerContext.pageAtMarker();
        const number = Number(shell?.dataset.page);
        if (previewActive && shell && number >= 1 && number <= previewCount) {
          if (number !== 1) claimPreviewNavigation();
          previewPage = number;
          handoff.anchor = {page:number, top:shell.getBoundingClientRect().top};
          loadNearFrontier();
        }
      };
      const onScrollIntent = () => {
        previewTurnUntil = 0; previewPendingPage = 0;
      };
      /** @param {KeyboardEvent} event */
      const onPageKeyIntent = event => {
        if (!event.defaultPrevented && !event.altKey && !event.ctrlKey && !event.metaKey &&
            !["INPUT", "TEXTAREA", "SELECT", "BUTTON"].includes(/** @type {Element | null} */ (event.target)?.tagName || "") &&
            ["PageDown", "PageUp", "ArrowDown", "ArrowUp", " "].includes(event.key)) onScrollIntent();
      };
      readerContext.viewport.addEventListener("scroll", onScroll, {passive:true});
      for (const type of ["wheel", "touchstart", "pointerdown"])
        readerContext.viewport.addEventListener(type, onScrollIntent, {passive:true});
      document.addEventListener("keydown", onPageKeyIntent, true);
      previous.addEventListener("click", onPrevious, true);
      next.addEventListener("click", onNext, true);
      removePreviewControls = () => {
        previous.removeEventListener("click", onPrevious, true);
        next.removeEventListener("click", onNext, true);
        readerContext.viewport.removeEventListener("scroll", onScroll);
        for (const type of ["wheel", "touchstart", "pointerdown"])
          readerContext.viewport.removeEventListener(type, onScrollIntent);
        document.removeEventListener("keydown", onPageKeyIntent, true);
        readerContext.pageInput.hidden = inputHidden; total.hidden = totalHidden;
        previous.disabled = previousWasDisabled; next.disabled = nextWasDisabled;
        if (previousLabel === null) previous.removeAttribute("aria-label"); else previous.setAttribute("aria-label", previousLabel);
        if (nextLabel === null) next.removeAttribute("aria-label"); else next.setAttribute("aria-label", nextLabel);
      };
    }

    /** @param {Promise<never>} deadline */
    function waitForValidation(deadline) {
      /** @type {Promise<VerifiedPageCount> | null} */
      let validation = null;
      const validationStarted = /** @type {PromiseWithResolvers<VerifiedPageCount>} */ (Promise.withResolvers());
      startValidation = () => {
        if (!validation) {
          validation = pdf._transport.messageHandler.sendWithPromise("ReaderValidatePageCount", null);
          validationStarted.resolve(validation);
        }
        return validation;
      };
      if (prefixTask) validationTimer = setTimeout(() => startValidation?.(), 350);
      else startValidation();
      return readerContext.awaitReader(Promise.race([validationStarted.promise, deadline]), lifetime.signal);
    }

    /** @param {VerifiedPageCount} verified */
    function acceptVerifiedCount(verified) {
      const pendingTurn = previewPendingPage;
      // Both prefix tasks check previewActive after every worker response.
      previewActive = false;
      const count = verifiedPdfPageCount(verified);
      if (previewRefs && (verified.refs?.length < previewRefs.length || !matchesPagePrefix(previewRefs, verified.refs)))
        throw new Error("PDF_PREFIX_CHANGED");
      // Full validation can win while a click is still waiting for the next ref.
      if (pendingTurn > 0 && pendingTurn <= count && pendingTurn === previewPage + 1) {
        claimPreviewNavigation();
        handoff.anchor = {page:pendingTurn, top:readerContext.viewport.getBoundingClientRect().top};
      }
      return count;
    }

    function discardPreviewPages() {
      for (const shell of handoff.pages.values()) { shell._renderCancel?.(); shell.remove(); }
    }

    function discardPreview() {
      cancelWarm?.();
      handoff.padding?.remove();
      if (provisionalDocument && readerContext.pdfDocument === pdf) readerContext.pdfDocument = null;
      discardPreviewPages();
    }

    function releasePreview() {
      previewActive = false;
      clearTimeout(validationTimer);
      clearTimeout(previewPrefixTimer);
      releasePrefixTimeout();
      cancelWarm?.();
      removePreviewControls();
      disconnectPreviewObserver();
      // Unregister the abort cleanup; on success the verified window reuses
      // the still-connected shells and any current canvas/text nodes.
      untrackPreview();
      if (readerContext.readerAbortController.signal.aborted) return;
      gateControls.hidden = gateWasHidden;
      if (controls) {
        controls.hidden = gateWasHidden;
        readerContext.pageInput.disabled = inputWasDisabled;
        readerContext.bookmarkRibbon.disabled = bookmarkWasDisabled;
      }
    }

    /** @param {number} count */
    function beginVerifiedHandoff(count) {
      readerContext.assertReaderActive();
      pdf._pdfInfo.numPages = count;
      pdf._transport.pagesMapper.pagesNumber = count;
      delete pdf._pdfInfo.readerPageCountPending;
      if (!handoff.shell) return;
      const anchor = previewNavigationChanged && handoff.anchor ? handoff.pages.get(handoff.anchor.page) : readerContext.pageAtMarker();
      if (anchor && handoff.pages.has(Number(anchor.dataset.page)))
        handoff.anchor = {page:Number(anchor.dataset.page), top:anchor.getBoundingClientRect().top};
    }

    /** @param {number} number @param {WindowShell} shell */
    function beginShellHandoff(number, shell) {
      const incomplete = !shell.querySelector("canvas.ready");
      const requested = previewNavigationChanged && handoff.anchor?.page === number;
      let pendingDraw = null;
      if (shell._renderPromise && !requested) {
        if (incomplete) shell._renderCancel?.();
        pendingDraw = shell._renderPromise.catch(() => {});
      }
      return {pendingDraw, requested, incomplete};
    }

    /** @param {number} number @param {WindowShell} shell @param {ReturnType<typeof beginShellHandoff>} draw */
    function completeShellHandoff(number, shell, {requested, incomplete}) {
      if (!requested && (incomplete || !shell.querySelector("canvas.ready"))) {
        shell.remove(); handoff.pages.delete(number);
        return;
      }
      finishPreviewShell(shell, number, previewDraws.get(shell), !incomplete);
    }

    function finishVerifiedHandoff() {
      if (handoff.shell) finishPreviewShell(handoff.shell, 1, previewDraws.get(handoff.shell), true);
      if (handoff.anchor && !handoff.pages.has(handoff.anchor.page) && !previewNavigationChanged) handoff.anchor = null;
    }

    return {paintFirstPage, startPrefix, waitForValidation, acceptVerifiedCount, discardPreview, releasePreview,
      beginVerifiedHandoff, beginShellHandoff, completeShellHandoff, finishVerifiedHandoff};
  }

  /** @param {unknown} error */
  function pdfOpeningFailure(error) {
    readerContext.assertReaderActive();
    // A live opening failure must not be mistaken for reader disposal.
    return (/** @type {{name?: string} | null} */ (error))?.name === "AbortError"
      ? new Error("PDF 页面加载中断，请重试。", {cause: error}) : error;
  }

  /** @param {VerifiedPdf | Promise<VerifiedPdf>} prepared */
  async function renderPdf(prepared) {
    const pdf = await prepared;
    readerContext.assertReaderActive();
    /** @type {PreviewHandoff} */
    const handoff = {shell:null, anchor:null, padding:null, pages:new Map()};
    return pdf._pdfInfo?.readerPageCountPending === true
      ? renderStagedPdf(/** @type {PendingPdf} */ (pdf), handoff)
      : openVerifiedPdfWindow(pdf, handoff);
  }

  /** @param {PendingPdf} pdf @param {PreviewHandoff} handoff */
  async function renderStagedPdf(pdf, handoff) {
    // Until validation neither navigation nor history receives an untrusted count.
    const navigation = readerContext.readerRuntime.currentGeneration("navigation");
    const history = readerContext.readerRestorationPromise;
    const known = history ? await readerContext.awaitReader(Promise.race([
      history.then(saved => ({ saved })), readerContext.waitForReader(150).then(() => null)
    ])) : { saved: null };
    const saved = known?.saved;
    const canPreview = !!known && canPreviewSavedPosition(saved);
    const preview = createPdfPreview(pdf, handoff, saved);
    let verifiedCount;
    try {
      if (canDrawPdfPreview(pdf, canPreview, navigation)) {
        await preview.paintFirstPage();
        // Let the browser paint before validation competes for network/CPU.
        await Promise.race([readerContext.waitForReader(0, true), readerContext.waitForReader(100)]);
        preview.startPrefix();
      }
      const deadline = startPdfValidationDeadline();
      try {
        const verified = await preview.waitForValidation(deadline.promise);
        verifiedCount = preview.acceptVerifiedCount(verified);
      } finally { deadline.clear(); }
    } catch (error) {
      preview.discardPreview();
      throw error;
    } finally {
      preview.releasePreview();
    }
    preview.beginVerifiedHandoff(verifiedCount);
    // Only displaced draws can delay the verified layout. A requested page's
    // in-flight draw retains ownership of its canvas and render slot.
    for (const [number, shell] of [...handoff.pages]) {
      if (number === 1) continue;
      const draw = preview.beginShellHandoff(number, shell);
      if (draw.pendingDraw) await draw.pendingDraw;
      preview.completeShellHandoff(number, shell, draw);
    }
    preview.finishVerifiedHandoff();
    return openVerifiedPdfWindow(pdf, handoff);
  }

  /** @param {VerifiedPdf} pdf @param {PreviewHandoff} handoff */
  async function openVerifiedPdfWindow(pdf, handoff) {
    // Publish a pending layout before the verified count enables page jumps.
    // Navigation can wait for shell lookup without waiting for a canvas draw.
    const layout = Promise.withResolvers();
    readerContext.pdfShellLayoutReady = layout.promise;
    const opening = readerContext.readerRuntime.currentGeneration("navigation");
    const superseded = /** @type {PromiseWithResolvers<null>} */ (Promise.withResolvers());
    const onNavigation = () => {
      if (!readerContext.isReaderGenerationCurrent("navigation", opening)) superseded.resolve(null);
    };
    window.addEventListener("voice-reader-navigation-changed", onNavigation);
    try {
      await renderVerifiedPdf(pdf, handoff, superseded.promise, () => {
        readerContext.pdfShellLayoutReady = null;
        layout.resolve(true);
      });
    } catch (error) {
      throw pdfOpeningFailure(error);
    } finally {
      window.removeEventListener("voice-reader-navigation-changed", onNavigation);
      readerContext.pdfShellLayoutReady = null;
      layout.resolve(false);
    }
  }

  /** @param {VerifiedPdf} pdf @param {PreviewHandoff} handoff
   * @param {Promise<null>} superseded @param {() => void} publishLayout */
  async function renderVerifiedPdf(pdf, handoff, superseded, publishLayout) {
    const openingNavigation = readerContext.readerRuntime.currentGeneration("navigation");
    const ownsOpeningPosition = () => readerContext.isReaderGenerationCurrent("navigation", openingNavigation);
    readerContext.pdfDocument = pdf;
    readerContext.updateDocumentState({ pageCount: pdf.numPages });
    if (pdf.sourceSha256 && readerContext.ocrManifestUrl) await attachMatchingDjvuText(pdf.sourceSha256);
    readerContext.pageInput.max = String(readerContext.documentState.pageCount);
    /** @type {HTMLElement} */ (document.querySelector("#page-total")).textContent = `/ ${readerContext.documentState.pageCount}`;
    readerContext.status.textContent = `${pdf.numPages} 页`;
    await readerContext.getInitialReaderRestoration();
    const initialPage = handoff.anchor?.page || readerContext.initialReaderPage(pdf.numPages);
    const geometry = startOpeningPdfGeometry(pdf, initialPage, ownsOpeningPosition, superseded);
    const firstPage = geometry ? await geometry : null;
    readerContext.assertReaderActive();
    const firstViewport = firstPage?.getViewport({ scale: 1 }) || { width: 612, height: 792 };
    const layout = mountVerifiedPdfShells(pdf.numPages, firstViewport, handoff, initialPage, ownsOpeningPosition);
    publishLayout();
    await finishVerifiedPdfLayout(layout, handoff, initialPage, ownsOpeningPosition, superseded);
    startVerifiedPdfOutline(pdf);
    readerContext.assertReaderActive();
  }

  /** @param {ReturnType<typeof mountVerifiedPdfShells>} layout @param {PreviewHandoff} handoff
   * @param {number} initialPage @param {() => boolean} ownsOpeningPosition @param {Promise<null>} superseded */
  async function finishVerifiedPdfLayout(layout, handoff, initialPage, ownsOpeningPosition, superseded) {
    const {shellsReady, waitForOpeningBatch, drawWhileBatching, observers} = layout;
    let releaseObservers = !drawWhileBatching;
    try {
      const mounted = mountedOpeningPdfShell(layout, initialPage, ownsOpeningPosition);
      const targetShell = mounted === undefined
        ? (await (waitForOpeningBatch?.() ?? shellsReady), findMountedPdfShell(initialPage)) : mounted;
      readerContext.assertReaderActive();
      if (!targetShell) throw new Error("PDF initial page shell missing");
      handoff.padding?.remove();
      restoreVerifiedPdfAnchor(handoff.anchor, ownsOpeningPosition);
      const shouldDraw = prepareOpeningPdfDraw(targetShell, handoff.shell, ownsOpeningPosition);
      try {
        if (shouldDraw) await Promise.race([readerContext.renderPdfShell(targetShell, false, true), superseded]);
      } catch (error) {
        checkOpeningDrawFailure(targetShell, ownsOpeningPosition, error);
      }
      finishOpeningPdfDraw(targetShell, handoff.shell, drawWhileBatching, ownsOpeningPosition);
      await shellsReady;
      readerContext.assertReaderActive();
      // The temporary layout can clamp scroll near the end of a batch.
      if (waitForOpeningBatch && ownsOpeningPosition())
        readerContext.viewport.scrollTop = readerContext.readerPageScrollTop(targetShell);
      releaseObservers = true;
    } finally {
      if (releaseObservers) releaseVerifiedPdfObservers(observers);
    }
  }

  /** @param {ReturnType<typeof createPageObservers>} observers */
  function releaseVerifiedPdfObservers(observers) {
    if (readerContext.readerAbortController.signal.aborted) return;
    observers.release();
    readerContext.pdfShellWindow?.finishOpening();
  }

  /** @param {string} sourceSha256 */
  async function attachMatchingDjvuText(sourceSha256) {
    // The optional OCR layer must identify the exact source bytes.
    try {
      const manifest = await readerContext.loadPdfOcrManifest();
      if (manifest?.source_sha256 !== sourceSha256) throw new Error("DJVU_OCR_SOURCE_MISMATCH");
    } catch (error) {
      if (readerContext.readerAbortController.signal.aborted) throw error;
      console.warn("DjVu OCR text does not match this source; using embedded text", error);
      readerContext.ocrManifestUrl = "";
      readerContext.pdfOcrManifest = null;
      readerContext.pdfOcrManifestPromise = null;
    }
  }

  /** @param {VerifiedPdf} pdf @param {number} initialPage
   * @param {() => boolean} ownsOpeningPosition @param {Promise<null>} superseded */
  function startOpeningPdfGeometry(pdf, initialPage, ownsOpeningPosition, superseded) {
    if (!ownsOpeningPosition()) return null;
    return Promise.race([
      readerContext.measurePdf(readerContext.awaitReader(pdf.getPage(initialPage)), "page", initialPage).catch(error => {
        if (!ownsOpeningPosition()) return null;
        throw error;
      }), superseded
    ]);
  }

  function usesDjvuPageWindow() {
    return readerContext.extension === "djvu" || readerContext.pdfV3Manifest?.primary.kind === "djvu";
  }

  /** @param {number} totalPages @param {number} initialPage @param {WindowShell | null} previewShell
   * @param {() => boolean} ownsOpeningPosition */
  function djvuOpeningWindowPage(totalPages, initialPage, previewShell, ownsOpeningPosition) {
    if (!previewShell && totalPages > 256 && ownsOpeningPosition() && !readerContext.pdfUserHasScrolled && usesDjvuPageWindow())
      return initialPage;
    return undefined;
  }

  /** @param {number} page */
  function createPdfPageTextLayer(page) {
    const textLayer = document.createElement("div");
    textLayer.className = "reader-pdf-text";
    textLayer.setAttribute("role", "document");
    textLayer.setAttribute("aria-label", `第 ${page} 页正文`);
    return textLayer;
  }

  /** @param {number} page @param {string} aspectRatio */
  function createVerifiedPdfShell(page, aspectRatio) {
    const shell = document.createElement("section");
    shell.className = "reader-page";
    shell.dataset.page = String(page);
    shell.style.aspectRatio = aspectRatio;
    applyMappedPageGeometry(shell, page);
    shell.tabIndex = 0;
    shell.setAttribute("role", "region");
    shell.setAttribute("aria-label", `第 ${page} 页`);
    // The renderer allocates the canvas on demand. Unvisited shells have no backing store.
    shell.append(createPdfPageTextLayer(page));
    const pageState = document.createElement("div");
    pageState.className = "reader-page-state";
    readerContext.setPdfPageLoadingState(pageState, page);
    shell.appendChild(pageState);
    shell.addEventListener("focus", () => readerContext.renderPdfInBackground(shell));
    return shell;
  }

  /** @param {number} totalPages @param {{width: number, height: number}} firstViewport
   * @param {PreviewHandoff} handoff @param {number} initialPage @param {() => boolean} ownsOpeningPosition */
  function mountVerifiedPdfShells(totalPages, firstViewport, handoff, initialPage, ownsOpeningPosition) {
    const observers = createPageObservers(false);
    const {pages, shell: previewShell} = handoff;
    const aspectRatio = `${firstViewport.width} / ${firstViewport.height}`;
    /** @param {number} page */
    const createShell = page => {
      const existing = pages.get(page);
      // Consume the retained shell once. Eviction must not resurrect its draw.
      const shell = existing || createVerifiedPdfShell(page, aspectRatio);
      if (existing) pages.delete(page);
      observers.observe(shell);
      return shell;
    };
    const djvuOpeningPage = djvuOpeningWindowPage(totalPages, initialPage, previewShell, ownsOpeningPosition);
    const firstShell = previewShell || createShell(djvuOpeningPage ?? 1);
    if (!previewShell) readerContext.content.appendChild(firstShell);
    else for (const shell of pages.values()) observers.observe(shell);
    readerContext.pdfShellWindow = readerContext.createPdfShellWindow(totalPages, firstShell, createShell, observers.unobserve,
      firstViewport.height / firstViewport.width, pages, djvuOpeningPage);
    const drawWhileBatching = !readerContext.pdfShellWindow && !previewShell &&
      [readerContext.extension === "pdf", usesDjvuPageWindow()].includes(true);
    // The target can paint once its batch is connected. Restore and the
    // observers still wait for the full layout.
    const {shellsReady, waitForOpeningBatch} = startShellLayout(createShell, totalPages, 24, drawWhileBatching ? initialPage : 1);
    return {firstShell, djvuOpeningPage, drawWhileBatching, observers, shellsReady, waitForOpeningBatch};
  }

  /** @param {ReturnType<typeof mountVerifiedPdfShells>} layout @param {number} initialPage
   * @param {() => boolean} ownsOpeningPosition */
  function mountedOpeningPdfShell(layout, initialPage, ownsOpeningPosition) {
    if (layout.djvuOpeningPage !== undefined || !ownsOpeningPosition() || (layout.drawWhileBatching && initialPage === 1))
      return layout.firstShell;
    // Undefined means the caller has to wait for a batch. A virtual window's
    // null result is a missing shell and must still be reported immediately.
    return readerContext.pdfShellWindow?.ensure(initialPage);
  }

  /** @param {number} page */
  function findMountedPdfShell(page) {
    return readerContext.content.querySelector(`.reader-page[data-page="${page}"]`);
  }

  /** @param {PreviewAnchor | null} previewAnchor @param {() => boolean} ownsOpeningPosition */
  function restoreVerifiedPdfAnchor(previewAnchor, ownsOpeningPosition) {
    if (!previewAnchor || !ownsOpeningPosition()) return;
    const anchor = findMountedPdfShell(previewAnchor.page);
    if (!anchor) return;
    readerContext.viewport.scrollTop += anchor.getBoundingClientRect().top - /** @type {number} */ (previewAnchor.top);
    readerContext.updateDocumentState({page:previewAnchor.page});
    readerContext.pageInput.value = String(previewAnchor.page);
    // Initial restoration keeps this generation. Hold marker sync briefly
    // while the verified window takes ownership.
    readerContext.pageNavigationLockUntil = performance.now() + 500;
  }

  /** @param {Element} target @param {WindowShell | null} previewShell @param {() => boolean} ownsOpeningPosition */
  function prepareOpeningPdfDraw(target, previewShell, ownsOpeningPosition) {
    readerContext.markReaderContentReady();
    const shouldDraw = ownsOpeningPosition();
    if (!previewShell && shouldDraw) readerContext.viewport.scrollTop = readerContext.readerPageScrollTop(target);
    return shouldDraw;
  }

  /** @param {Element} target @param {WindowShell | null} previewShell @param {boolean} drawWhileBatching
   * @param {() => boolean} ownsOpeningPosition */
  function finishOpeningPdfDraw(target, previewShell, drawWhileBatching, ownsOpeningPosition) {
    readerContext.markReaderContentReady();
    if (!previewShell && !drawWhileBatching && target.isConnected && ownsOpeningPosition())
      readerContext.viewport.scrollTop = readerContext.readerPageScrollTop(target);
  }

  /** @param {Element} target @param {() => boolean} ownsOpeningPosition @param {unknown} error */
  function checkOpeningDrawFailure(target, ownsOpeningPosition, error) {
    // Visible demand can preempt the first draw and a jump can evict its shell.
    const cancelled = /** @type {WindowShell} */ (target)._pdfRenderCancelled || !target.isConnected;
    if (readerContext.readerAbortController.signal.aborted || (ownsOpeningPosition() && (!cancelled ||
        /** @type {{name?: string} | null} */ (error)?.name !== "AbortError"))) throw error;
  }

  /** @param {VerifiedPdf} pdf */
  function startVerifiedPdfOutline(pdf) {
    const isDjvu = usesDjvuPageWindow();
    if (pdf.outlineNeedsFullSource) {
      // An ambiguous range index can hide document-level NAVM. Fetch the
      // whole original only when the reader requests the contents panel.
      let requested = false;
      /** @param {string} label @returns {import('../../../typings/reader-page-window-strict').PdfOutlineEntry} */
      const outlineEntry = label => ({label, depth:0, activate:async generation => {
        if (requested) return false;
        requested = true;
        try {
          const entries = await loadPdfOutline(pdf, isDjvu);
          if (!readerContext.isReaderGenerationCurrent("navigation", generation)) return false;
          readerContext.setToc(entries || [outlineEntry("原件目录加载失败，点击重试")]);
        } finally { requested = false; }
        return false;
      }});
      readerContext.setToc([outlineEntry("加载原件目录")]);
    } else {
      const outlineReady = loadPdfOutline(pdf, isDjvu).then(entries => {
        if (entries?.length) readerContext.setToc(entries);
      });
      outlineReady.catch(() => {});
    }
  }

  return {
    pdfManifestSource,
    pdfPageEntry,
    pdfSelectionIntersects,
    correctPdfCrossPageSelection,
    createPdfShellWindow,
    loadPdfOutline,
    seedPdfPageGeometry,
    renderPdfPages,
    renderImagePages,
    renderPdf
  };
}
