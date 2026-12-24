/**
 * @typedef {object} ReaderMediaContext
 * @property {() => void} assertReaderActive
 * @property {HTMLElement} content
 * @property {() => void} markReaderContentReady
 * @property {HTMLElement} status
 * @property {{title: string, restorationReady: boolean}} documentState
 * @property {AbortController} readerAbortController
 * @property {HTMLElement} mediaPanel
 * @property {(seconds: number) => string} formatMediaTime
 * @property {() => void} scheduleMarkerSync
 * @property {() => void} saveProgress
 * @property {HTMLMediaElement | null} mediaElement
 * @property {() => Error} readerAbortError
 * @property {(message: string, code: string) => void} fail
 * @property {{original_extension?: unknown, content_cdn?: unknown} | null} resolvedReaderData
 * @property {string} extension
 * @property {string} downloadUrl
 * @property {string} sourceUrl
 * @property {string} contentUrl
 * @property {(url: string) => boolean} validSource
 * @property {(url: string) => string} readerContentUrl
 * @property {number} READER_PROXY_TIMEOUT_MS
 * @property {(cleanup: () => void) => () => void} trackReaderResource
 * @property {<T>(promise: T | PromiseLike<T>) => Promise<Awaited<T>>} awaitReader
 * @property {(url: string) => Promise<void>} loadScript
 * @property {string} RUFFLE_URL
 * @property {(tasks: Promise<unknown>[]) => {response: Promise<Response>, engines: Promise<unknown>}} prepareReaderDocument
 * @property {(response: Promise<Response>, engines: Promise<unknown>) => Promise<Uint8Array>} readPreparedBytes
 * @property {HTMLElement | null} swfPlayer
 */
