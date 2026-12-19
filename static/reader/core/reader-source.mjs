/**
 * @typedef {{[key: string]: unknown}} ReaderMetadata
 * @typedef {{url: URL, prefix: string, bucketPath: string}} AssetFamily
 * @typedef {object} ReaderSourceContext
 * @property {ReaderMetadata | null} resolvedReaderData
 * @property {string} downloadUrl
 * @property {Promise<unknown> | null} readerSourcePromise
 * @property {{title: string}} documentState
 * @property {{disposed: boolean}} readerLifecycle
 * @property {(message: string, duration?: number) => void} showDownloadFeedback
 * @property {(path: string) => string} readerDownloadApiUrl
 * @property {(filename: string, link: string) => string} readerDownloadUrl
 * @property {(dispose: () => void) => () => void} trackReaderResource
 * @property {<T>(promise: Promise<T>) => Promise<T>} awaitReader
 * @property {() => void} assertReaderActive
 * @property {(ms: number) => Promise<void>} waitForReader
 * @property {{requestBuffered: (url: string, timeout: number, limit: number) => Promise<Response>}} readerRequestManager
 * @property {number} READER_PROXY_TIMEOUT_MS
 * @property {string} ocrManifestUrl
 * @property {URLSearchParams} params
 * @property {{update: (key: 'source', value: {metadata: ReaderMetadata | null}) => void}} readerRuntime
 * @property {string} sourceName
 * @property {string} extension
 * @property {(state: {title: string}) => void} updateDocumentState
 * @property {() => boolean} isReaderOverlayFrame
 * @property {string} readerPathLabel
 * @property {URL | null} folderNavigationTarget
 * @property {string} folderReturnUrl
 * @property {HTMLButtonElement} readerPath
 * @param {ReaderSourceContext} readerContext
 */
