/// <reference path="../../../typings/reader-pdf-search-strict.d.ts" />

// One shared, bounded per-query checkpoint budget. Checkpoints are hints only:
// if extracted text is replaced or the budget fills, retain the complete scan.
const PDF_SEARCH_CHECKPOINT_STRIDE = 2048;
const PDF_SEARCH_CHECKPOINT_MAX = 4096;
const PDF_SEARCH_CHECKPOINT_PAGE_BYTES = 512 * 1024;
const PDF_SEARCH_CHECKPOINT_BYTES = 4 * 1024 * 1024;

/** @param {ReaderPdfSearch.Context} readerContext */
export function createReaderPdfSearch(readerContext) {
  /** @type {Promise<typeof import('../search/reader-pdf-hit-projection.mjs')> | undefined} */
  let hitProjection;
  let projectionRequest = 0;

  async function loadHitProjection() {
    const source = "/search/static/reader/search/reader-pdf-hit-projection.mjs";
    for (let attempt = 0; ; attempt++) {
      if (attempt) await readerContext.waitForReader(attempt * 500);
      readerContext.assertReaderActive();
      // This is a leaf: a fresh URL bypasses Chromium's rejected module entry
      // without leaving a failed static dependency (such as the validator).
      const request = projectionRequest++;
      const url = /** @type {string} */ ([source, `${source}?reader-module-retry=${request}`][Number(!!request)]);
      try {
        return await readerContext.awaitReader(/** @type {Promise<typeof import('../search/reader-pdf-hit-projection.mjs')>} */ (import(url)));
      } catch (error) {
        if ([attempt === 2, !(error instanceof TypeError),
            !/failed to fetch dynamically imported module|error loading dynamically imported module|importing a module script failed/i.test(
              String(/** @type {{message?: unknown} | null} */ (error)?.message))].some(Boolean)) throw error;
      }
    }
  }

  function getHitProjection() {
    // Keep successful modules and share in-flight work, but let another explicit
    // result click start a fresh, bounded batch after a transport failure.
    return hitProjection ||= loadHitProjection().catch(error => {
      hitProjection = undefined;
      throw error;
    });
  }

  /** @param {Element} shell @param {Element} mark */
  function scrollToHit(shell, mark) {
    // Keep the hit visible without leaving the previous page under the ribbon.
    const viewport = readerContext.viewport;
    const view = viewport.getBoundingClientRect();
    const ribbon = readerContext.bookmarkRibbon.getBoundingClientRect().bottom - view.top;
    const pageTop = readerContext.readerPageScrollTop(shell);
    const desired = pageTop + mark.getBoundingClientRect().top - shell.getBoundingClientRect().top - viewport.clientHeight / 2;
    viewport.scrollTop = Math.max(pageTop - Math.max(0, ribbon) + 1, desired);
  }

  /** @param {unknown} value @returns {asserts value is object} */
  function assertPdfBookTextLayerRefObject(value) {
    if (value === null || typeof value !== 'object') throw new Error("PDF_OCR_MANIFEST_INVALID");
  }

  /** @param {unknown} value */
  function validatePdfBookTextLayerRef(value) {
    assertPdfBookTextLayerRefObject(value);
    const ref = /** @type {Record<string, unknown>} */ (value);
    if ([typeof ref.path !== 'string', typeof ref.bucket !== 'string', typeof ref.role !== 'string',
        typeof ref.sha256 !== 'string', typeof ref.bytes !== 'number'].some(Boolean))
      throw new Error("PDF_OCR_MANIFEST_INVALID");
    return /** @type {ReaderPdfSearch.Resource} */ (/** @type {unknown} */ (ref));
  }

  /** @param {ReaderPdfSearch.Index} index */
  function pdfBookSearchPartitions(index) {
    if (!index.search_partitions) return null;
    return { generation: index.generation,
      partitions: index.search_partitions.map(part => ({start: part.start, end: part.end,
        url: readerContext.v3ResourceUrl(part.resource), bytes: part.resource.bytes, sha256: part.resource.sha256})) };
  }

  function getPdfBookSearchModule() {
    if (!readerContext.pdfBookSearchModulePromise)
      readerContext.pdfBookSearchModulePromise = import("/search/static/reader/search/reader-pdf-book-search.mjs").catch(error => {
        readerContext.pdfBookSearchModulePromise = null;
        throw error;
    });
    return readerContext.pdfBookSearchModulePromise;
  }

  /** @param {(() => boolean) | undefined} current */
  function assertPdfBookSearchCurrent(current) {
    if (current && !current()) throw readerContext.readerAbortError();
  }

  /** @param {ReaderPdfSearch.Manifest} manifest @param {() => boolean} [current] */
  async function ensurePdfBookSearchClient(manifest, current) {
    let textUrl = "";
    let partitioned = null;
    if (manifest?.text_layer) {
      const ref = validatePdfBookTextLayerRef(manifest.text_layer);
      readerContext.pdfTextLayerRepository ||= readerContext.createPdfV3Repository(manifest.source_sha256, manifest.page_count);
      const index = await readerContext.pdfTextLayerRepository.textIndex(ref);
      assertPdfBookSearchCurrent(current);
      manifest = { ...manifest, book_text: index.book_text };
      textUrl = readerContext.v3ResourceUrl(index.book_text);
      partitioned = pdfBookSearchPartitions(index);
    }
    if (!manifest?.book_text?.path) throw new Error("本书集中全文尚未生成");
    const module = await getPdfBookSearchModule();
    readerContext.assertReaderActive();
    assertPdfBookSearchCurrent(current);
    if (readerContext.pdfBookSearchClient?.failed) {
      readerContext.pdfBookSearchClient.dispose();
      readerContext.pdfBookSearchClient = null;
    }
    if (!readerContext.pdfBookSearchClient) {
      let url = textUrl;
      if (!url) {
        const source = readerContext.pdfOcrSource();
        if (!source) throw new Error("PDF_OCR_SOURCE_INVALID");
        url = source.assetUrl(manifest.book_text.path);
      }
      readerContext.pdfBookSearchClient = module.createPdfBookSearch({
        url,
        sha256: manifest.book_text.sha256,
        bytes: manifest.book_text.bytes,
        pageCount: readerContext.documentState.pageCount,
        sourceSha: manifest.source_sha256,
        ...partitioned
      });
    }
    return readerContext.pdfBookSearchClient;
  }

  function pdfBookPrefetchAvailable() {
    return [!readerContext.pdfBookSearchPrefetchPromise, !!readerContext.ocrManifestUrl,
      ["pdf", "pdf-pages"].includes(/** @type {string} */ (readerContext.capability.mode)),
      !navigator.connection?.saveData].every(Boolean);
  }

  async function prefetchPdfBookSearch() {
    if ([readerContext.readerAbortController.signal.aborted, !pdfBookPrefetchAvailable()].some(Boolean)) return;
    const connection = navigator.connection;
    if (["slow-2g", "2g"].includes(/** @type {string} */ (connection?.effectiveType))) return;
    readerContext.pdfBookSearchPrefetchPromise = (async () => {
      const manifest = await readerContext.loadPdfOcrManifest();
      if (manifest) {
        const bytes = Number(manifest.book_text?.bytes);
        if ([!Number.isSafeInteger(bytes), bytes < 1, bytes > readerContext.PDF_BOOK_SEARCH_PREFETCH_MAX_BYTES].some(Boolean)) return;
        const client = await readerContext.ensurePdfBookSearchClient(manifest);
        await client.prefetch();
      }
    })().catch(() => {});
  }

  function schedulePdfBookSearchPrefetch() {
    if ([!!readerContext.pdfBookSearchPrefetchTimer, !pdfBookPrefetchAvailable()].some(Boolean)) return;
    readerContext.pdfBookSearchPrefetchTimer = setTimeout(() => {
      readerContext.pdfBookSearchPrefetchTimer = 0;
      const idle = window.requestIdleCallback || ((callback) => setTimeout(callback, 0));
      idle(() => readerContext.prefetchPdfBookSearch(), { timeout: 1500 });
    }, readerContext.PDF_BOOK_SEARCH_PREFETCH_DELAY);
  }

  /** @param {number} nav */
  function pdfResultOwnershipCheck(nav) {
    const search = readerContext.readerRuntime.currentGeneration("search");
    return () => [readerContext.isReaderGenerationCurrent("navigation", nav),
      readerContext.isReaderGenerationCurrent("search", search)].every(Boolean);
  }

  /** @param {HTMLElement} shell @param {() => boolean} current */
  function pdfResultShellIsCurrent(shell, current) {
    return [current(), shell.isConnected].every(Boolean);
  }

  /** @param {HTMLElement | null} shell @param {ReaderPdfSearch.Hit} hit @returns {shell is HTMLElement} */
  function canPaintPdfBookHit(shell, hit) {
    return [!!shell, [hit.boxes.length > 0, !!hit.textGeneration].some(Boolean)].every(Boolean);
  }

  /** @param {ReaderPdfSearch.Hit} hit @param {ReaderPdfSearch.Manifest} manifest */
  function pdfBookHitNeedsOcrPage(hit, manifest) {
    return [!!hit.textGeneration,
      [!!readerContext.pdfV3Manifest, !!manifest.text_layer].every(Boolean)].some(Boolean);
  }

  /** @param {ReaderPdfSearch.Hit} hit @param {import('../../../typings/reader-pdf-text-runtime-strict').OcrPayload | undefined} layer
   * @param {typeof import('../search/reader-pdf-hit-projection.mjs').hitBoxes} hitBoxes @param {ReaderPdfSearch.Box[]} boxes */
  function pdfBookHitBoxes(hit, layer, hitBoxes, boxes) {
    if (!hit.textGeneration) return boxes;
    const textLayer = /** @type {import('../../../typings/reader-pdf-text-runtime-strict').TextLayer} */ (layer);
    if (!layer || [textLayer.kind !== "pdf-text-layer", textLayer.generation !== hit.textGeneration].some(Boolean))
      throw new Error("PDF_V3_GENERATION_CHANGED");
    return hitBoxes({text: textLayer.text, text_spans: textLayer.regions.map(region => {
      const precision = /** @type {{mapping_precision?: unknown}} */ (region).mapping_precision;
      return {start: region.start, end: region.end, box: region.box,
        precision: [undefined, precision][Number(typeof precision === "string")]};
    })}, hit.start, hit.length);
  }

  /** @param {HTMLElement} shell @param {ReaderPdfSearch.Hit} hit @param {ReaderPdfSearch.Box[]} boxes
   * @param {typeof import('../search/reader-pdf-hit-projection.mjs').paintTextHit} paintTextHit @param {() => boolean} current */
  function paintPdfBookHit(shell, hit, boxes, paintTextHit, current) {
    // A virtual page can leave the DOM while the module or OCR loads.
    if (!pdfResultShellIsCurrent(shell, current)) return false;
    paintTextHit(shell, boxes, hit);
    const mark = shell.querySelector(".reader-text-hit-box");
    if (mark) scrollToHit(shell, mark);
    return true;
  }

  /** @param {string} query @param {number} generation */
  async function searchConcentratedPdf(query, generation) {
    const current = () => readerContext.isReaderGenerationCurrent("search", generation);
    const manifest = await readerContext.loadPdfOcrManifest();
    if (!current()) return [];
    if (!manifest) throw new Error("本书集中全文尚未生成");
    const client = await readerContext.ensurePdfBookSearchClient(manifest, current);
    if (!current()) return [];
    /** @type {(ReaderPdfSearch.Hit & ReaderPdfSearch.Result)[]} */
    let firstPageResults = [];
    /** @param {ReaderPdfSearch.Page<ReaderPdfSearch.Hit>} page */
    const attach = (page) => {
      const results = page.results.map((hit, position) => {
        const previous = page.offset === 0 ? firstPageResults[position] : null;
        if (previous?.page === hit.page && previous.start === hit.start && previous.length === hit.length)
          return previous;
        return { ...hit, location: `第 ${hit.page} 页`, activate: async (/** @type {number} */ nav) => {
          const current = pdfResultOwnershipCheck(nav);
          const navigatedHit = await readerContext.goToPage(hit.page, nav);
          if (![navigatedHit, current()].every(Boolean)) return false;
          readerContext.clearFullSearchMarks();
          const shell = /** @type {HTMLElement | null} */ (readerContext.content.querySelector(`.reader-page[data-page="${hit.page}"]`));
          if (!canPaintPdfBookHit(shell, hit)) return true;
          const { hitBoxes, paintTextHit } = await getHitProjection();
          if (!pdfResultShellIsCurrent(shell, current)) return false;
          let boxes = hit.boxes;
          if (pdfBookHitNeedsOcrPage(hit, manifest)) {
            let layer;
            try {
              layer = await readerContext.loadPdfOcrPage(hit.page, "high", true);
            } catch (error) {
              // Legacy book hits already have geometry. Keep that fallback
              // even if the optional OCR text object is unavailable.
              if ([!!hit.textGeneration, boxes.length === 0].some(Boolean)) throw error;
            }
            if (!pdfResultShellIsCurrent(shell, current)) return false;
            boxes = pdfBookHitBoxes(hit, layer, hitBoxes, boxes);
            if (layer) await readerContext.renderPdfOcrText(shell, layer);
          } else if (readerContext.pdfV3Manifest) await readerContext.renderPdfOcrText(shell);
          return paintPdfBookHit(shell, hit, boxes, paintTextHit, current);
        } };
      });
      if (page.offset === 0) firstPageResults = results;
      return { ...page, results };
    };
    readerContext.fullSearchSession.pageLoader = Object.assign(
      async (/** @type {number} */ offset) => attach(await client.page(offset)),
      { needsRebuild: () => client.failed }
    );
    const page = await client.search(query, partial => {
      if (!current()) return;
      const partialPage = attach(partial);
      readerContext.fullSearchSession.page = partialPage;
      readerContext.updateSearchState({ results: partialPage.results });
      readerContext.renderFullSearchResults();
      readerContext.fullSearchStatus.textContent = partial.total
        ? `${partial.total} 个结果（正在搜索… ${partial.scanned} / ${partial.pages} 页）`
        : `正在搜索正文… ${partial.scanned} / ${partial.pages} 页`;
    });
    if (!current()) return [];
    const resultPage = attach(page);
    readerContext.fullSearchSession.page = resultPage;
    return resultPage.results;
  }

  /** @param {HTMLElement} shell */
  function nativePdfResultTextReady(shell) {
    return [shell.dataset.textReady === "1",
      [!readerContext.ocrManifestUrl, shell.dataset.nativeTextFallback === "1"].some(Boolean)].every(Boolean);
  }

  /** @param {number} page @param {string} text @param {number} start @param {string} value @returns {ReaderPdfSearch.Result} */
  function nativeResult(page, text, start, value) {
    return {
      location: `第 ${page} 页`,
      snippet: readerContext.fullSearchSnippet(text, start, value.length),
      async activate(nav) {
        const current = pdfResultOwnershipCheck(nav);
        const navigatedResult = await readerContext.goToPage(page, nav);
        if (![navigatedResult, current()].every(Boolean)) return false;
        const shell = /** @type {HTMLElement | null} */ (readerContext.content.querySelector(`.reader-page[data-page="${page}"]`));
        if (!shell?.isConnected) return false;
        if (!nativePdfResultTextReady(shell)) {
          const pdf = readerContext.pdfDocument;
          if (!pdf) return false;
          const pdfPage = await readerContext.awaitReader(pdf.getPage(page));
          if (![pdfResultShellIsCurrent(shell, current), pdf === readerContext.pdfDocument].every(Boolean)) return false;
          await readerContext.renderPdfText(pdfPage, shell, null, current);
        }
        if (![pdfResultShellIsCurrent(shell, current), nativePdfResultTextReady(shell)].every(Boolean)) return false;
        readerContext.clearFullSearchMarks();
        const mark = readerContext.highlightPdfText(shell, undefined, { start, value });
        if (!mark) return false;
        scrollToHit(shell, mark);
        return true;
      }
    };
  }

  /** @param {ReaderPdfSearch.Group} group @param {string} text @param {number} requestedInPage */
  function findPdfSearchCheckpoint(group, text, requestedInPage) {
    if ([!group.checkpoints?.length, text !== group.checkpointText].some(Boolean)) return null;
    const checkpoints = /** @type {{ordinal: number, start: number}[]} */ (group.checkpoints);
    let low = 0, high = checkpoints.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      const checkpoint = /** @type {{ordinal: number, start: number}} */ (checkpoints[middle]);
      if (checkpoint.ordinal <= requestedInPage) low = middle + 1;
      else high = middle;
    }
    return /** @type {{ordinal: number, start: number} | null} */ ([null, checkpoints[low - 1]][Number(low > 0)]);
  }

  /** @param {number} generation */
  function assertPdfSearchCurrent(generation) {
    if (!readerContext.isReaderGenerationCurrent("search", generation))
      throw new DOMException("Search cancelled", "AbortError");
  }

  /** @param {ReaderPdfSearch.Group[]} groups @param {number} total @param {RegExp} pattern @param {ReaderPdfSearch.Result[]} firstPage */
  function makePdfSearchPageLoader(groups, total, pattern, firstPage) {
    const pdf = readerContext.pdfDocument;
    return async (/** @type {number} */ requestedOffset, generation = readerContext.readerRuntime.currentGeneration("search")) => {
      const pageSize = 50, results = [];
      const offset = readerContext.fullSearchPageOffset(total, requestedOffset, pageSize);
      if (!offset) return { total, offset, pageSize, results: firstPage.slice() };
      let skipped = 0;
      for (const group of groups) {
        if (skipped + group.count <= offset) {
          skipped += group.count;
          continue;
        }
        const text = await readerContext.loadPdfSearchText(/** @type {ReaderPdfSearch.PdfDocument} */ (pdf), group.page, generation);
        let examined = 0, start = 0;
        const checkpoint = findPdfSearchCheckpoint(group, text, offset - skipped);
        if (checkpoint !== null) {
          skipped += checkpoint.ordinal;
          start = checkpoint.start;
          // Preserve a cancellation opportunity for a deep jump, even when
          // checkpoints remove the previous long skip loop.
          await readerContext.waitForReader();
          assertPdfSearchCurrent(generation);
        }
        for (const match of text.slice(start).matchAll(pattern)) {
          if (++examined % 2048 === 0) {
            await readerContext.waitForReader();
            assertPdfSearchCurrent(generation);
          }
          if (skipped++ < offset) continue;
          results.push(nativeResult(group.page, text, start + match.index, match[0]));
          if (results.length === pageSize) break;
        }
        if (results.length === pageSize) break;
      }
      return { total, offset, pageSize, results };
    };
  }

  /** @param {number} generation @param {ReaderPdfSearch.Group[]} groups @param {number} total @param {RegExp} pattern @param {ReaderPdfSearch.Result[]} firstPage @param {number} scanned @param {number} pages */
  function publishPdfSearchProgress(generation, groups, total, pattern, firstPage, scanned, pages) {
    if (!readerContext.isReaderGenerationCurrent("search", generation)) return false;
    readerContext.fullSearchSession.pageLoader = readerContext.makePdfSearchPageLoader(groups, total, pattern, firstPage);
    readerContext.fullSearchSession.page = { total, offset: 0, pageSize: 50, results: firstPage.slice() };
    readerContext.updateSearchState({ results: firstPage.slice() });
    readerContext.renderFullSearchResults();
    readerContext.fullSearchStatus.textContent = total
      ? `${total} 个结果（正在搜索… ${scanned} / ${pages} 页）`
      : `正在搜索正文… ${scanned} / ${pages} 页，暂未找到匹配`;
    return true;
  }

  /** @param {ReaderPdfSearch.PdfDocument} pdf */
  async function getPdfPersistentTextStore(pdf) {
    const version = readerContext.pdfFetchPolicy?.identity;
    if ([!version, !!readerContext.ocrManifestUrl, readerContext.readerAbortController.signal.aborted].some(Boolean)) return null;
    if (readerContext.pdfPersistentTextVersion !== version) {
      readerContext.pdfPersistentTextStore?.dispose();
      readerContext.pdfPersistentTextStore = null;
      readerContext.pdfPersistentTextVersion = /** @type {string} */ (version);
      /** @type {Promise<ReaderPdfSearch.Store | null> | undefined} */
      let pending;
      pending = (async () => {
        /** @type {ReturnType<typeof setTimeout> | undefined} */ let timer;
        const module = await readerContext.awaitReader(Promise.race([import("/search/static/reader/pdf/reader-pdf-text-store.mjs"),
          new Promise(resolve => {timer=setTimeout(()=>resolve(null),1000);})])).finally(()=>clearTimeout(timer));
        if (!module) return null;
        const key = await module.pdfTextStoreKey({source:readerContext.sourceUrl,version,pageCount:pdf.numPages,
          engine:(/** @type {ReaderPdfSearch.ResourceGlobals} */ (/** @type {unknown} */ (globalThis))).VoiceOfMLReaderResources.vendors.pdf.sha256});
        if ([!key, readerContext.readerAbortController.signal.aborted,
            readerContext.pdfFetchPolicy?.identity !== version, readerContext.pdfPersistentTextOpening !== pending].some(Boolean)) return null;
        return readerContext.pdfPersistentTextStore = module.createPdfTextStore(key,{signal:readerContext.readerAbortController.signal});
      })().catch(() => null);
      readerContext.pdfPersistentTextOpening = pending;
    }
    return /** @type {Promise<ReaderPdfSearch.Store | null> | null} */ (
      [readerContext.pdfPersistentTextOpening, readerContext.pdfPersistentTextStore][Number(!!readerContext.pdfPersistentTextStore)] ?? null);
  }

  /** @param {number} page @param {string} text */
  function cachePdfSearchText(page, text) {
    const bytes = text.length * 2;
    if (bytes > readerContext.PDF_SEARCH_TEXT_CACHE_BYTES) return;
    const previous = readerContext.pdfSearchTextCache.get(page);
    if (previous !== undefined) {
      readerContext.pdfSearchTextCacheBytes -= previous.length * 2;
      readerContext.pdfSearchTextCache.delete(page);
    }
    readerContext.pdfSearchTextCache.set(page, text);
    readerContext.pdfSearchTextCacheBytes += bytes;
    while (readerContext.pdfSearchTextCacheBytes > readerContext.PDF_SEARCH_TEXT_CACHE_BYTES) {
      const oldest = /** @type {number} */ (readerContext.pdfSearchTextCache.keys().next().value);
      readerContext.pdfSearchTextCacheBytes -= (/** @type {string} */ (readerContext.pdfSearchTextCache.get(oldest))).length * 2;
      readerContext.pdfSearchTextCache.delete(oldest);
    }
  }

  /** @param {string | null | undefined} version */
  function pdfTextStoreVersionMatches(version) {
    return [!!version, version === readerContext.pdfFetchPolicy?.identity].every(Boolean);
  }

  /** @param {ReaderPdfSearch.PdfDocument} pdf @param {number} page @param {number} generation */
  async function loadPdfSearchText(pdf, page, generation) {
    assertPdfSearchCurrent(generation);
    let text = readerContext.pdfSearchTextCache.get(page);
    if (text !== undefined) {
      readerContext.pdfSearchTextCache.delete(page);
      readerContext.pdfSearchTextCache.set(page, text);
      return text;
    }
    const store = await readerContext.getPdfPersistentTextStore(pdf);
    const version = readerContext.pdfFetchPolicy?.identity;
    const stored = store ? await store.get(page).catch(() => null) : null;
    if (!readerContext.isReaderGenerationCurrent("search", generation)) throw readerContext.readerAbortError();
    if ([stored !== null, pdfTextStoreVersionMatches(version)].every(Boolean)) {
      const storedText = /** @type {string} */ (stored);
      readerContext.cachePdfSearchText(page, storedText);
      return storedText;
    }
    const pdfPage = await readerContext.awaitReader(pdf.getPage(page));
    assertPdfSearchCurrent(generation);
    const textContent = await readerContext.loadPdfTextContent(page, pdfPage, generation);
    assertPdfSearchCurrent(generation);
    text = readerContext.normalizePdfSearchText(readerContext.pdfTextContent(textContent.items));
    readerContext.cachePdfSearchText(page, text);
    if ([!!store, pdfTextStoreVersionMatches(version)].every(Boolean)) /** @type {NonNullable<typeof store>} */ (store).put(page,text).catch(() => {});
    return text;
  }

  /** @param {ReaderPdfSearch.PdfDocument | null} pdf @param {number} generation @returns {pdf is ReaderPdfSearch.PdfDocument} */
  function canStartNativePdfSearch(pdf, generation) {
    if (!pdf) return false;
    // The preview's PDF.js count is provisional: do not publish or persist a
    // partial page-one search as if it covered the complete document.
    if (pdf._pdfInfo?.readerPageCountPending) throw new Error("正在检查文档，请稍后搜索全文");
    return readerContext.isReaderGenerationCurrent("search", generation);
  }

  /** @typedef {{groups: ReaderPdfSearch.Group[], firstPage: ReaderPdfSearch.Result[], total: number,
   *   checkpointCount: number, checkpointBytes: number}} NativePdfSearchResults */
  /** @param {NativePdfSearchResults} results @param {number} page @param {string} text */
  function createNativePdfPageMatches(results, page, text) {
    let count = 0;
    /** @type {{ordinal: number, start: number}[]} */
    const checkpoints = [];
    // Keep sparse checkpoints only for small-enough normalized pages and
    // cap total retained text separately from the regular LRU caches.
    const canCheckpoint = [text.length * 2 <= PDF_SEARCH_CHECKPOINT_PAGE_BYTES,
      results.checkpointBytes + text.length * 2 <= PDF_SEARCH_CHECKPOINT_BYTES].every(Boolean);
    return {
      /** @param {RegExpMatchArray & {index: number, 0: string}} match */
      add(match) {
        count++;
        if ([count % PDF_SEARCH_CHECKPOINT_STRIDE === 0, canCheckpoint,
            results.checkpointCount + checkpoints.length < PDF_SEARCH_CHECKPOINT_MAX].every(Boolean))
          checkpoints.push({ ordinal: count - 1, start: match.index });
        if (results.firstPage.length < 50) results.firstPage.push(nativeResult(page, text, match.index, match[0]));
        return count % 2048 === 0;
      },
      /** @param {string} query */
      finish(query) {
        if (!count) return 0;
        if (checkpoints.length) {
          results.checkpointCount += checkpoints.length;
          results.checkpointBytes += text.length * 2;
          results.groups.push({ page, count, checkpoints, checkpointText: text });
        } else results.groups.push({ page, count });
        results.total += count;
        readerContext.highlightPdfText(readerContext.content.querySelector(`.reader-page[data-page="${page}"]`), query);
        return count;
      }
    };
  }

  /** @param {number} page @param {number} count @param {number} total @param {ReaderPdfSearch.PdfDocument} pdf */
  function shouldPublishNativePdfProgress(page, count, total, pdf) {
    // Publish the page that fills the first batch even if it crosses 50 hits.
    return [page === 1, [!!count, total - count < 50].every(Boolean), page % 8 === 0, page === pdf.numPages].some(Boolean);
  }

  /** @param {ReaderPdfSearch.PdfDocument} pdf @param {number} generation @param {boolean} hasText @param {ReaderPdfSearch.Result[]} firstPage */
  function finishNativePdfSearch(pdf, generation, hasText, firstPage) {
    // The last page already published the complete results. The controller
    // marks the search complete and renders its final status on return.
    if (hasText) return firstPage;
    if ([readerContext.readerAbortController.signal.aborted, readerContext.pdfDocument !== pdf,
        !readerContext.isReaderGenerationCurrent("search", generation)].some(Boolean)) return [];
    const verified = !readerContext.ocrManifestUrl;
    if (verified) {
      pdf.readerNoSearchableText = true;
      readerContext.syncCapabilityControls();
    }
    const outcome = /** @type {[string, string]} */ ([
      ["当前未能找到可搜索文字", "READER_TEXT_UNCONFIRMED"],
      ["此文件没有可搜索文字", "READER_NO_SEARCHABLE_TEXT"]
    ][Number(verified)]);
    throw Object.assign(new Error(outcome[0]), {code:outcome[1]});
  }

  /** @param {string} query @param {number} generation */
  async function fullSearchPdfMatches(query, generation) {
    /** @type {NativePdfSearchResults} */
    const results = { groups: [], firstPage: [], total: 0, checkpointCount: 0, checkpointBytes: 0 };
    const pdf = readerContext.pdfDocument,
      pattern = new RegExp(readerContext.fullSearchEscape(readerContext.normalizePdfSearchText(query)), "giu");
    if (!canStartNativePdfSearch(pdf, generation)) return [];
    readerContext.fullSearchSession.nativePdfSearch = true;
    /** @type {Map<number, Promise<{text?: string, error?: unknown}>>} */
    const pending = new Map();
    let nextPage = 1;
    const fill = () => {
      while ([pending.size < 2, nextPage <= pdf.numPages,
          readerContext.isReaderGenerationCurrent("search", generation)].every(Boolean)) {
        const page = nextPage++;
        pending.set(page, readerContext.loadPdfSearchText(pdf, page, generation).then(
          text => ({ text }), error => ({ error })));
      }
    };
    fill();
    let hasText = false;
    for (let page = 1; page <= pdf.numPages; page++) {
      if (!readerContext.isReaderGenerationCurrent("search", generation)) return [];
      const result = /** @type {{text?: string, error?: unknown}} */ (await pending.get(page));
      pending.delete(page);
      if (!readerContext.isReaderGenerationCurrent("search", generation)) return [];
      if (result.error) throw result.error;
      const text = /** @type {string} */ (result.text);
      fill();
      hasText = [hasText, !!text.trim()].some(Boolean);
      const matches = createNativePdfPageMatches(results, page, text);
      for (const match of text.matchAll(pattern)) {
        if (matches.add(match)) {
          await readerContext.waitForReader();
          if (!readerContext.isReaderGenerationCurrent("search", generation)) return [];
        }
      }
      const count = matches.finish(query);
      const { groups, total, firstPage } = results;
      if (shouldPublishNativePdfProgress(page, count, total, pdf)) {
        if (!readerContext.publishPdfSearchProgress(generation, groups, total, pattern, firstPage, page, pdf.numPages)) return [];
        await readerContext.waitForReader(0, true);
      }
    }
    return finishNativePdfSearch(pdf, generation, hasText, results.firstPage);
  }

  return {
    ensurePdfBookSearchClient,
    prefetchPdfBookSearch,
    schedulePdfBookSearchPrefetch,
    searchConcentratedPdf,
    makePdfSearchPageLoader,
    publishPdfSearchProgress,
    getPdfPersistentTextStore,
    cachePdfSearchText,
    loadPdfSearchText,
    fullSearchPdfMatches
  };
}
