(/** @param {import('../../../typings/reader-contract-strict').ContractRoot} root */ function (root) {
  "use strict";
  const spaceOrigin = "https://voiceofml-search.hf.space";
  const bucketResourceEndpoint = "/api/reader-bucket-resource";
  const pdfPagesBucket = "vomebook/pdf-pages-v2";
  const readerAssetsBucket = "vomebook/reader-assets-v2";

  /** @typedef {import('../../../typings/reader-contract-strict').Asset} Asset */
  /** @typedef {import('../../../typings/reader-contract-strict').AssetFields} AssetFields */
  /** @typedef {import('../../../typings/reader-contract-strict').ReaderRecord} ReaderRecord */
  /** @typedef {"pdf" | "chapter"} OpeningKind */

  /** @template [T=string] @param {ReaderRecord} record @param {readonly string[]} keys @returns {T | undefined} */
  function firstValue(record, keys) {
    const values = /** @type {Record<string, T | undefined>} */ (record);
    for (const key of keys) {
      const value = values[key];
      if (value) return value;
    }
    return undefined;
  }

  /** @param {OpeningKind} kind */
  function openingSource(kind) {
    const params = new URLSearchParams(location.search);
    const id = params.get("id");
    const source = (kind === "chapter" && params.get("chapter_manifest")) || params.get("url");
    if (source) return source;
    if (!id) return "";
    for (const key of [`reader-source:${id}`, `reader-resolve:${id}`]) {
      const value = /** @type {import('../../../typings/reader-contract-strict').StoredSource | null} */ (JSON.parse(sessionStorage.getItem(key) || "null"));
      if (value?.url) return (kind === "chapter" && value.chapter_manifest) || value.url;
    }
    return "";
  }

  // Pages serves the reader shell locally but routes relative API sources to Space.
  /** @param {string} source @param {string} base */
  function openingResourceUrl(source, base) {
    return new URL(source.startsWith("/api/") ? spaceOrigin + source : source, base);
  }

  /**
   * @param {URL} url
   * @param {NonNullable<import('../../../typings/reader-contract-strict').ContractRoot["VoiceOfMLReaderSecurity"]>} security
   * @param {OpeningKind} kind
   */
  function startOpeningManifest(url, security, kind) {
    const chapter = kind === "chapter";
    const controller = new AbortController();
    const shortDeadline = !chapter && ["huggingface.co", "hf-mirror.com"].includes(url.hostname);
    const timer = setTimeout(() => controller.abort(), shortDeadline ? 1500 : 10000);
    let disposed = false;
    /** @param {PageTransitionEvent} event */
    const onPageHide = event => { if (!event.persisted) dispose(); };
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      clearTimeout(timer);
      controller.abort();
      root.removeEventListener?.("pagehide", onPageHide);
      if (chapter) root.removeEventListener?.("voice-reader-dispose", dispose);
    };
    const manifest = fetch(url.href, chapter
      ? { signal: controller.signal, priority: "high", credentials: "omit" }
      : { priority: "low", signal: controller.signal })
      .then(async response => {
        const bytes = await security.readBytes(response, security.LIMITS.manifestBytes);
        return new Response(bytes, { status: response.status, statusText: response.statusText, headers: response.headers });
      }).finally(() => clearTimeout(timer));
    manifest.catch(() => {});
    return { preload: { manifestUrl: url.href, manifest, dispose }, onPageHide };
  }

  function preloadPdfOpeningResources() {
    // Classic-script and module consumers share the same in-flight preload.
    if (root.__VOICE_PDF_PRELOAD__) return;
    try {
      const source = openingSource("pdf");
      if (!source) return;
      const url = openingResourceUrl(source, location.origin);
      if (!pdfPageSource(url.href, location.origin, spaceOrigin)) return;
      const security = root.VoiceOfMLReaderSecurity;
      if (!security) return;
      const { preload, onPageHide } = startOpeningManifest(url, security, "pdf");
      root.addEventListener?.("pagehide", onPageHide);
      root.__VOICE_PDF_PRELOAD__ = preload;
    } catch (_) {}
  }

  function preloadChapterOpeningResources() {
    if (root.__VOICE_READER_CHAPTER_PRELOAD__) return;
    try {
      if (!location.pathname.endsWith("/reader.html")) return;
      const url = openingResourceUrl(openingSource("chapter"), location.href);
      if (!isChapterOpeningManifest(url)) return;
      const security = root.VoiceOfMLReaderSecurity;
      if (!security) return;
      const { preload, onPageHide } = startOpeningManifest(url, security, "chapter");
      // Unlike PDF, the chapter preload is visible during listener registration.
      root.__VOICE_READER_CHAPTER_PRELOAD__ = preload;
      root.addEventListener?.("pagehide", onPageHide);
      root.addEventListener?.("voice-reader-dispose", preload.dispose);
    } catch (_) {}
  }

  /** @param {URL} url */
  function isChapterOpeningManifest(url) {
    if (!isBucketResourceUrl(url, location.origin) || hasUrlCredentialsOrFragment(url)) return false;
    const path = bucketResourcePathQuery(url);
    return isBucketPath(path, true) && path.startsWith("chapters/ebook/") && path.endsWith("/chapter-manifest.json");
  }

  const ReaderMode = Object.freeze({
    UNSUPPORTED: 0,
    ORIGINAL: 1,
    CONVERTED: 2,
    PENDING: 3,
    FAILED: 4
  });
  /** @type {Readonly<Record<string, string>>} */
  const modes = Object.freeze({
    pdf: "pdf",
    "pdf-pages": "pdf-pages",
    "image-pages": "image-pages",
    image: "image",
    "epub-chapters": "epub-chapters",
    html: "html",
    htm: "html",
    txt: "text",
    md: "markdown",
    markdown: "markdown",
    vcf: "text",
    ini: "text",
    jpg: "image",
    jpeg: "image",
    png: "image",
    gif: "image",
    bmp: "image",
    tif: "image",
    tiff: "image",
    webp: "image",
    mp3: "audio",
    wav: "audio",
    m4a: "audio",
    flac: "audio",
    mpga: "audio",
    wma: "audio",
    ape: "audio",
    amr: "audio",
    audio: "audio",
    mp4: "video",
    mov: "video",
    video: "video",
    swf: "swf"
  });
  const articleExtensions = Object.freeze([...Object.keys(modes), "djvu"]);
  /** @type {Readonly<Record<string, {toc: boolean, search: boolean, zoom: boolean, bookmarks: boolean, pagination: boolean, media: boolean}>>} */
  const features = Object.freeze({
    pdf: { toc: true, search: true, zoom: true, bookmarks: true, pagination: true, media: false },
    "pdf-pages": {
      toc: true,
      search: true,
      zoom: true,
      bookmarks: true,
      pagination: true,
      media: false
    },
    "image-pages": {
      toc: false,
      search: false,
      zoom: true,
      bookmarks: true,
      pagination: true,
      media: false
    },
    "epub-chapters": {
      toc: true,
      search: true,
      zoom: true,
      bookmarks: true,
      pagination: false,
      media: false
    },
    html: { toc: true, search: true, zoom: true, bookmarks: true, pagination: false, media: false },
    text: {
      toc: false,
      search: true,
      zoom: true,
      bookmarks: true,
      pagination: false,
      media: false
    },
    markdown: {
      toc: true,
      search: true,
      zoom: true,
      bookmarks: true,
      pagination: false,
      media: false
    },
    image: {
      toc: false,
      search: false,
      zoom: true,
      bookmarks: true,
      pagination: false,
      media: false
    },
    audio: {
      toc: false,
      search: false,
      zoom: false,
      bookmarks: true,
      pagination: false,
      media: true
    },
    unsupported: {
      toc: false,
      search: false,
      zoom: false,
      bookmarks: false,
      pagination: false,
      media: false
    },
    video: {
      toc: false,
      search: false,
      zoom: false,
      bookmarks: true,
      pagination: false,
      media: true
    },
    swf: {
      toc: false,
      search: false,
      zoom: false,
      bookmarks: true,
      pagination: false,
      media: true
    }
  });

  /** @param {string | null | undefined} extension */
  function capability(extension) {
    const normalized = String(extension || "").toLowerCase();
    // Native DjVu reuses the paginated document UI but never PDF.js.
    const mode = normalized === "djvu" ? "pdf" : modes[normalized];
    const featureMode = mode || "unsupported";
    return Object.freeze({
      extension: normalized,
      mode: mode || null,
      readerMode: mode ? ReaderMode.ORIGINAL : ReaderMode.UNSUPPORTED,
      article: !!mode,
      features: Object.freeze({ ...features[featureMode] })
    });
  }

  /** @param {unknown} value @param {number} minimum @param {number} maximum @param {number} fallback */
  function clampNumber(value, minimum, maximum, fallback) {
    const numeric = Math.round(Number(value));
    return Number.isFinite(numeric) ? Math.min(maximum, Math.max(minimum, numeric)) : fallback;
  }

  const assetRoot = String.raw`objects/[0-9a-f]{2}/[0-9a-f]{64}/`;
  const v3BucketPathPattern = new RegExp(`^${assetRoot}[0-9a-f]{16}/(?:reading-manifest\\.json|page-map\\.json\\.gz|text-layer-manifest\\.json|text-review-manifest\\.json|text/(?:page-[0-9]{6}\\.json\\.gz|book-text\\.json\\.gz|search-[0-9]{6}-[0-9]{6}\\.json\\.gz|partition-[0-9]{6}-[0-9]{6}-manifest\\.json)|preview/(?:page-[0-9]{6}\\.(?:png|webp|jpeg|svg|jxl)|partition-[0-9]{6}-[0-9]{6}-manifest\\.json))$`);
  const assetVersion = String.raw`(?:[0-9a-f]{16}/)?`;
  const assetPages = String.raw`(?:page-manifest\.json|pages/page-[0-9]{6}\.(?:webp|jxl|png))`;
  const assetOcr = String.raw`(?:ocr-manifest\.json|ocr/(?:page-[0-9]{6}\.json\.gz|book-text\.json\.gz))`;
  const v2ChapterPathPattern = new RegExp(`^chapters/ebook/(?:epub|mobi|azw3|fb2|chm)/[0-9a-f]{64}/[0-9a-f]{16}/(?:chapter-manifest\\.json|epub-search-index\\.json\\.gz|chapters/chapter-[0-9]{4}\\.xhtml|resources/(?!\\.{1,2}(?:/|$))[^/]+(?:/(?!\\.{1,2}(?:/|$))[^/]+)*)$`);
  const bucketPathPattern = new RegExp(`^${assetRoot}${assetVersion}(?:${assetPages}|${assetOcr})$`);
  const staticBucketPathPattern = new RegExp(`^(?:${assetRoot}(?:[0-9a-f]{16}/)?(?:[a-z0-9-]+/)?(?:document\\.(?:html|txt|md|webp|jpg|jpeg|png|gif|bmp|swf)|audio\\.(?:mp3|wav|m4a|flac|mpga)|video\\.(?:mp4|mov))|documents/(?:text|web|spreadsheet|office|pdf)/[a-z0-9_-]+/[0-9a-f]{64}/document\\.(?:txt|md|html|pdf|vcf|ini)|media/(?:audio|video|swf)/[a-z0-9_-]+/[0-9a-f]{64}/(?:audio\\.[a-z0-9]+|video\\.[a-z0-9]+|document\\.swf)|pages/image/(?:jpg|jpeg|png|bmp|tif|tiff|webp|gif)/[0-9a-f]{64}/(?:document\\.webp|page-manifest\\.json|pages/page-[0-9]{6}\\.webp)|derived/[A-Za-z0-9._-]+/[a-z0-9]{32}/document\\.pdf|chapters/ebook/(?:epub|mobi|azw3|fb2|chm)/[0-9a-f]{64}/[0-9a-f]{16}/(?:chapter-manifest\\.json|epub-search-index\\.json\\.gz))$`);
  const imageRoot = String.raw`pages/image/(?:jpg|jpeg|png|bmp|tif|tiff|webp|gif)/[0-9a-f]{64}/`;
  const imageAvifDocumentPathPattern = new RegExp(`^${imageRoot}document\\.avif$`);
  const imageAvifPagePathPattern = new RegExp(`^${imageRoot}pages/page-(?!000000)[0-9]{6}\\.avif$`);
  const versionedBucketPathPattern = new RegExp(`^${assetRoot}[0-9a-f]{16}/(?:${assetPages}|${assetOcr})$`);
  const pageImageFormats = Object.freeze(["webp", "avif"]);
  const pdfDjvuPathPattern = /^objects\/([0-9a-f]{2})\/\1[0-9a-f]{62}\/[0-9a-f]{16}\/document\.djvu$/;
  const pdfDocumentPathPattern = /^objects\/[0-9a-f]{2}\/[0-9a-f]{64}\/[0-9a-f]{16}\/document\.pdf$/;
  const versionedPdfPathPatterns = [versionedBucketPathPattern, v3BucketPathPattern, staticBucketPathPattern];
  const basePdfPathPatterns = [bucketPathPattern, v3BucketPathPattern, staticBucketPathPattern];
  const readerAssetPathPatterns = [staticBucketPathPattern, v2ChapterPathPattern, bucketPathPattern, imageAvifDocumentPathPattern];
  /** @param {string} path @param {readonly RegExp[]} patterns */
  function matchesAny(path, patterns) {
    for (const pattern of patterns) {
      if (pattern.test(path)) return true;
    }
    return false;
  }
  /** @type {Readonly<Record<string, string>>} */
  const assetModes = Object.freeze({
    p: "pdf",
    e: "epub-chapters",
    h: "html",
    t: "txt",
    k: "md",
    i: "webp",
    a: "audio",
    v: "video",
    f: "swf"
  });

  /** @param {string} path @param {boolean} versioned */
  function isPdfBucketPath(path, versioned) {
    return pdfDjvuPathPattern.test(path) || pdfDocumentPathPattern.test(path) ||
      matchesAny(path, versioned ? versionedPdfPathPatterns : basePdfPathPatterns);
  }

  /** @param {string} path @param {boolean} [versioned] @param {string} [bucket] */
  function isBucketPath(path, versioned = false, bucket = pdfPagesBucket) {
    if (bucket === readerAssetsBucket) return matchesAny(path, readerAssetPathPatterns);
    return bucket === pdfPagesBucket && isPdfBucketPath(path, versioned);
  }

  /** @param {URL} url */
  function hasUrlCredentialsOrFragment(url) {
    return Boolean(url.username || url.password || url.hash);
  }

  /** @param {URL} url @param {string} bucketOrigin */
  function isBucketResourceUrl(url, bucketOrigin) {
    return [bucketOrigin, spaceOrigin].includes(url.origin) && url.pathname === bucketResourceEndpoint;
  }

  /** @param {URL} url */
  function bucketResourcePathQuery(url) {
    // Only one path parameter is accepted, with no duplicates or extras.
    return [...url.searchParams.keys()].length === 1 ? url.searchParams.get("path") || "" : "";
  }

  /** @param {URL} url @param {string} bucketOrigin @param {string} bucketName */
  function locatePageManifest(url, bucketOrigin, bucketName) {
    if (hasUrlCredentialsOrFragment(url)) return null;
    if (isBucketResourceUrl(url, bucketOrigin)) {
      return { path: bucketResourcePathQuery(url), rawBucketPrefix: null };
    }
    const rawBucketPrefix = `/buckets/${bucketName}/resolve/`;
    if (url.origin !== "https://huggingface.co" || !url.pathname.startsWith(rawBucketPrefix) || url.search) return null;
    return { path: decodeURIComponent(url.pathname.slice(rawBucketPrefix.length)), rawBucketPrefix };
  }

  // One parser for opening preload, manifest validation and page navigation.
  // Bucket paths require a 16-hex version segment.
  /** @param {string} raw @param {string} base @param {string} bucketOrigin @param {string} [filename] @param {string} [bucketName] @returns {import('../../../typings/reader-contract-strict').PageSource | null} */
  function pdfPageSource(raw, base, bucketOrigin, filename = "page-manifest.json", bucketName = pdfPagesBucket) {
    try {
      const url = new URL(raw, base);
      const manifest = locatePageManifest(url, bucketOrigin, bucketName);
      if (!manifest || !isBucketPath(manifest.path, true, bucketName)) return null;
      const { path, rawBucketPrefix } = manifest;
      if (!["page-manifest.json", "ocr-manifest.json", "reading-manifest.json"].includes(filename) ||
          !path.endsWith(`/${filename}`)) return null;
      const rootPath = path.slice(0, -filename.length - 1);
      const imagePages = bucketName === readerAssetsBucket && filename === "page-manifest.json";
      /** @type {import('../../../typings/reader-contract-strict').PageSource} */
      const source = {
        root: rootPath,
        assetUrl(relativePath) {
          // AVIF pages are not standalone sources. Only an image stream can
          // derive these paths; the renderer supplies the required proxy pins.
          const allowedPath = isBucketPath(relativePath, true, bucketName) ||
            (imagePages && imageAvifPagePathPattern.test(relativePath));
          const prefix = imagePages ? `${rootPath}/pages/` : rootPath.split("/").slice(0, 3).join("/") + "/";
          if (!allowedPath || !relativePath.startsWith(prefix))
            throw new Error("PDF_ASSET_INVALID");
          // Image streams always fetch through the proxy, even with a raw
          // bucket manifest URL.
          const target = rawBucketPrefix && imagePages
            ? new URL(bucketResourceEndpoint, bucketOrigin) : new URL(url.href);
          if (rawBucketPrefix && !imagePages) target.pathname = `${rawBucketPrefix}${relativePath}`;
          else target.searchParams.set("path", relativePath);
          return target.href;
        }
      };
      if (imagePages) {
        source.pageUrl = (page, format = "webp") => {
          if (!Number.isInteger(page) || page < 1 || page > 999999)
            throw new Error("PDF_PAGE_INVALID");
          if (!pageImageFormats.includes(format)) throw new Error("PDF_ASSET_INVALID");
          const filename = `pages/page-${String(page).padStart(6, "0")}.${format}`;
          return source.assetUrl(`${rootPath}/${filename}`);
        };
      }
      return source;
    } catch (_) {
      return null;
    }
  }

  /** @param {string} raw @param {string} base @param {string} bucketOrigin */
  function imagePageSource(raw, base, bucketOrigin) {
    return pdfPageSource(raw, base, bucketOrigin, "page-manifest.json", readerAssetsBucket);
  }

  /** @param {string} bucketBase @param {string} path */
  function bucketAssetUrl(bucketBase, path) {
    return `${bucketBase}?path=${encodeURIComponent(path)}`;
  }

  /** @param {Asset} asset @param {string} bucketBase */
  function pdfDocumentUrl(asset, bucketBase) {
    const { pd, pdb } = asset;
    return typeof pd === "string" && (pdb === readerAssetsBucket || pdb === pdfPagesBucket) &&
      pd.endsWith("/document.pdf") && isBucketPath(pd, true, pdb)
      ? bucketAssetUrl(bucketBase, pd) : "";
  }

  /** @param {Asset} asset @param {string} bucketBase */
  function ocrAssetFields(asset, bucketBase) {
    const path = String(asset.o || "");
    const bucket = [asset.b, asset.ob].includes(pdfPagesBucket);
    if (!path.endsWith("/ocr-manifest.json") || !bucket || !isBucketPath(path, true)) return null;
    return { ReaderOcrManifest: bucketAssetUrl(bucketBase, path), ReaderOcrMode: String(asset.om || "") };
  }

  /** @param {Asset} asset @param {string} path */
  function validateConvertedAsset(asset, path) {
    const validPath = isBucketPath(path, true, String(asset.b || readerAssetsBucket));
    const avif = imageAvifDocumentPathPattern.test(path);
    const mode = /** @type {string} */ (asset.m);
    if (avif && (mode !== "i" || asset.c)) return null;
    const chapterBucket = asset.cb === readerAssetsBucket && v2ChapterPathPattern.test(String(asset.c || ""));
    const invalid = [
      path.endsWith(".djvu"),
      !Object.prototype.hasOwnProperty.call(assetModes, mode),
      !validPath,
      Boolean(asset.cb) && !chapterBucket
    ];
    if (invalid.includes(true)) return null;
    return { mode, avif, chapterBucket };
  }

  /** @param {string} mode @param {string} path @param {boolean} avif */
  function convertedAssetExtension(mode, path, avif) {
    if (mode === "p" && /\/(?:page|reading)-manifest\.json$/.test(path)) return "pdf-pages";
    if (mode === "i") {
      if (path.endsWith("document.webp") || avif) return "image";
      if (path.endsWith("page-manifest.json")) return "image-pages";
    }
    return assetModes[mode];
  }

  /**
   * @param {Asset} asset @param {string} path @param {string} bucketBase
   * @param {ReturnType<typeof ocrAssetFields>} ocr @returns {AssetFields | null}
   */
  function convertedAssetFields(asset, path, bucketBase, ocr) {
    const validated = validateConvertedAsset(asset, path);
    if (!validated) return null;
    const { mode, avif, chapterBucket } = validated;
    if (mode === "e" && !chapterBucket) return ocr;
    const extension = convertedAssetExtension(mode, path, avif);
    const readerExtension = asset.c ? "epub-chapters" : extension;
    if (!readerExtension) return {};
    return {
      ReaderLink: bucketAssetUrl(bucketBase, /** @type {string} */ (chapterBucket ? asset.c : path)),
      ReaderExtension: readerExtension,
      ReaderChapterManifest: asset.c ? bucketAssetUrl(bucketBase, asset.c) : "",
      ReaderOcrManifest: ocr ? ocr.ReaderOcrManifest : "",
      ReaderOcrMode: String(asset.om || ""),
      ReaderPdfDocument: pdfDocumentUrl(asset, bucketBase)
    };
  }

  /** @param {Asset | null | undefined} asset @param {string} bucketBase @param {string} [originalExtension] @returns {AssetFields | null} */
  function assetFields(asset, bucketBase, originalExtension = "") {
    if (!asset) return null;
    const path = String(asset.p || "");
    const ocr = ocrAssetFields(asset, bucketBase);
    if (asset.s === 3) return ocr;
    if (asset.s !== 2) return null;
    if (originalExtension.toLowerCase().replace(/^\./, "") === "djvu") return ocr;
    if (asset.m === "p" && !asset.c && originalExtension && path.endsWith("/page-manifest.json")) {
      const pdfUrl = pdfDocumentUrl(asset, bucketBase);
      return pdfUrl ? { ...ocr, ReaderLink: pdfUrl, ReaderExtension: "pdf" } : ocr;
    }
    return convertedAssetFields(asset, path, bucketBase, ocr);
  }

  /** @param {ReaderRecord} record */
  function readerDestination(record) {
    const originalLink = firstValue(record, ["Link", "link"]);
    const originalExtension = firstValue(record, ["Extension", "extension"]);
    const source = firstValue(record, ["ReaderLink", "readerLink"]) || originalLink;
    const ext = firstValue(record, ["ReaderExtension", "readerExtension"]) || originalExtension || "";
    if (!source || capability(ext).readerMode === ReaderMode.UNSUPPORTED) return null;
    return { originalLink, originalExtension, source, ext };
  }

  /** @param {ReaderRecord} record */
  function readerFolderPath(record) {
    const repo = String(firstValue(record, ["Repo", "repo"]) || "").split("/").pop();
    const folders = /** @type {string | string[] | undefined} */ (firstValue(record, ["Folder", "folder"]));
    const folder = Array.isArray(folders) ? folders.join("/") : "";
    return repo && (folder ? `${repo}/${folder}` : repo);
  }

  /** @param {URLSearchParams} params @param {ReaderRecord} record @param {string | undefined} download */
  function appendReaderQueryMetadata(params, record, download) {
    const path = readerFolderPath(record);
    const extras = {
      download,
      ocr_manifest: firstValue(record, ["ReaderOcrManifest", "readerOcrManifest"]),
      pdf_document: record.ReaderPdfDocument,
      chapter_manifest: firstValue(record, ["ReaderChapterManifest", "readerChapterManifest", "ChapterManifest", "chapterManifest"]),
      return: firstValue(record, ["ReturnUrl", "returnUrl"]),
      path,
      folder_url: record.FolderUrl || record.folderUrl
    };
    for (const [key, value] of Object.entries(extras)) {
      if (value) params.set(key, value);
    }
  }

  /** @param {ReaderRecord | null | undefined} record @param {string} [basePath] */
  function readerUrl(record, basePath) {
    if (!record) return "";
    const destination = readerDestination(record);
    if (!destination) return "";
    const { originalLink, originalExtension, source, ext } = destination;
    const download = firstValue(record, ["DownloadLink", "downloadLink"]);
    const originalSource = download || originalLink || "";
    const title = (firstValue(record, ["File", "name"]) || "") + (originalExtension ? "." + originalExtension : "");
    const base = basePath || "/search/static/reader.html";
    if (/^https:\/\/huggingface\.co\/datasets\/VoiceOfML\//.test(originalSource)) {
      return base + "?" + new URLSearchParams({ id: shortSourceId(originalSource), title, ext });
    }
    const params = new URLSearchParams({ url: source, title, ext });
    appendReaderQueryMetadata(params, record, download);
    return base + "?" + params.toString();
  }
  /** @param {string} value */
  function canonicalSourceUrl(value) {
    // Normalize path bytes, not decoded URLs: %2F must remain distinct from /,
    // and %2528 must never become %28. Query/fragment delimiters stay intact.
    return value.replace(/^(https:\/\/huggingface\.co\/datasets\/VoiceOfML\/)([^?#]*)/, (_, prefix, path) => {
      // Canonical paths need no per-escape replacement. A lowercase/invalid
      // escape, percent-encoded unreserved byte, or raw unsafe character must
      // still take the established normalization and URI-error path below.
      if (!/%(?![0-9A-F]{2})|%(?:2[DE]|3[0-9]|4[1-9A-F]|5[0-9AF]|6[1-9A-F]|7[0-9AE])|[^A-Za-z0-9._~/%-]/.test(path))
        return prefix + path;
      return prefix + path.replace(/%[0-9a-fA-F]{2}|[^A-Za-z0-9._~/-]/gu, /** @param {string} token */ (token) => {
        if (/^%[0-9a-f]{2}$/i.test(token)) {
          const char = String.fromCharCode(parseInt(token.slice(1), 16));
          return /^[A-Za-z0-9._~-]$/.test(char) ? char : token.toUpperCase();
        }
        return encodeURIComponent(token).replace(/[!'()*]/g, (char) =>
          "%" + char.charCodeAt(0).toString(16).toUpperCase());
      });
    });
  }
  const FNV32_MASK = 0xffffffffn;
  /** @param {string} value */
  function shortSourceId(value) {
    // Two 32-bit halves avoid per-byte BigInt multiplication while preserving
    // the exact FNV-1a 64-bit wraparound and the established stable IDs.
    let hash = 1469598103934665603n;
    let high = Number(hash >> 32n), low = Number(hash & FNV32_MASK);
    for (const byte of new TextEncoder().encode(canonicalSourceUrl(value))) {
      low = (low ^ byte) >>> 0;
      const product = low * 435;
      const carry = Math.floor(product / 4294967296);
      high = (Math.imul(high, 435) + Math.imul(low, 256) + carry) >>> 0;
      low = product >>> 0;
    }
    hash = (BigInt(high) << 32n) | BigInt(low);
    return hash.toString(36).padStart(13, "0");
  }

  // Shared by the classic Search host and the Reader before its lazy speech player loads.
  const speechResumePrefix = "reader-speech-resume:";
  const speechHandoff = Object.freeze({
    storageKey: "reader-speech-handoff",
    windowMs: 300000,
    /** @param {{name: string}} frame */
    takeFramePayload(frame) {
      if (!String(frame.name).startsWith(speechResumePrefix)) return "";
      const payload = frame.name.slice(speechResumePrefix.length);
      frame.name = "";
      return payload;
    },
    /** @param {{pending?: boolean, unit?: number, offset?: number, settings?: unknown}} value */
    frameName(value) {
      return speechResumePrefix + JSON.stringify(value.pending
        ? { pending: true, settings: value.settings }
        : { unit: value.unit, offset: value.offset, settings: value.settings });
    }
  });

  root.VoiceOfMLReader = Object.freeze({
    speechHandoff,
    ReaderMode,
    articleExtensions,
    capability,
    features,
    clampNumber,
    assetFields,
    isBucketPath,
    pdfPageSource,
    imagePageSource,
    canonicalSourceUrl,
    shortSourceId,
    readerUrl
  });
  preloadPdfOpeningResources();
  preloadChapterOpeningResources();
})(typeof self !== "undefined" ? self : window);