export function createReaderSource(readerContext) {
  /** @param {unknown} value @returns {value is Record<string, unknown>} */
  function isRecord(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
  }

  /** @param {unknown} value @returns {ReaderMetadata} */
  function parseMetadata(value) {
    if (!isRecord(value)) throw new Error("Invalid reader metadata");
    return value;
  }

  /** @param {unknown} error @param {string} key @returns {string | undefined} */
  function errorField(error, key) {
    if ((typeof error !== "object" || error === null) && typeof error !== "function") return undefined;
    try {
      const value = /** @type {Record<string, unknown>} */ (error)[key];
      return typeof value === "string" ? value : undefined;
    } catch (_) {
      return undefined;
    }
  }
  const pdfPagesBucket = "vomebook/pdf-pages-v2";
  const readerAssetsBucket = "vomebook/reader-assets-v2";
  /** @type {Readonly<Record<string, string>>} */
  const directBucketMap = Object.freeze({
    "/buckets/vomebook/pdf-pages-v2/resolve/": pdfPagesBucket,
    "/buckets/vomebook/reader-assets-v2/resolve/": readerAssetsBucket
  });
  const chapterXhtmlPattern = /\/chapters\/chapter-[0-9]{4}\.xhtml$/i;
  const chapterDocumentPattern = /(?:\/chapters\/chapter-[0-9]{4}\.xhtml|\/epub-search-index\.json\.gz)$/i;
  const chapterManifestPattern = /\/chapter-manifest\.json$/i;
  const anyPathPattern = /^/;

  /** @param {string} path */
  function bucketProxyPath(path) {
    return `/api/reader-bucket-resource?path=${encodeURIComponent(path)}`;
  }

  /** @param {string} raw @param {string} basePath @param {{prefix: string, pattern: RegExp, allowFragment: boolean}} options */
  function resolveTrustedBucketUrl(raw, basePath, options) {
    try {
      const url = new URL(String(raw || ""), `https://bucket.invalid/${basePath}`);
      const path = decodeURIComponent(url.pathname.slice(1));
      const invalid = [
        url.origin !== "https://bucket.invalid",
        Boolean(url.search),
        !options.allowFragment && Boolean(url.hash),
        !path.startsWith(options.prefix),
        !options.pattern.test(path),
        !VoiceOfMLReader.isBucketPath(path, true, readerAssetsBucket)
      ];
      if (invalid.includes(true)) return null;
      return { path, fragment: url.hash };
    } catch (_) {
      return null;
    }
  }

  /** @param {string} url */
  function readerContentUrl(url) {
    try {
      const parsed = new URL(url, "https://voiceofml-search.hf.space");
      if (parsed.origin === "https://voiceofml-search.hf.space" &&
          parsed.pathname === "/api/reader-bucket-resource")
        return parsed.href;
      if (parsed.origin === "https://huggingface.co" &&
          ![parsed.username, parsed.password, parsed.search, parsed.hash].some(Boolean)) {
        const prefix = /^\/buckets\/(vomebook\/(?:pdf-pages-v2|reader-assets-v2))\/resolve\//.exec(parsed.pathname);
        const path = prefix && decodeURIComponent(parsed.pathname.slice(prefix[0].length));
        if (path && VoiceOfMLReader.isBucketPath(path, true, prefix[1]))
          return `https://voiceofml-search.hf.space${bucketProxyPath(path)}`;
      }
    } catch (_) {}
    return `https://voiceofml-search.hf.space/api/reader-content?url=${encodeURIComponent(url)}`;
  }

  /** @param {string} path */
  function readerDownloadApiUrl(path) {
    return `https://voiceofml-search.hf.space${path}`;
  }

  /** @param {string} fallback */
  function readerOriginalFilename(fallback) {
    // Do not infer a filename from the display title: the indexed stem can
    // itself end in the same suffix and can contain meaningful spaces/case.
    const name = readerContext.resolvedReaderData?.filename;
    return typeof name === "string" && name.trim() && !/[\/\\\x00-\x1f\x7f]/.test(name)
      ? name : fallback;
  }

  /** @param {string} filename @param {string} link */
  function readerDownloadUrl(filename, link) {
    return readerContext.readerDownloadApiUrl(`/api/download?file=${encodeURIComponent(readerOriginalFilename(filename || "file"))}&link=${encodeURIComponent(link || "")}`);
  }

  /** @param {Response} response @param {unknown} result */
  function assertDownloadApproved(response, result) {
    const record = isRecord(result);
    const message = record && typeof result.error === "string" && result.error;
    const invalid = [!response.ok, record ? result.ok !== true : true];
    if (invalid.includes(true)) throw new Error(message || "下载检查失败，请重试");
  }

  let readerDownloadAttempt = 0;

  /** @param {Event} event */
  async function startReaderDownload(event) {
    event.preventDefault();
    const button = event.currentTarget;
    if (!(button instanceof Element) || button.hasAttribute("aria-busy")) return;
    const attempt = ++readerDownloadAttempt;
    readerContext.showDownloadFeedback("正在准备下载…", 0);
    const controller = new AbortController();
    let timer;
    button.setAttribute("aria-busy", "true");
    try {
      // ID-only links share the Reader's in-flight resolution, not its render phase.
      if (!readerContext.downloadUrl) await readerContext.readerSourcePromise;
      if (!readerContext.downloadUrl) throw new Error("无法获取原文件地址");
      const filename = readerContext.documentState.title || "file";
      const checkUrl = readerContext.readerDownloadApiUrl(`/api/download/check?link=${encodeURIComponent(readerContext.downloadUrl)}`);
      timer = setTimeout(() => controller.abort(), 8000);
      const response = await fetch(checkUrl, { signal: controller.signal, cache: "no-store" });
      /** @type {unknown} */
      const result = await response.json().catch(() => null);
      assertDownloadApproved(response, result);
      if (readerContext.readerLifecycle.disposed) return;
      const frame = document.createElement("iframe");
      frame.hidden = true;
      frame.setAttribute("aria-hidden", "true");
      frame.setAttribute("sandbox", "allow-downloads");
      frame.src = readerContext.readerDownloadUrl(filename, readerContext.downloadUrl);
      const cleanup = setTimeout(() => frame.remove(), 60000);
      // An attachment goes to the browser; a proxy error loads a document.
      // No DOM access to the (possibly cross-origin) response is needed.
      frame.addEventListener("load", () => {
        clearTimeout(cleanup);
        frame.remove();
        if (attempt === readerDownloadAttempt && !readerContext.readerLifecycle.disposed)
          readerContext.showDownloadFeedback("下载失败，请重试（已发起下载，未收到附件）");
      }, { once: true });
      document.body.appendChild(frame);
      // Request handed off, not server acceptance or download completion.
      readerContext.showDownloadFeedback("已发起下载");
    } catch (error) {
      if (!readerContext.readerLifecycle.disposed) {
        readerContext.showDownloadFeedback(errorField(error, "name") === "AbortError" ? "下载检查超时，请重试" : (errorField(error, "message") || "下载失败，请重试"));
      }
    } finally {
      clearTimeout(timer);
      button.removeAttribute("aria-busy");
    }
  }

  /** @param {string} url */
  function normalizeSourceUrl(url) {
    return url.startsWith("/api/reader-bucket-resource?")
      ? new URL(url, "https://voiceofml-search.hf.space").href
      : url;
  }

  /** @param {unknown} error */
  function isRetryableEarlyResolveError(error) {
    const name = errorField(error, "name");
    return name === "TimeoutError" || name === "TypeError";
  }

  /** @param {string} id */
  async function resolveReaderId(id) {
    const endpoint = `https://voiceofml-search.hf.space/api/reader-resolve?id=${encodeURIComponent(id)}`;
    for (let attempt = 0; attempt < 2; attempt++) {
      let status;
      const early = /** @type {{id: string, promise: Promise<{ok: boolean, status: number, data: unknown}>, dispose: () => void} | null | undefined} */ (window.__VOICE_READER_RESOLVE__);
      if (!attempt && early?.id === id) {
        window.__VOICE_READER_RESOLVE__ = null;
        const untrack = readerContext.trackReaderResource(early.dispose);
        let result;
        try { result = await readerContext.awaitReader(early.promise); }
        catch (error) {
          readerContext.assertReaderActive();
          if (!isRetryableEarlyResolveError(error)) throw error;
          continue;
        }
        finally { untrack(); early.dispose(); }
        if (result.ok) return parseMetadata(result.data);
        status = result.status;
      } else {
        const response = await readerContext.readerRequestManager.requestBuffered(
          endpoint, readerContext.READER_PROXY_TIMEOUT_MS, VoiceOfMLReaderSecurity.LIMITS.manifestBytes);
        if (response.ok) {
          /** @type {unknown} */
          const data = await response.json();
          return parseMetadata(data);
        }
        await response.body?.cancel();
        status = response.status;
      }
      if (![408, 429, 500, 502, 503, 504].includes(status) || attempt)
        throw new Error(`HTTP ${status}`);
      await readerContext.waitForReader(350);
    }
    throw new Error("Reader ID resolution failed");
  }

  function readerDocumentTitle() {
    const title = String(readerContext.resolvedReaderData?.title || readerContext.params.get("title") || readerContext.sourceName).trim();
    const suffix = String(
      readerContext.resolvedReaderData?.original_extension || (readerContext.extension === "pdf-pages" ? "pdf" : readerContext.extension)
    )
      .toLowerCase()
      .replace(/^\./, "");
    return title + (suffix && !title.toLowerCase().endsWith(`.${suffix}`) ? `.${suffix}` : "");
  }

  /** @param {unknown} input */
  function applyReaderMetadata(input) {
    const data = input == null ? null : parseMetadata(input);
    // Reapplying committed metadata refreshes presentation without replacing the record.
    if (data && data !== readerContext.resolvedReaderData)
      readerContext.resolvedReaderData = { ...readerContext.resolvedReaderData, ...data };
    const ocrManifest = data?.ReaderOcrManifest || data?.ocr_manifest;
    if (ocrManifest) readerContext.ocrManifestUrl = /** @type {string} */ (ocrManifest);
    readerContext.readerRuntime.update("source", { metadata: readerContext.resolvedReaderData });
    const value = readerDocumentTitle();
    readerContext.updateDocumentState({ title: value });
    // Prefer the exact original name when metadata supplies it. The display
    // title can omit a repeated suffix or normalize meaningful whitespace.
    const displayName = readerOriginalFilename(value);
    const heading = /** @type {HTMLElement} */ (document.querySelector("#title"));
    if (heading.textContent !== displayName) {
      heading.textContent = displayName;
      heading.scrollLeft = 0;
    }
    heading.title = displayName;
    document.title = displayName;
    if (readerContext.isReaderOverlayFrame())
      window.parent.postMessage({ type: "voice-reader-title", title: document.title }, location.origin);
    applyReaderPathMetadata(readerContext.resolvedReaderData);
  }

  /** @param {string | null | undefined} rawUrl */
  function normalizeReaderReturnUrl(rawUrl) {
    try {
      const target = new URL(rawUrl || "/search/", location.origin);
      const root = [target.origin === location.origin, target.pathname === "/"].every(Boolean);
      return root ? new URL("/search/", location.origin).href : target.href;
    } catch (_) {
      return new URL("/search/", location.origin).href;
    }
  }

  /** @param {URL} target */
  function normalizeFolderTarget(target) {
    const valid = [
      target.origin === location.origin,
      target.pathname === "/search/",
      target.hash.startsWith("#/")
    ];
    if (valid.includes(false)) return false;
    const split = target.hash.indexOf("?");
    const query = new URLSearchParams(split < 0 ? "" : target.hash.slice(split + 1));
    query.delete("path");
    query.delete("folder_self");
    query.delete("folder_subtree");
    query.delete("folder");
    target.hash = "#/" + (query.size ? "?" + query.toString() : "");
    return true;
  }

  function applyExplicitFolderTarget() {
    try {
      const target = new URL(readerContext.folderReturnUrl, location.origin);
      if (!readerContext.folderReturnUrl || !normalizeFolderTarget(target)) return;
      readerContext.folderNavigationTarget = target;
    } catch (_) {}
  }

  /** @param {ReaderMetadata | null} data */
  function updateFolderNavigationTarget(data) {
    readerContext.folderNavigationTarget = null;
    applyExplicitFolderTarget();
    if (!readerContext.folderNavigationTarget && data?.repo) {
      const target = new URL("/search/", location.origin);
      target.hash = "#/";
      readerContext.folderNavigationTarget = target;
    }
  }

  /** @param {string} value */
  function updatePanelPath(value) {
    const panelPath = /** @type {HTMLButtonElement | null} */ (document.querySelector("#reader-panel-path"));
    if (panelPath) {
      const folderLabel = value || "不可用";
      /** @type {Element} */ (panelPath.querySelector(".reader-panel-folder")).textContent = `所在目录：${folderLabel}`;
      const disabled = [!value, !readerContext.folderNavigationTarget].some(Boolean);
      panelPath.disabled = disabled;
      panelPath.setAttribute("aria-label", `${disabled ? "所在目录" : "打开所在目录"}：${folderLabel}`);
      panelPath.title = value;
    }
  }

  /** @param {unknown} input */
  function applyReaderPathMetadata(input) {
    const data = input == null ? null : parseMetadata(input);
    const folderValue = data?.folder;
    const folder = Array.isArray(folderValue) ? folderValue.join("/") : String(folderValue || "");
    const joined = [data?.repo, folder].filter(Boolean).join("/");
    const value = String(
      [data?.path, joined, readerContext.readerPathLabel].find(Boolean) ?? ""
    ).replace(/^\/+|\/+$/g, "");
    updateFolderNavigationTarget(data);
    readerContext.readerPath.textContent = value;
    readerContext.readerPath.hidden = !value;
    readerContext.readerPath.disabled = !readerContext.folderNavigationTarget;
    readerContext.readerPath.setAttribute("aria-label", `筛选文件夹：${value}`);
    updatePanelPath(value);
  }

  /** @param {URL} url */
  function isBucketProxySource(url) {
    const bucketPath = url.searchParams.get("path") || "";
    const shape = [
      url.origin === "https://voiceofml-search.hf.space",
      url.pathname === "/api/reader-bucket-resource",
      url.searchParams.size === 1,
      url.searchParams.has("path")
    ].every(Boolean);
    return shape && (VoiceOfMLReader.isBucketPath(bucketPath, true, pdfPagesBucket) ||
      VoiceOfMLReader.isBucketPath(bucketPath, true, readerAssetsBucket));
  }

  /** @param {URL} url */
  function directBucketPrefix(url) {
    const prefixes = Object.keys(directBucketMap);
    const match = prefixes.find((prefix) => url.pathname.startsWith(prefix));
    const valid = [
      url.protocol === "https:",
      url.hostname === "huggingface.co",
      !url.search,
      Boolean(match)
    ];
    return valid.includes(false) ? null : /** @type {string} */ (match);
  }

  /** @param {string} raw */
  function validSource(raw) {
    try {
      const url = new URL(raw);
      if ([url.username, url.password, url.hash].some(Boolean)) return false;
      if (isBucketProxySource(url)) return true;
      const prefix = directBucketPrefix(url);
      if (prefix) {
        const path = decodeURIComponent(url.pathname.slice(prefix.length));
        return VoiceOfMLReader.isBucketPath(path, true, /** @type {string} */ (directBucketMap[prefix]));
      }
      const valid = [
        url.protocol === "https:",
        ["huggingface.co", "hf-mirror.com"].includes(url.hostname),
        /^\/datasets\/VoiceOfML\/[^/]+\/(resolve|raw)\//.test(url.pathname)
      ];
      return !valid.includes(false);
    } catch (_) {
      return false;
    }
  }

  /** @param {string} raw */
  function readerAssetObjectFamily(raw) {
    try {
      const url = new URL(raw, location.href);
      const bucketPath = url.searchParams.get("path") || "";
      const match = bucketPath.match(/^(chapters\/ebook\/(?:epub|mobi|azw3|fb2|chm)\/[0-9a-f]{64}\/[0-9a-f]{16}\/)/);
      const invalid = [
        url.origin !== "https://voiceofml-search.hf.space",
        url.pathname !== "/api/reader-bucket-resource",
        Boolean(url.hash),
        url.searchParams.size !== 1,
        !url.searchParams.has("path"),
        !match,
        !VoiceOfMLReader.isBucketPath(bucketPath, true, readerAssetsBucket)
      ];
      if (invalid.includes(true)) return null;
      const prefix = /** @type {string} */ (/** @type {RegExpMatchArray} */ (match)[1]);
      return { url, prefix, bucketPath };
    } catch (_) {
      return null;
    }
  }

  /** @type {Array<{raw: string, family: AssetFamily} | null | undefined>} */
  const familyCache = [null, null];

  // The rewrite pass resolves many attributes against the same two bases.
  // Keep just the latest validated manifest and chapter bases. Only reuse
  // exact absolute URLs: relative inputs still depend on location.href.
  /** @param {string} raw @param {boolean} isManifest */
  function chapterAssetFamily(raw, isManifest) {
    const slot = Number(isManifest);
    const cached = familyCache[slot];
    if (cached && raw === cached.raw) return cached.family;
    const family = readerAssetObjectFamily(raw);
    if (family && raw === family.url.href) familyCache[slot] = { raw, family };
    return family;
  }

  /** @param {string} raw */
  function trustedReaderAssetManifestUrl(raw) {
    const family = chapterAssetFamily(raw, true);
    return family && chapterManifestPattern.test(family.bucketPath)
      ? family.url.href
      : null;
  }

  /** @param {string} raw @param {string} base */
  function trustedChapterUrl(raw, base) {
    const manifest = chapterAssetFamily(base, true);
    if (!manifest || !chapterManifestPattern.test(manifest.bucketPath)) return null;
    const resolved = resolveTrustedBucketUrl(raw, manifest.bucketPath, {
      prefix: manifest.prefix,
      pattern: chapterDocumentPattern,
      allowFragment: false
    });
    return resolved
      ? `${manifest.url.origin}${bucketProxyPath(resolved.path)}`
      : null;
  }

  /** @param {string} raw @param {string} base @param {string} manifestBase */
  function trustedChapterReferenceUrl(raw, base, manifestBase) {
    const family = chapterAssetFamily(manifestBase, true);
    const current = chapterAssetFamily(base, false);
    if (!family || !current) return null;
    const resolved = resolveTrustedBucketUrl(raw, current.bucketPath, {
      prefix: family.prefix,
      pattern: chapterXhtmlPattern,
      allowFragment: true
    });
    if (!resolved) return null;
    return {
      url: `${family.url.origin}${bucketProxyPath(resolved.path)}`,
      fragment: resolved.fragment
    };
  }

  /** @param {string} raw @param {string} base @param {string} manifestBase */
  function trustedChapterResourceUrl(raw, base, manifestBase) {
    const value = String(raw || "").trim();
    if ([!value, /^(?:data:|mailto:|tel:|javascript:)/i.test(value)].includes(true)) return null;
    // Chapters and resources can be siblings within the manifest's asset directory.
    const family = chapterAssetFamily(manifestBase, true);
    const current = chapterAssetFamily(base, false);
    if (!family || !current) return null;
    const resolved = resolveTrustedBucketUrl(value, current.bucketPath, {
      prefix: family.prefix,
      pattern: anyPathPattern,
      allowFragment: false
    });
    if (!resolved) return null;
    return `${family.url.origin}${bucketProxyPath(resolved.path)}`;
  }

  return {
    readerContentUrl,
    readerDownloadApiUrl,
    readerDownloadUrl,
    startReaderDownload,
    normalizeSourceUrl,
    resolveReaderId,
    applyReaderMetadata,
    normalizeReaderReturnUrl,
    validSource,
    trustedReaderAssetManifestUrl,
    trustedChapterUrl,
    trustedChapterReferenceUrl,
    trustedChapterResourceUrl
  };
}
