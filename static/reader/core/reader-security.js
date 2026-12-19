(/** @param {import('../../../typings/reader-security-strict').SecurityRoot} root */
function (root) {
  "use strict";
  const LIMITS = Object.freeze({
    documentBytes: 512 * 1024 * 1024,
    imagePageBytes: 64 * 1024 * 1024,
    // PDF is distinct from DjVu and other document formats. Range reads remain
    // preferred for large files to avoid downloading the entire body at once.
    pdfDocumentBytes: 2 * 1024 * 1024 * 1024,
    manifestBytes: 8 * 1024 * 1024,
    pdfPages: 100000,
    chapters: 10000,
    chapterBytes: 8 * 1024 * 1024,
    chapterTotalBytes: 512 * 1024 * 1024
  });
  const HEX64 = /^[0-9a-f]{64}$/;
  const CHAPTER_IMAGE_CODECS = ["png", "jxl", "mixed"];
  const PDF_PAGE_CODECS = ["webp", "jxl", "png", "mixed"];
  const PDF_IMAGE_CODECS = ["jxl", "png", "mixed"];
  const PREVIEW_CODECS = ["png", "jxl", "webp"];
  const INVALID_CHAPTER_PATH = /^[a-z][a-z0-9+.-]*:|\\|(?:^|\/)(?:\.{1,2})?(?:\/|$)/i;
  const PDF_OCR_PATH = /^objects\/[0-9a-f]{2}\/[0-9a-f]{64}\/(?:[0-9a-f]{16}\/)?ocr\/(?:page-[0-9]{6}\.json\.gz|book-text\.json\.gz)$/;
  const PDF_OCR_PAGE_PATH = /^objects\/[0-9a-f]{2}\/[0-9a-f]{64}\/(?:[0-9a-f]{16}\/)?pages\/page-[0-9]{6}\.(?:webp|jxl|png)$/;
  const PDF_OCR_ROOT = /^(objects\/[0-9a-f]{2}\/[0-9a-f]{64}(?:\/[0-9a-f]{16})?)/;
  const OCR_PAGE_MANIFEST_PATH = /^objects\/[0-9a-f]{2}\/[0-9a-f]{64}\/(?:[0-9a-f]{16}\/)?page-manifest\.json$/;

  /** @param {string} code */
  function error(code) {
    return Object.assign(new Error(code), { code });
  }

  /** @param {unknown} value */
  function isString(value) {
    return typeof value === "string";
  }
  /** @param {unknown} value @param {unknown} expected */
  function isExact(value, expected) {
    return value === expected;
  }
  /** @param {unknown} value */
  function isUndefined(value) {
    return value === undefined;
  }
  /** @param {unknown} value */
  function isNonEmptyString(value) {
    return typeof value === "string" && !!value.trim();
  }
  /** @param {unknown} value @param {unknown} max */
  function isNonEmptyStringMax(value, max) {
    return typeof value === "string" && !!value.trim() && value.length <= /** @type {number} */ (max);
  }
  /** @param {unknown} value @param {unknown} max */
  function isStringMax(value, max) {
    return typeof value === "string" && value.length <= /** @type {number} */ (max);
  }
  /** @param {unknown} value */
  function isHex64(value) {
    return typeof value === "string" && HEX64.test(value);
  }
  /** @param {unknown} value */
  function isFinitePositive(value) {
    return Number.isFinite(value) && /** @type {number} */ (value) > 0;
  }
  /** @param {unknown} value */
  function isPositiveInteger(value) {
    return Number.isInteger(value) && /** @type {number} */ (value) > 0;
  }
  /** @param {unknown} value */
  function isPositiveSafeInteger(value) {
    return Number.isSafeInteger(value) && /** @type {number} */ (value) > 0;
  }
  /** @param {unknown} value @param {unknown} max */
  function isPositiveSafeIntegerMax(value, max) {
    return Number.isSafeInteger(value) && /** @type {number} */ (value) > 0 &&
      /** @type {number} */ (value) <= /** @type {number} */ (max);
  }
  /** @param {unknown} value @param {unknown} bounds */
  function isIntegerInRange(value, bounds) {
    const [minimum, maximum] = /** @type {[number, number]} */ (bounds);
    return Number.isInteger(value) && /** @type {number} */ (value) >= minimum &&
      /** @type {number} */ (value) <= maximum;
  }
  /** @param {unknown} value @param {unknown} allowed */
  function isOneOf(value, allowed) {
    return /** @type {readonly unknown[]} */ (allowed).includes(value);
  }
  /** @param {unknown} value @param {unknown} allowed */
  function isOptionalOneOf(value, allowed) {
    return value === undefined || isOneOf(value, allowed);
  }
  /** @param {unknown} value @param {unknown} length */
  function hasLength(value, length) {
    return Array.isArray(value) && value.length === /** @type {number} */ (length);
  }
  /** @param {unknown} value @param {unknown} max */
  function isBoundedArray(value, max) {
    return Array.isArray(value) && value.length <= /** @type {number} */ (max);
  }
  /** @param {unknown} value */
  function isNonEmptyArray(value) {
    return Array.isArray(value) && value.length > 0;
  }
  /**
   * @typedef {(value: unknown, argument: unknown) => boolean} FieldPredicate
   * @typedef {readonly [key: string, predicate: FieldPredicate, argument?: unknown]} FieldSpec
   */
  /** @param {unknown} value @param {readonly FieldSpec[]} fields */
  function fieldsValid(value, fields) {
    const record = /** @type {Record<string, unknown> | null | undefined} */ (value);
    for (const [key, predicate, argument] of fields) {
      if (!predicate(record?.[key], argument)) return false;
    }
    return true;
  }
  /** @param {unknown} value @param {readonly FieldSpec[]} fields @param {string} code */
  function validateFields(value, fields, code) {
    if (!fieldsValid(value, fields)) throw error(code);
  }
  /** @template T @param {readonly T[]} items @param {(item: T) => void} validate */
  function validateEach(items, validate) {
    for (const item of items) validate(item);
  }
  /** @template T @param {readonly T[] | undefined} items @param {number} max @param {(item: T, context: any) => void} validate
   * @param {unknown} context @param {string} code */
  function validateList(items, max, validate, context, code) {
    if (items === undefined) return;
    if (!Array.isArray(items) || items.length > max) throw error(code);
    for (const item of items) validate(item, context);
  }

  /** @template {Response} T @param {T} response @param {number} limit @returns {T} */
  function assertResponseSize(response, limit) {
    const length = Number(response?.headers?.get?.("content-length"));
    if (Number.isFinite(length) && length > limit) throw error("READER_RESOURCE_LIMIT");
    return response;
  }
  function createByteBudget(limit = LIMITS.chapterTotalBytes) {
    if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError("Invalid byte budget");
    let used = 0;
    /** @param {number} bytes */
    function reserve(bytes) {
      if (!Number.isSafeInteger(bytes) || bytes < 0) throw new RangeError("Invalid byte count");
      if (bytes > limit - used) throw error("READER_RESOURCE_LIMIT");
      used += bytes;
    }
    /** @param {number} bytes */
    function release(bytes) {
      if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > used)
        throw new RangeError("Invalid byte release");
      used -= bytes;
    }
    return Object.freeze({
      reserve,
      release,
      get used() {
        return used;
      },
      get remaining() {
        return limit - used;
      }
    });
  }

  /** @param {number} limit @param {import('../../../typings/reader-security-strict').ByteBudget} [budget] */
  function createStreamByteCollector(limit, budget) {
    /** @type {Uint8Array[]} */
    const chunks = [];
    let length = 0, reserved = 0;
    return {
      /** @param {Uint8Array | undefined} value */
      append(value) {
        if (!value?.byteLength) return;
        length += value.byteLength;
        if (length > limit) throw error("READER_RESOURCE_LIMIT");
        budget?.reserve(value.byteLength);
        reserved += value.byteLength;
        chunks.push(value);
      },
      finish() {
        const output = new Uint8Array(length);
        let offset = 0;
        for (const chunk of chunks) {
          output.set(chunk, offset);
          offset += chunk.byteLength;
        }
        return output;
      },
      rollback() {
        if (budget && reserved) budget.release(reserved);
      }
    };
  }

  /** @param {Response} response @param {ReadableStreamDefaultReader<Uint8Array> | undefined} reader @param {unknown} reason */
  function cancelFailedRead(response, reader, reason) {
    return reader ? reader.cancel(reason) : response.body?.cancel?.(reason);
  }

  /** @param {Uint8Array<ArrayBuffer>} bytes @param {number} limit @param {import('../../../typings/reader-security-strict').ByteBudget} [budget] */
  function reserveBufferedBytes(bytes, limit, budget) {
    if (bytes.byteLength > limit) throw error("READER_RESOURCE_LIMIT");
    budget?.reserve(bytes.byteLength);
    return bytes;
  }

  // Failed reads release their reservations; successful reads retain them until
  // the caller releases discarded content. Share one budget across a book.
  /** @param {Response} response @param {number} [limit] @param {import('../../../typings/reader-security-strict').ByteBudget} [budget] */
  async function readBytes(response, limit = LIMITS.documentBytes, budget) {
    let reader, collector;
    try {
      assertResponseSize(response, limit);
      if (!response.body?.getReader)
        return reserveBufferedBytes(new Uint8Array(await response.arrayBuffer()), limit, budget);
      reader = response.body.getReader();
      collector = createStreamByteCollector(limit, budget);
      while (true) {
        const { value, done } = await reader.read();
        if (done) return collector.finish();
        collector.append(value);
      }
    } catch (reason) {
      collector?.rollback();
      try {
        await cancelFailedRead(response, reader, reason);
      } catch (_) {}
      throw reason;
    } finally {
      reader?.releaseLock?.();
    }
  }
  /** @param {Response} response @param {number} [limit] @param {string} [encoding] @param {import('../../../typings/reader-security-strict').ByteBudget} [budget] */
  async function readText(response, limit, encoding = "utf-8", budget) {
    const decoder = new TextDecoder(encoding);
    const bytes = await readBytes(response, limit, budget);
    try {
      return decoder.decode(bytes);
    } catch (reason) {
      budget?.release(bytes.byteLength);
      throw reason;
    }
  }

  /** @param {unknown} path */
  function pdfSourceRoot(path) {
    return typeof path === "string" ? path.split("/").slice(0, 3).join("/") : "";
  }
  /** @param {string} sourceSha */
  function sourceObjectRoot(sourceSha) {
    return `objects/${sourceSha.slice(0, 2)}/${sourceSha}`;
  }

  /** @param {import('../../../typings/reader-security-strict').ChapterCandidate} chapter */
  function validateChapterPath(chapter) {
    const path = chapter.path;
    if (typeof path !== "string" || !path.trim() || INVALID_CHAPTER_PATH.test(path))
      throw error("EPUB_INVALID");
  }

  /** @param {import('../../../typings/reader-security-strict').ChapterCandidate} chapter */
  function chapterDeclaredBytes(chapter) {
    const rawSize = chapter.bytes ?? chapter.size;
    const size = rawSize == null ? 0 : Number(rawSize);
    if (!Number.isFinite(size) || size < 0 || size > LIMITS.chapterBytes)
      throw error("READER_RESOURCE_LIMIT");
    return size;
  }

  /** @param {import('../../../typings/reader-security-strict').ChapterManifestCandidate['chapters']} chapters */
  function validateChapterEntries(chapters) {
    let declaredBytes = 0, expectedIndex = 1;
    for (const chapter of chapters) {
      validateFields(chapter, [["index", isExact, expectedIndex]], "EPUB_INVALID");
      expectedIndex += 1;
      validateChapterPath(chapter);
      declaredBytes += chapterDeclaredBytes(chapter);
    }
    return declaredBytes;
  }

  /** @param {NonNullable<import('../../../typings/reader-security-strict').ChapterManifestCandidate['toc']>[number]} item
   * @param {import('../../../typings/reader-security-strict').ChapterManifestCandidate} manifest */
  function validateChapterTocItem(item, manifest) {
    validateFields(item, [
      ["title", isNonEmptyString],
      ["chapter", isIntegerInRange, [1, manifest.chapters.length]],
      ["depth", isIntegerInRange, [0, 64]],
      ["fragment", isString]
    ], "EPUB_INVALID");
  }

  /** @param {import('../../../typings/reader-security-strict').ChapterManifestCandidate} manifest */
  function validateChapterToc(manifest) {
    validateList(manifest.toc, Infinity, validateChapterTocItem, manifest, "EPUB_INVALID");
  }

  /** @param {unknown} input @returns {import('../../../typings/reader-security-strict').ValidatedChapterManifest} */
  function validateChapterManifest(input) {
    // The candidate is untrusted: the checks below determine what is accepted.
    const manifest = /** @type {import('../../../typings/reader-security-strict').ChapterManifestCandidate} */ (/** @type {unknown} */ (input));
    validateFields(manifest, [
      ["version", isExact, 1],
      ["kind", isExact, "epub-chapters"],
      ["chapters", isNonEmptyArray]
    ], "EPUB_INVALID");
    if (manifest.chapters.length > LIMITS.chapters) throw error("READER_RESOURCE_LIMIT");
    if (validateChapterEntries(manifest.chapters) > LIMITS.chapterTotalBytes)
      throw error("READER_RESOURCE_LIMIT");
    validateChapterToc(manifest);
    if (manifest.search_index?.text_profile !== undefined &&
        manifest.search_index.text_profile !== "dom-text-v1") throw error("EPUB_INVALID");
    return /** @type {import('../../../typings/reader-security-strict').ValidatedChapterManifest} */ (/** @type {unknown} */ (manifest));
  }

  /** @param {unknown} ref */
  function validatePdfImageRef(ref) {
    validateFields(ref, [
      ["sha256", isHex64],
      ["bytes", isPositiveSafeIntegerMax, LIMITS.chapterBytes]
    ], "PDF_MANIFEST_INVALID");
  }
  /** @param {unknown} ref */
  function validatePreviewImageRef(ref) {
    validateFields(ref, [["codec", isOneOf, PREVIEW_CODECS]], "PDF_MANIFEST_INVALID");
  }

  /** @param {import('../../../typings/reader-security-strict').PdfPageManifestCandidate} manifest @param {number} pageCount */
  function validatePdfPageImages(manifest, pageCount) {
    const codec = manifest.codec;
    if (PDF_IMAGE_CODECS.includes(codec)) {
      if (!hasLength(manifest.images, pageCount)) throw error("PDF_MANIFEST_INVALID");
      validateEach(manifest.images, validatePdfImageRef);
    }
    if (!CHAPTER_IMAGE_CODECS.includes(codec)) return;
    validateFields(manifest, [
      ["source_format", isExact, "djvu"],
      ["source_sha256", isHex64]
    ], "PDF_MANIFEST_INVALID");
    if (codec === "mixed") validateEach(manifest.images, validatePreviewImageRef);
  }

  /** @param {NonNullable<import('../../../typings/reader-security-strict').PdfPageManifestCandidate['toc']>[number]} item @param {number} pageCount */
  function validatePdfPageTocItem(item, pageCount) {
    validateFields(item, [
      ["title", isNonEmptyStringMax, 500],
      ["page", isIntegerInRange, [1, pageCount]],
      ["depth", isIntegerInRange, [0, 32]]
    ], "PDF_MANIFEST_INVALID");
  }

  /** @param {import('../../../typings/reader-security-strict').PdfPageManifestCandidate} manifest @param {number} pageCount */
  function validatePdfPageToc(manifest, pageCount) {
    validateList(manifest.toc, 2000, validatePdfPageTocItem, pageCount, "PDF_MANIFEST_INVALID");
  }

  /** @param {unknown} page @param {number} index @param {string} expected @param {string} code */
  function validateOcrPagePath(page, index, expected, code) {
    const path = /** @type {{o?: unknown} | null | undefined} */ (page)?.o;
    const root = typeof path === "string" ? PDF_OCR_ROOT.exec(path)?.[1] || "" : "";
    validateFields(page, [
      ["p", isExact, index + 1],
      ["o", isOcrPagePathFor, { root, expected }]
    ], code);
    return root;
  }
  /** @param {unknown} value @param {unknown} args */
  function isOcrPagePathFor(value, args) {
    const { root, expected } = /** @type {{root: string, expected: string}} */ (args);
    return typeof value === "string" && PDF_OCR_PATH.test(value) &&
      value === `${root}/ocr/page-${expected}.json.gz`;
  }

  /** @param {unknown} value @param {string} format @param {string} root @param {string} expected */
  function validOcrPreviewPath(value, format, root, expected) {
    return typeof value === "string" && PDF_OCR_PAGE_PATH.test(value) &&
      value.endsWith(`/pages/page-${expected}.${format}`) && pdfSourceRoot(value) === pdfSourceRoot(root);
  }
  /** @param {import('../../../typings/reader-security-strict').PdfOcrReferenceCandidate} page
   * @param {"w" | "j" | "r"} field @param {string} format @param {string} root @param {string} expected */
  function isOcrPreviewPath(page, field, format, root, expected) {
    return validOcrPreviewPath(page[field], format, root, expected);
  }
  /** @param {unknown} value @param {unknown} args */
  function isOptionalOcrPreview(value, args) {
    const [format, root, expected] = /** @type {[string, string, string]} */ (args);
    return value === undefined || validOcrPreviewPath(value, format, root, expected);
  }

  /** @param {import('../../../typings/reader-security-strict').PdfOcrManifestCandidate} manifest
   * @param {import('../../../typings/reader-security-strict').PdfOcrReferenceCandidate} page @param {string} root @param {string} expected */
  function validateOcrPngPreview(manifest, page, root, expected) {
    if (page.r === undefined) return;
    if (!isOcrPreviewPath(page, "r", "png", root, expected)) throw error("PDF_OCR_MANIFEST_INVALID");
    validateFields(manifest, [["source_format", isExact, "djvu"]], "PDF_OCR_MANIFEST_INVALID");
    validateFields(page, [
      ["w", isUndefined],
      ["j", isUndefined],
      ["rbucket", isExact, "vomebook/pdf-pages-v2"],
      ["rs", isHex64],
      ["rb", isPositiveSafeInteger]
    ], "PDF_OCR_MANIFEST_INVALID");
  }

  /** @param {import('../../../typings/reader-security-strict').PdfOcrManifestCandidate} manifest
   * @param {import('../../../typings/reader-security-strict').PdfOcrReferenceCandidate} page
   * @param {number} index @param {string} previousRoot */
  function validateOcrManifestPage(manifest, page, index, previousRoot) {
    const expected = String(index + 1).padStart(6, "0");
    const root = validateOcrPagePath(page, index, expected, "PDF_OCR_MANIFEST_INVALID");
    validateFields(page, [
      ["w", isOptionalOcrPreview, ["webp", root, expected]],
      ["j", isOptionalOcrPreview, ["jxl", root, expected]]
    ], "PDF_OCR_MANIFEST_INVALID");
    validateOcrPngPreview(manifest, page, root, expected);
    if (pdfSourceRoot(root) !== sourceObjectRoot(manifest.source_sha256) ||
        (previousRoot && pdfSourceRoot(previousRoot) !== pdfSourceRoot(root)))
      throw error("PDF_OCR_MANIFEST_INVALID");
    return root;
  }

  /** @param {import('../../../typings/reader-security-strict').PdfPageManifestCandidate} manifest @param {number} pageCount */
  function validatePdfPageOcr(manifest, pageCount) {
    if (manifest.ocr === undefined) return;
    validateFields(manifest, [["source_sha256", isHex64]], "PDF_MANIFEST_INVALID");
    if (!hasLength(manifest.ocr, pageCount)) throw error("PDF_MANIFEST_INVALID");
    for (const [index, page] of manifest.ocr.entries()) validatePdfPageOcrEntry(manifest, page, index);
  }

  /** @param {import('../../../typings/reader-security-strict').PdfPageManifestCandidate} manifest
   * @param {import('../../../typings/reader-security-strict').PdfOcrReferenceCandidate} page @param {number} index */
  function validatePdfPageOcrEntry(manifest, page, index) {
    const expected = String(index + 1).padStart(6, "0");
    const root = validateOcrPagePath(page, index, expected, "PDF_MANIFEST_INVALID");
    if (pdfSourceRoot(root) !== sourceObjectRoot(manifest.source_sha256))
      throw error("PDF_MANIFEST_INVALID");
    validateFields(page, [
      ["os", isHex64],
      ["ob", isPositiveSafeInteger]
    ], "PDF_MANIFEST_INVALID");
  }

  /** @param {unknown} input @returns {import('../../../typings/reader-security-strict').ValidatedPdfPageManifest} */
  function validatePdfPageManifest(input) {
    const manifest = /** @type {import('../../../typings/reader-security-strict').PdfPageManifestCandidate} */ (/** @type {unknown} */ (input));
    validateFields(manifest, [
      ["version", isExact, 2],
      ["kind", isExact, "pdf-pages"],
      ["page_count", isPositiveInteger],
      ["pages", isUndefined]
    ], "PDF_MANIFEST_INVALID");
    const pageCount = manifest.page_count;
    if (pageCount > LIMITS.pdfPages) throw error("READER_RESOURCE_LIMIT");
    validateFields(manifest, [["codec", isOptionalOneOf, PDF_PAGE_CODECS]], "PDF_MANIFEST_INVALID");
    validatePdfPageImages(manifest, pageCount);
    validatePdfPageToc(manifest, pageCount);
    validatePdfPageOcr(manifest, pageCount);
    return /** @type {import('../../../typings/reader-security-strict').ValidatedPdfPageManifest} */ (/** @type {unknown} */ (manifest));
  }

  /** @param {import('../../../typings/reader-security-strict').PdfOcrManifestCandidate} manifest */
  function validateOcrManifestPages(manifest) {
    validateFields(manifest, [["page_count", isIntegerInRange, [1, LIMITS.pdfPages]]], "PDF_OCR_MANIFEST_INVALID");
    if (!hasLength(manifest.pages, manifest.page_count)) throw error("PDF_OCR_MANIFEST_INVALID");
    let root = "";
    for (const [index, page] of manifest.pages.entries()) root = validateOcrManifestPage(manifest, page, index, root);
    return root;
  }

  /** @param {unknown} value @param {unknown} root */
  function isOcrBookTextPath(value, root) {
    return typeof value === "string" && PDF_OCR_PATH.test(value) &&
      value.endsWith("/ocr/book-text.json.gz") &&
      pdfSourceRoot(value) === pdfSourceRoot(/** @type {string} */ (root));
  }

  /** @param {import('../../../typings/reader-security-strict').PdfOcrManifestCandidate} manifest @param {string} root */
  function validateOcrBookText(manifest, root) {
    validateFields(manifest.book_text, [
      ["path", isOcrBookTextPath, root],
      ["sha256", isHex64],
      ["bytes", isPositiveSafeInteger]
    ], "PDF_OCR_MANIFEST_INVALID");
  }

  /** @param {import('../../../typings/reader-security-strict').PdfOcrManifestCandidate} manifest @param {string} root */
  function validateOcrPageManifestRef(manifest, root) {
    if (manifest.page_manifest === undefined) return;
    validateFields(manifest.page_manifest, [
      ["path", isOcrPageManifestPath, root]
    ], "PDF_OCR_MANIFEST_INVALID");
  }
  /** @param {unknown} value @param {unknown} root */
  function isOcrPageManifestPath(value, root) {
    return typeof value === "string" && OCR_PAGE_MANIFEST_PATH.test(value) &&
      pdfSourceRoot(value) === pdfSourceRoot(/** @type {string} */ (root));
  }

  /** @param {unknown} input @returns {import('../../../typings/reader-security-strict').ValidatedPdfOcrManifest} */
  function validatePdfOcrManifest(input) {
    const manifest = /** @type {import('../../../typings/reader-security-strict').PdfOcrManifestCandidate} */ (/** @type {unknown} */ (input));
    validateFields(manifest, [
      ["version", isExact, 1],
      ["kind", isExact, "pdf-ocr"],
      ["complete", isExact, true],
      ["source_sha256", isHex64]
    ], "PDF_OCR_MANIFEST_INVALID");
    if (!/layout-v\d+(?:-|$)/.test(String(manifest.profile || "")))
      throw error("PDF_OCR_MANIFEST_INVALID");
    const root = validateOcrManifestPages(manifest);
    validateOcrBookText(manifest, root);
    validateOcrPageManifestRef(manifest, root);
    return /** @type {import('../../../typings/reader-security-strict').ValidatedPdfOcrManifest} */ (/** @type {unknown} */ (manifest));
  }

  /** @param {unknown} box */
  function isInvalidOcrBox(box) {
    if (!hasLength(box, 4)) return true;
    for (const value of /** @type {unknown[]} */ (box)) {
      if (!Number.isFinite(value) || /** @type {number} */ (value) < 0 || /** @type {number} */ (value) > 1)
        return true;
    }
    const [x0, y0, x1, y1] = /** @type {[number, number, number, number]} */ (box);
    return x1 < x0 || y1 < y0;
  }
  /** @param {unknown} box */
  function isValidOcrBox(box) {
    return !isInvalidOcrBox(box);
  }

  /** @param {import('../../../typings/reader-security-strict').PdfOcrPageCandidate['blocks'][number]} block */
  function validateOcrBlock(block) {
    validateFields(block, [
      ["t", isStringMax, 4096],
      ["b", isValidOcrBox]
    ], "PDF_OCR_PAGE_INVALID");
  }

  /** @param {unknown} input @param {number} pageNumber @returns {import('../../../typings/reader-security-strict').ValidatedPdfOcrPage} */
  function validatePdfOcrPage(input, pageNumber) {
    const payload = /** @type {import('../../../typings/reader-security-strict').PdfOcrPageCandidate} */ (/** @type {unknown} */ (input));
    validateFields(payload, [
      ["version", isExact, 1],
      ["kind", isExact, "pdf-ocr-page"],
      ["page", isExact, pageNumber],
      ["blocks", isBoundedArray, 10000],
      ["width", isFinitePositive],
      ["height", isFinitePositive]
    ], "PDF_OCR_PAGE_INVALID");
    validateEach(payload.blocks, validateOcrBlock);
    return /** @type {import('../../../typings/reader-security-strict').ValidatedPdfOcrPage} */ (/** @type {unknown} */ (payload));
  }
  root.VoiceOfMLReaderSecurity = Object.freeze({
    LIMITS,
    assertResponseSize,
    createByteBudget,
    readBytes,
    readText,
    validateChapterManifest,
    validatePdfPageManifest,
    validatePdfOcrManifest,
    validatePdfOcrPage
  });
})(/** @type {import('../../../typings/reader-security-strict').SecurityRoot} */ (typeof self !== "undefined" ? self : globalThis));