/** @param {ReaderMediaContext} readerContext */
export function createReaderMediaFormat(readerContext) {
  const SIGNED_MEDIA_IDLE_TIMEOUT_MS = 6000;
  /** @param {unknown} seconds */
  function formatMediaTime(seconds) {
    if (!Number.isFinite(seconds) || (/** @type {number} */ (seconds)) < 0) return "00:00";
    const total = Math.floor(/** @type {number} */ (seconds)),
      hours = Math.floor(total / 3600),
      minutes = Math.floor((total % 3600) / 60),
      secs = total % 60;
    return `${hours ? `${String(hours).padStart(2, "0")}:` : ""}${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }

  /** @param {Node} image */
  function renderImageDocument(image) {
    readerContext.assertReaderActive();
    readerContext.content.appendChild(image);
    readerContext.markReaderContentReady();
    readerContext.status.textContent = "图片";
  }

  /** @param {string} mode */
  function takeEarlyMedia(mode) {
    if (typeof window === "undefined" || !window.__VOICE_READER_EARLY_MEDIA__) return null;
    const entry = /** @type {{mode: string, media: (HTMLAudioElement | HTMLVideoElement) & {_readerSourceRetry?: boolean, playsInline: boolean}, adopted: boolean}} */ (window.__VOICE_READER_EARLY_MEDIA__);
    if (entry.adopted || entry.mode !== mode || !entry.media || entry.media.parentNode !== readerContext.content) return null;
    entry.adopted = true;
    delete window.__VOICE_READER_EARLY_MEDIA__;
    return entry;
  }

  function mediaSourceUrl() {
    const candidate = readerContext.resolvedReaderData?.content_cdn;
    if (typeof candidate !== "string" || !candidate) return readerContext.contentUrl;
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol !== "https:" || !parsed.hostname.endsWith(".hf.co")) return readerContext.contentUrl;
      const expires = Number(parsed.searchParams.get("Expires"));
      if (!(expires > 0) || expires * 1000 <= Date.now() + 60000) return readerContext.contentUrl;
      return parsed.href;
    } catch (_) {
      return readerContext.contentUrl;
    }
  }

  /** @param {string} mode */
  async function renderMedia(mode) {
    readerContext.assertReaderActive();
    // The host registers only audio/video modes. Keep the original dynamic
    // createElement call: changing or validating mode would alter JS behavior.
    const early = takeEarlyMedia(mode);
    const media = /** @type {(HTMLAudioElement | HTMLVideoElement) & {_readerSourceRetry?: boolean, playsInline: boolean}} */ (early ? early.media : document.createElement(mode));
    media.className = mode === "audio" ? "reader-audio" : "reader-video";
    media.controls = true;
    const mediaLabel = mode === "audio" ? "音频" : "视频";
    media.setAttribute("aria-label", `${readerContext.documentState.title} ${mediaLabel}`);
    media.preload = "metadata";
    if (mode === "video") media.playsInline = true;
    const refresh = () => {
      if (readerContext.readerAbortController.signal.aborted || media._readerSourceRetry) return;
      (/** @type {Element} */ (readerContext.mediaPanel.querySelector(".media-panel-time"))).textContent =
        `${readerContext.formatMediaTime(media.currentTime)} / ${readerContext.formatMediaTime(media.duration)}`;
      readerContext.scheduleMarkerSync();
    };
    for (const type of ["timeupdate", "durationchange", "loadedmetadata"])
      media.addEventListener(type, refresh, { passive: true });
    for (const type of ["pause", "ended", "seeked"])
      media.addEventListener(type, () => {
        refresh();
        readerContext.saveProgress();
      });
    readerContext.mediaElement = media;
    let sourceRetried = false, /** @type {{time: number, playing: boolean, rate: number} | null} */ retryPosition = null,
      /** @type {number | null | undefined} */ idle, /** @type {number | null | undefined} */ deadline,
      settled = false, /** @type {() => void} */ resolveMetadata, /** @type {(reason: unknown) => void} */ rejectMetadata;
    const metadata = /** @type {Promise<void>} */ (new Promise((resolve, reject) => { resolveMetadata = resolve; rejectMetadata = reject; }));
    // Browser clearTimeout also accepts null at runtime; these casts only bridge
    // the DOM library declaration, preserving the original values and calls.
    const clearDeadlines = () => { clearTimeout(/** @type {number | undefined} */ (idle)); clearTimeout(/** @type {number | undefined} */ (deadline)); idle = deadline = null; };
    /** @param {unknown} [error] */
    const finish = (error) => {
      clearDeadlines();
      if (settled) return;
      settled = true;
      if (error) rejectMetadata(error);
      else resolveMetadata();
    };
    /** @param {string} message */
    const failMedia = (message) => {
      if (readerContext.readerAbortController.signal.aborted) return;
      readerContext.saveProgress();
      media._readerSourceRetry = false;
      finish(readerContext.readerAbortError());
      readerContext.fail(message, "READER_MEDIA");
    };
    // The runtime capability helper stringifies unknown metadata; its ambient
    // declaration is narrower. This assertion preserves the original argument.
    const originalMode = VoiceOfMLReader.capability(/** @type {string} */ (readerContext.resolvedReaderData?.original_extension || readerContext.extension)).mode;
    // The generated proxy is not itself a valid source. Verify its input and
    // exact URL instead of broadening the source policy or retrying the dataset URL.
    const directSource = originalMode === mode && readerContext.validSource(readerContext.downloadUrl) ? readerContext.downloadUrl : readerContext.sourceUrl;
    const retryUrl = readerContext.contentUrl;
    let currentSignedSource = false;
    const canRetry = (() => {
      if (!readerContext.validSource(readerContext.sourceUrl) ||
          retryUrl !== readerContext.readerContentUrl(readerContext.sourceUrl)) return false;
      const target = new URL(retryUrl, location.href);
      if (target.href !== new URL(directSource, location.href).href) return true;
      // Native media can retry a transient failure even if playback and
      // download already use the same trusted Bucket proxy. Never add a query
      // parameter or switch to a raw URL to force the retry.
      return target.pathname === "/api/reader-bucket-resource" &&
        !target.username && !target.password && !target.hash && readerContext.validSource(target.href);
    })();
    const retryProxy = () => {
      if (readerContext.readerAbortController.signal.aborted || sourceRetried || !canRetry) return false;
      readerContext.saveProgress();
      retryPosition = readerContext.documentState.restorationReady
        ? {time:media.currentTime, playing:!media.paused, rate:media.playbackRate} : null;
      sourceRetried = true;
      media._readerSourceRetry = true;
      currentSignedSource = false;
      media.src = retryUrl;
      media.load();
      arm();
      return true;
    };
    const arm = () => {
      clearTimeout(/** @type {number | undefined} */ (idle));
      if (media.readyState >= 1) return;
      // Progress can extend the idle budget, but not the metadata-only deadline.
      deadline ||= setTimeout(() => failMedia("媒体信息加载超时，请重试加载或下载原文件。"), readerContext.READER_PROXY_TIMEOUT_MS);
      idle = setTimeout(() => {
        if (idle === null || readerContext.readerAbortController.signal.aborted) return;
        if (!retryProxy()) failMedia("媒体信息加载停顿，请重试加载或下载原文件。");
      }, currentSignedSource ? SIGNED_MEDIA_IDLE_TIMEOUT_MS : 15000);
    };
    const loaded = () => {
      if (retryPosition) {
        if (Number.isFinite(retryPosition.time)) media.currentTime = Number.isFinite(media.duration)
          ? Math.min(retryPosition.time, media.duration) : retryPosition.time;
        media.playbackRate = retryPosition.rate;
        if (retryPosition.playing) media.play().catch(() => {});
        retryPosition = null;
      }
      media._readerSourceRetry = false;
      finish();
      refresh();
    };
    const failed = () => {
      if (readerContext.readerAbortController.signal.aborted) return;
      if (retryProxy()) return;
      failMedia((/** @type {(number | undefined)[]} */ ([3, 4])).includes(media.error?.code)
        ? "媒体加载失败：浏览器可能不支持其编码，或响应无效。请重试加载或下载原文件。"
        : "媒体加载失败，请重试加载，或下载原文件。");
    };
    media.addEventListener("loadedmetadata", loaded);
    media.addEventListener("progress", arm);
    media.addEventListener("error", failed);
    readerContext.trackReaderResource(() => {
      media.removeEventListener("loadedmetadata", loaded);
      media.removeEventListener("progress", arm);
      media.removeEventListener("error", failed);
      finish(readerContext.readerAbortError());
    });
    const source = mediaSourceUrl();
    currentSignedSource = source !== retryUrl;
    if (media.src !== new URL(source, location.href).href) media.src = source;
    if (media.parentNode !== readerContext.content) readerContext.content.appendChild(media);
    arm();
    if (media.readyState >= 1) loaded();
    else if (media.error) failed();
    await readerContext.awaitReader(metadata);
    readerContext.assertReaderActive();
    readerContext.markReaderContentReady();
    readerContext.status.textContent = mediaLabel;
  }

  async function loadSwfDocument() {
    const {response, engines} = readerContext.prepareReaderDocument([readerContext.loadScript(readerContext.RUFFLE_URL)]);
    return readerContext.readPreparedBytes(response, engines);
  }

  /** @param {{version?: unknown}} factory */
  function ruffleWrapsData(factory) {
    const match = typeof factory.version === "string" ? /^(\d+)\.(\d+)\.(\d+)/.exec(factory.version) : null;
    if (!match) return false;
    const major = Number(match[1]), minor = Number(match[2]), patch = Number(match[3]);
    return major > 0 || minor > 7 || (minor === 7 && patch >= 1);
  }

  /** @param {unknown} data */
  async function renderSwf(data) {
    readerContext.assertReaderActive();
    const factory = window.RufflePlayer?.newest?.();
    if (!factory) throw Object.assign(new Error("Ruffle 未加载"), { code: "READER_SWF_ENGINE" });
    const player = factory.createPlayer();
    player.className = "reader-swf";
    player.setAttribute("aria-label", `${readerContext.documentState.title} Flash 内容`);
    player.style.width = "100%";
    player.style.minHeight = "360px";
    readerContext.content.appendChild(player);
    readerContext.swfPlayer = player;
    // Ruffle 0.7.1 and newer wrap data in new Uint8Array(data). Give it the
    // whole buffer to avoid a full-file copy. Preserve the original input for
    // older engines or views that don't span their entire buffer.
    if (ruffleWrapsData(factory) &&
        data instanceof Uint8Array && data.buffer instanceof ArrayBuffer &&
        data.byteOffset === 0 && data.byteLength === data.buffer.byteLength) data = data.buffer;
    await player.ruffle().load({ data });
    readerContext.markReaderContentReady();
    readerContext.status.textContent = "Flash 内容";
  }

  return {
    formatMediaTime,
    renderImageDocument,
    renderMedia,
    loadSwfDocument,
    renderSwf
  };
}
