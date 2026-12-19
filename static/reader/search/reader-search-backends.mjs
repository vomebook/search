/// <reference path="../../../typings/reader-search-backends-strict.d.ts" />

/** @param {{name?: string, message?: string, code?: string} | null} failure */
function pdfSearchUnavailable(failure) {
  const { message = "", name, code } = failure ?? {};
  return [
    name === "TimeoutError", code === "READER_BODY_INTERRUPTED",
    /^(?:HTTP (?:40[348]|410|429|5\d\d)\b|本书集中全文尚未生成$|PDF 全文搜索组件加载失败|全文搜索已取消或加载超时)/.test(message),
    /^(?:Failed to fetch|error loading dynamically imported module|importing a module script failed|NetworkError|Load failed)/i.test(message)
  ].some(Boolean);
}

/** @param {ReaderSearchBackends.Context} readerContext */
export function createReaderSearchBackends(readerContext) {
  /** @param {ReaderSearchBackends.SearchPatch} patch */
  function updateSearchState(patch) {
    return readerContext.readerRuntime.update("search", patch);
  }

  /** @param {number} generation @param {ReaderSearchBackends.Result[]} results */
  function publishSearchResults(generation, results) {
    return readerContext.isReaderGenerationCurrent("search", generation) && updateSearchState({ results });
  }

  /** @param {HTMLElement} view */
  function clearSearchHighlights(view) {
    const marks = view.querySelectorAll("mark.search-match");
    if (!marks.length) return;
    for (const mark of marks) mark.replaceWith(/** @type {string} */ (mark.textContent));
    view.normalize();
  }

  function chapterSearchModule() {
    if (!readerContext.chapterSearchModulePromise)
      readerContext.chapterSearchModulePromise = import("/search/static/reader/search/reader-chapter-search.mjs").catch(
        (error) => {
          readerContext.chapterSearchModulePromise = null;
          // An older Reader document may outlive its lazy module URL. Do not
          // substitute a different build's module into this document.
          const message = error instanceof Error ? error.message : String(error);
          if (/failed to fetch dynamically imported module|importing a module script failed|error loading dynamically imported module/i.test(message))
            throw new Error("全文搜索组件不可用。联网后请刷新阅读页，恢复阅读进度后重试。", { cause: error });
          throw error;
        }
      );
    return readerContext.chapterSearchModulePromise;
  }

  /** @param {string} query @param {number} generation */
  async function searchChapterBook(query, generation) {
    if (!readerContext.chapterSearchConfiguration) throw new Error("本书暂无完整全文搜索索引");
    const module = await chapterSearchModule();
    if (!readerContext.isReaderGenerationCurrent("search", generation)) return;
    if (readerContext.chapterSearchClient?.failed) {
      readerContext.chapterSearchClient.dispose();
      readerContext.chapterSearchClient = null;
    }
    if (!readerContext.chapterSearchClient)
      readerContext.chapterSearchClient = module.createChapterSearch(readerContext.chapterSearchConfiguration);
    const page = await readerContext.chapterSearchClient.search(query, partial => {
      if (!readerContext.isReaderGenerationCurrent("search", generation)) return;
      readerContext.applyChapterSearchPage(partial);
      readerContext.renderFullSearchResults();
      readerContext.fullSearchStatus.textContent = partial.total
        ? `${partial.total} 个结果（正在搜索… ${partial.scanned} / ${partial.chapters} 章）`
        : `正在搜索正文… ${partial.scanned} / ${partial.chapters} 章`;
    });
    if (readerContext.isReaderGenerationCurrent("search", generation)) readerContext.applyChapterSearchPage(page);
  }

  /** @param {ReturnType<ReaderSearchBackends.ChapterModule["chapterTextMap"]>} mapping
   * @param {ReaderSearchBackends.ChapterResult} result */
  function locateChapterMatch(mapping, result) {
    const match = result.snippet.text.slice(
      result.snippet.matchStart,
      result.snippet.matchStart + result.snippet.matchLength
    );
    let start = result.start;
    if (mapping.text.slice(start, start + result.length) !== match) {
      // A browser may repair malformed source HTML differently from HTMLParser.
      // Relocate only by a unique full excerpt; never guess between repeated hits.
      const found = mapping.text.indexOf(result.snippet.text);
      if ([found < 0, mapping.text.indexOf(result.snippet.text, found + 1) >= 0].some(Boolean))
        throw new Error("已加载章节，但未能准确定位这处文字");
      start = found + result.snippet.matchStart;
    }
    return start;
  }

  /** @param {ReaderSearchBackends.ChapterArticle} article @param {string} headText
   * @param {ReaderSearchBackends.TextPart[]} parts @param {number} start @param {number} length */
  function prependChapterHeading(article, headText, parts, start, length) {
    if (start >= headText.length) return;
    const heading = document.createElement("p");
    heading.className = "reader-chapter-search-heading";
    heading.textContent = headText;
    article.prepend(heading);
    parts.unshift({ node: /** @type {Text} */ (heading.firstChild), start, end: Math.min(start + length, headText.length) });
  }

  /** @param {ReaderSearchBackends.ChapterResult} result */
  function selectChapterNavigation(result) {
    const tocIndex = readerContext.navigationState.tocEntries.findIndex((entry) => {
      const item = /** @type {Record<string, unknown>} */ (Object(entry));
      return [typeof entry === "object", entry !== null, "chapterIndex" in item,
        item.chapterIndex === result.chapterIndex].every(Boolean);
    });
    if (tocIndex >= 0) {
      readerContext.updateNavigationState({ currentChapterIndex: tocIndex });
      readerContext.updateTocCurrentMark();
    }
  }

  /** @param {ReaderSearchBackends.ChapterResult} result @param {number} generation */
  async function navigateChapterSearchResult(result, generation) {
    const article = await readerContext.chapterManifestLoader?.(result.chapterIndex);
    if (![Boolean(article), readerContext.isReaderGenerationCurrent("navigation", generation)].every(Boolean)) return false;
    const chapter = /** @type {ReaderSearchBackends.ChapterArticle} */ (article);
    const module = await chapterSearchModule();
    if (!readerContext.isReaderGenerationCurrent("navigation", generation)) return false;
    readerContext.clearFullSearchMarks();
    const textProfile = readerContext.chapterSearchConfiguration?.index.text_profile;
    const mapping = module.chapterTextMap([chapter._chapterSearchHead ?? null, chapter], textProfile);
    const start = locateChapterMatch(mapping, result);
    const parts = mapping.parts(start, start + result.length, chapter);
    const headText = module.chapterTextMap([chapter._chapterSearchHead ?? null], textProfile).text;
    prependChapterHeading(chapter, headText, parts, start, result.length);
    const [mark] = readerContext.highlightTextParts(parts);
    readerContext.chapterScrollAnchors.invalidate();
    /** @type {Element} */ ([mark, chapter].find(Boolean)).scrollIntoView({ block: "center" });
    readerContext.chapterScrollAnchors.remember();
    selectChapterNavigation(result);
    readerContext.updateProgressTools();
    readerContext.scheduleSave();
    return true;
  }

  /** @param {string} query @param {number} generation @param {unknown} error
   * @param {ReaderSearchBackends.Context["pdfDocument"]} pdf */
  async function recoverNativePdfSearch(query, generation, error, pdf) {
    const failure = /** @type {{name?: string, message?: string, code?: string} | null} */ (error);
    if (failure?.name === "AbortError") throw error;
    readerContext.fullSearchController.resetBackendResults();
    // Only availability failures switch backends. Surface invalid manifests,
    // hashes, or shapes rather than silently treating them as unavailable.
    const unavailable = [
      !pdfSearchUnavailable(failure), !pdf, pdf !== readerContext.pdfDocument,
      pdf ? Boolean(pdf._pdfInfo?.readerPageCountPending) : false
    ].some(Boolean);
    if (unavailable) throw error;
    try {
      await readerContext.fullSearchPdfMatches(query, generation);
    } catch (nativeError) {
      // Without confirmed native text, keep the actionable OCR error and
      // let the user retry. Do not mark an OCR book as unsearchable.
      if (/** @type {{code?: string} | null} */ (nativeError)?.code === "READER_TEXT_UNCONFIRMED") throw error;
      throw nativeError;
    }
  }

  /** @param {string} query @param {number} generation @param {ReaderSearchBackends.Context["pdfDocument"]} pdf */
  async function searchConcentratedPdf(query, generation, pdf) {
    let results;
    try {
      results = await readerContext.searchConcentratedPdf(query, generation);
    } catch (error) {
      if (!readerContext.isReaderGenerationCurrent("search", generation)) return;
      await recoverNativePdfSearch(query, generation, error, pdf);
      return;
    }
    publishSearchResults(generation, results);
  }

  /** @param {string} query @param {number} generation */
  async function searchPdfText(query, generation) {
    if ([readerContext.capability.mode === "pdf", !readerContext.ocrManifestUrl].every(Boolean)) {
      await readerContext.fullSearchPdfMatches(query, generation);
      return;
    }
    // Keep the OCR query contract outside the fallback so invalid input is
    // never reinterpreted as a failure of the external index.
    if ([!query, query.length > 2048].some(Boolean)) throw new Error("请输入 1–2048 个字符");
    const pdf = readerContext.capability.mode === "pdf" ? readerContext.pdfDocument : null;
    await searchConcentratedPdf(query, generation, pdf);
  }

  /** @param {string} query @param {number} generation */
  async function searchDomText(query, generation) {
    const html = readerContext.capability.mode === "html";
    const body = html ? readerContext.htmlFrame?.contentDocument?.body : readerContext.content;
    const label = /** @type {string} */ (["阅读位置", "HTML 阅读位置"][Number(html)]);
    publishSearchResults(generation, body
      ? await readerContext.fullSearchDomMatches(body, label, query, generation) : []);
  }

  /** @param {string} query @param {number} generation */
  async function searchReaderText(query, generation) {
    const handlers = {
      pdf: searchPdfText, "pdf-pages": searchPdfText, "epub-chapters": searchChapterBook,
      text: searchDomText, markdown: searchDomText, html: searchDomText
    };
    const handler = handlers[/** @type {keyof typeof handlers} */ (readerContext.capability.mode)];
    if (handler) return handler(query, generation);
    throw new Error("此格式没有可搜索文本");
  }

  return {
    updateSearchState,
    clearSearchHighlights,
    navigateChapterSearchResult,
    searchReaderText
  };
}
