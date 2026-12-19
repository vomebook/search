// Owns intent listeners, speculative requests and the Reader session handoff cache.
(function () {
/** @param {ReaderIntentWarmingDependencies} deps */
function create(deps) {
// Session handoff metadata is expendable; keep recent books within a fixed budget.
/** @type {Map<string, number>} */
const readerSessionEntries = new Map();
let readerSessionInitialized = false;

function loadReaderSessionEntries() {
  if (readerSessionInitialized) return;
  for (let i = 0; i < sessionStorage.length; i++) {
    const key = sessionStorage.key(i);
    if (key === null) continue;
    const match = /^reader-(?:source|resolve):(.+)$/.exec(key);
    if (match) {
      const id = /** @type {string} */ (match[1]);
      readerSessionEntries.set(id, ((() => { const v = (readerSessionEntries.get(id)); return /** @type {any} */ ([() => (0), () => v][Number(Boolean(v))])(); })()) +
        2 * (key.length + ((() => { const v = (sessionStorage.getItem(key)); return /** @type {any} */ ([() => (""), () => v][Number(Boolean(v))])(); })()).length));
    }
  }
  readerSessionInitialized = true;
}

/** @param {string} bookId */
function removeReaderSessionEntry(bookId) {
  sessionStorage.removeItem(`reader-source:${bookId}`);
  sessionStorage.removeItem(`reader-resolve:${bookId}`);
  readerSessionEntries.delete(bookId);
}

function trimReaderSessionEntries() {
  let total = [...readerSessionEntries.values()].reduce((sum, size) => sum + size, 0);
  while ((() => { const v = (readerSessionEntries.size > 128); return /** @type {any} */ ([() => (total > 512 * 1024), () => v][Number(Boolean(v))])(); })()) {
    // Either limit can only be exceeded while an entry remains.
    const oldest = /** @type {string} */ (readerSessionEntries.keys().next().value);
    total -= /** @type {number} */ (readerSessionEntries.get(oldest));
    removeReaderSessionEntry(oldest);
  }
}

/** @param {string} key @param {string | null} value */
function readerSessionItemBytes(key, value) {
  return (() => { const v = (value); return /** @type {any} */ ([() => (0), () => (2 * (key.length + /** @type {any} */ (value).length))][Number(Boolean(v))])(); })();
}

/** @param {string} id @param {unknown} data @param {boolean} [source] */
function cacheReaderMetadata(id, data, source = false) {
  if (!id) return;
  const sourceKey = `reader-source:${id}`, resolveKey = `reader-resolve:${id}`;
  try {
    loadReaderSessionEntries();
    const encoded = JSON.stringify(data);
    const sourceValue = (() => { const v = (source); return /** @type {any} */ ([() => (sessionStorage.getItem(sourceKey)), () => (encoded)][Number(Boolean(v))])(); })();
    const bytes = readerSessionItemBytes(sourceKey, sourceValue) + readerSessionItemBytes(resolveKey, encoded);
    readerSessionEntries.delete(id);
    readerSessionEntries.set(id, bytes);
    trimReaderSessionEntries();
    if (!readerSessionEntries.has(id)) return;
    for (;;) {
      try {
        if (source) sessionStorage.setItem(sourceKey, encoded);
        sessionStorage.setItem(resolveKey, encoded);
        return;
      } catch (_) {
        // A smaller browser quota or other session data may require more eviction.
        const oldest = /** @type {string} */ (readerSessionEntries.keys().next().value);
        removeReaderSessionEntry(oldest);
        if (oldest === id) return;
      }
    }
  } catch (_) { /* Storage can be disabled; Reader can still resolve through the API. */ }
}

/** @type {Set<string>} */
const warmedReaderAssets = new Set();
/** @type {Map<string, AbortController>} */
const readerAssetWarmups = new Map();
/** @param {string} href @param {RequestMode} mode */
function warmReaderEngineBytes(href, mode) {
  const controller = new AbortController();
  const cancel = () => {
    if (readerAssetWarmups.get(href) !== controller) return;
    readerAssetWarmups.delete(href);
    warmedReaderAssets.delete(href);
    controller.abort();
  };
  const hidden = () => { if (document.hidden) cancel(); };
  readerAssetWarmups.set(href, controller);
  const timer = setTimeout(cancel, 8000);
  window.addEventListener("pagehide", cancel);
  window.addEventListener("offline", cancel);
  document.addEventListener("visibilitychange", hidden);
  (async () => {
    try {
      const response = await fetch(href, { mode, credentials: "same-origin", priority: "low", signal: controller.signal });
      if ((() => { const v = (!response.ok); return /** @type {any} */ ([() => (Number(response.headers.get("content-length")) > 1024 * 1024), () => v][Number(Boolean(v))])(); })()) {
        await response.body?.cancel();
        throw new Error("Reader engine warmup response");
      }
      const reader = response.body?.getReader();
      if (!reader) throw new Error("Reader engine warmup body");
      let size = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if ((() => { const v = (size > 1024 * 1024); return /** @type {any} */ ([() => (controller.signal.aborted), () => v][Number(Boolean(v))])(); })()) {
            await reader.cancel();
            throw new Error("Reader engine warmup limit");
          }
        }
      } finally { reader.releaseLock(); }
    } catch (_) { cancel(); }
    finally {
      clearTimeout(timer);
      window.removeEventListener("pagehide", cancel);
      window.removeEventListener("offline", cancel);
      document.removeEventListener("visibilitychange", hidden);
      if (readerAssetWarmups.get(href) === controller) readerAssetWarmups.delete(href);
    }
  })();
}
/** @type {Map<string, {expiresAt: number, metadataStored: boolean}>} */
var warmedReaderSources = new Map();
// Match reader-resolve's metadata freshness without imposing a lifetime quota.
const READER_WARMUP_TTL = 5 * 60 * 1000;
const READER_WARMUP_MAX = 8;
/** @type {{key: string, cancel(superseded?: boolean): void} | null} */
let readerWarmupPending = null;
/** @type {Map<string, number>} */
const readerWarmupRetryAt = new Map();
function cancelReaderWarmup() {
  if (readerWarmupPending) readerWarmupPending.cancel();
}
/** @param {string} key @param {boolean} urgent */
function claimReaderWarmupSlot(key, urgent) {
  if (!readerWarmupPending) return true;
  // A pointer press or keyboard focus on a different book supersedes the
  // single speculative slot. Hover-only transitions keep the existing bound.
  if ((() => { const v = (!urgent); return /** @type {any} */ ([() => (/** @type {any} */ (readerWarmupPending).key === key), () => v][Number(Boolean(v))])(); })()) return false;
  readerWarmupPending.cancel(true);
  // Aborting can synchronously notify listeners. Never displace their task.
  return readerWarmupPending === null;
}

/** @param {string} key @param {string} readerId @param {number} now */
function reuseWarmedReaderSource(key, readerId, now) {
  for (const [sourceKey, entry] of warmedReaderSources) {
    if (now >= entry.expiresAt) warmedReaderSources.delete(sourceKey);
  }
  const warmed = warmedReaderSources.get(key);
  if (!warmed) return false;
  // Reader consumes this handoff. Only infer consumption after a confirmed
  // write; disabled/quota-limited storage must still deduplicate in memory.
  let consumed = false;
  if (readerId && warmed.metadataStored) {
    try { consumed = !sessionStorage.getItem(`reader-resolve:${readerId}`); } catch (_) {}
  }
  warmedReaderSources.delete(key);
  if (!consumed) warmedReaderSources.set(key, warmed);
  return !consumed;
}

/** @param {string} key @param {string} readerId */
function rememberReaderWarmup(key, readerId) {
  let metadataStored = false;
  if (readerId) {
    try { metadataStored = !!sessionStorage.getItem(`reader-resolve:${readerId}`); } catch (_) {}
  }
  warmedReaderSources.delete(key);
  warmedReaderSources.set(key, { expiresAt: Date.now() + READER_WARMUP_TTL, metadataStored });
  while (warmedReaderSources.size > READER_WARMUP_MAX) {
    const oldest = warmedReaderSources.keys().next();
    if (oldest.done) break;
    warmedReaderSources.delete(oldest.value);
  }
  readerWarmupRetryAt.delete(key);
}

/** @param {string} key */
function delayReaderWarmupRetry(key) {
  readerWarmupRetryAt.delete(key);
  readerWarmupRetryAt.set(key, Date.now() + 5000);
  if (readerWarmupRetryAt.size > 64) {
    const oldest = readerWarmupRetryAt.keys().next();
    if (!oldest.done) readerWarmupRetryAt.delete(oldest.value);
  }
}

/** @param {{url?: unknown} | null} data */
function hasReaderWarmupMetadata(data) {
  return (() => { const v = ((() => { const v = (!!data); return /** @type {any} */ ([() => v, () => (typeof /** @type {any} */ (data).url === "string")][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (!!/** @type {any} */ (data).url)][Number(Boolean(v))])(); })();
}

/** @param {string} base @param {string} readerId @param {string} sourceUrl @param {boolean} [urgent] */
function startReaderSourceWarmup(base, readerId, sourceUrl, urgent = false) {
  const key = readerId ? "id:" + readerId : sourceUrl;
  if (!key || !claimReaderWarmupSlot(key, urgent)) return;
  const now = Date.now();
  if (reuseWarmedReaderSource(key, readerId, now)) return;
  if (now < (readerWarmupRetryAt.get(key) || 0)) return;
  const controller = new AbortController();
  const task = { key, cancel(superseded = false) { finish(false, superseded); } };
  /** @param {boolean} success @param {boolean} [superseded] */
  const finish = (success, superseded = false) => {
    if (readerWarmupPending !== task) return;
    clearTimeout(timer);
    readerWarmupPending = null;
    if (success) { rememberReaderWarmup(key, readerId); } else {
      controller.abort();
      if (!superseded) delayReaderWarmupRetry(key);
    }
  };
  readerWarmupPending = task;
  const timer = setTimeout(() => task.cancel(), 8000);
  (async () => {
    try {
      const url = base + (readerId ? "/api/reader-resolve?id=" + encodeURIComponent(readerId)
        : "/api/reader-content?url=" + encodeURIComponent(sourceUrl));
      const response = await fetch(url, { method: readerId ? "GET" : "HEAD", cache: "no-store",
        mode: "cors", signal: controller.signal });
      if (!response.ok) throw new Error("Reader warmup HTTP " + response.status);
      const data = readerId ? await response.json() : null;
      if (readerId && !hasReaderWarmupMetadata(data)) throw new Error("Invalid reader metadata");
      if (readerWarmupPending !== task || controller.signal.aborted) return;
      if (readerId) cacheReaderMetadata(readerId, data); finish(true);
    } catch (_) { finish(false); }
  })();
}
/** @param {string} rawUrl @param {boolean} [urgent] */
function warmReaderIntent(rawUrl, urgent = false) {
  if ((() => { const v = ((() => { const v = (!rawUrl); return /** @type {any} */ ([() => (document.hidden), () => v][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => (!navigator.onLine), () => v][Number(Boolean(v))])(); })()) return;
  var extension = "", sourceUrl = "", readerId = "";
  try {
    var readerUrl = new URL(rawUrl, location.origin);
    extension = ((() => { const v = (readerUrl.searchParams.get("ext")); return /** @type {any} */ ([() => (""), () => v][Number(Boolean(v))])(); })()).toLowerCase();
    sourceUrl = (() => { const v = (readerUrl.searchParams.get("url")); return /** @type {any} */ ([() => (""), () => v][Number(Boolean(v))])(); })();
    readerId = (() => { const v = (readerUrl.searchParams.get("id")); return /** @type {any} */ ([() => (""), () => v][Number(Boolean(v))])(); })();
  } catch (_) { return; }
  const shellAssets = VoiceOfMLReaderResources.shellAssets("/search/static/");
  const engineAssets = VoiceOfMLReaderResources.engineAssets(extension, "/search/static/");
  const controlled = !!((() => { const v = (navigator.serviceWorker); return /** @type {any} */ ([() => v, () => (navigator.serviceWorker.controller)][Number(Boolean(v))])(); })());
  for (const href of shellAssets.concat(engineAssets)) warmReaderAsset(href, engineAssets, controlled);
  startReaderSourceWarmup(deps.apiBase, readerId, sourceUrl, urgent);
  deps.warmConnection();
}

/** @param {string} href @param {string[]} engineAssets @param {boolean} controlled */
function warmReaderAsset(href, engineAssets, controlled) {
  if (warmedReaderAssets.has(href)) return;
  warmedReaderAssets.add(href);
  // ICC XHR and the PDF worker entry omit Origin; DjVu's WASM uses
  // ordinary fetch. Preserve both identities, including HF Vary: Origin.
  if ((() => { const v = (href.endsWith(".wasm")); return /** @type {any} */ ([() => (/\/pdf-worker-wrapper(?:\.[a-f0-9]+)?\.mjs$/.test(href)), () => v][Number(Boolean(v))])(); })()) {
    if ((() => { const v = (href.endsWith(".wasm")); return /** @type {any} */ ([() => v, () => (navigator.connection?.saveData)][Number(Boolean(v))])(); })()) { warmedReaderAssets.delete(href); return; }
    warmReaderEngineBytes(href, (() => { const v = (href.includes("/djvu-rs-reader/")); return /** @type {any} */ ([() => ("same-origin"), () => ("cors")][Number(Boolean(v))])(); })());
    return;
  }
  const preload = () => {
    const link = document.createElement("link");
    const module = (() => { const v = (href.endsWith(".mjs")); return /** @type {any} */ ([() => ((() => { const v = (href.endsWith(".js")); return /** @type {any} */ ([() => v, () => (!engineAssets.includes(href))][Number(Boolean(v))])(); })()), () => v][Number(Boolean(v))])(); })();
    link.rel = (() => { const v = (module); return /** @type {any} */ ([() => ("preload"), () => ("modulepreload")][Number(Boolean(v))])(); })();
    if (!module) link.as = (() => { const v = (href.endsWith(".css")); return /** @type {any} */ ([() => ("script"), () => ("style")][Number(Boolean(v))])(); })();
    link.fetchPriority = "low";
    link.href = href;
    link.addEventListener("error", () => { warmedReaderAssets.delete(href); link.remove(); }, { once: true });
    document.head.appendChild(link);
  };
  const shellFile = href.endsWith("/reader.html");
  // Under SW control, store shell files in its cache first. A repeated link
  // preload is deduplicated after a pre-control warm, leaving classic shell
  // scripts uncached and on the Reader's critical path. The link then reads
  // the cached copy without a second download.
  if ((() => { const v = (shellFile); return /** @type {any} */ ([() => ((() => { const v = (controlled); return /** @type {any} */ ([() => v, () => (!engineAssets.includes(href))][Number(Boolean(v))])(); })()), () => v][Number(Boolean(v))])(); })()) {
    fetch(href, { priority: "low", signal: AbortSignal.timeout(8000) })
      .then(response => {
        if (!response.ok) throw new Error("Reader shell HTTP " + response.status);
        return response.arrayBuffer();
      }).then(() => { if (!shellFile) preload(); })
      .catch(() => warmedReaderAssets.delete(href));
  } else preload();
}

function setupReaderIntentWarming() {
  window.addEventListener("pagehide", cancelReaderWarmup);
  window.addEventListener("offline", cancelReaderWarmup);
  document.addEventListener("visibilitychange", () => { if (document.hidden) cancelReaderWarmup(); });
  /** @param {Event} event */
  var warm = function(event) {
    if (!(event.target instanceof Element)) return;
    if (event.target.closest('[data-action="download"], [data-download]')) return;
    var target = event.target.closest("[data-reader-url], [data-read-url]");
    if (target instanceof HTMLElement) warmReaderIntent((() => { const v = ((() => { const v = (target.dataset.readerUrl); return /** @type {any} */ ([() => (/** @type {any} */ (target).dataset.readUrl), () => v][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => (""), () => v][Number(Boolean(v))])(); })(),
      (() => { const v = (event.type === "pointerdown"); return /** @type {any} */ ([() => (event.type === "focusin"), () => v][Number(Boolean(v))])(); })());
  };
  ["pointerover", "pointerdown", "focusin"].forEach(function(type) { document.addEventListener(type, warm, { passive: true }); });
  var warmShell = () => warmReaderIntent("/search/static/reader.html");
  navigator.serviceWorker?.addEventListener("controllerchange", () => {
    for (const href of VoiceOfMLReaderResources.shellAssets("/search/static/")) warmedReaderAssets.delete(href);
    warmShell();
  });
  setTimeout(warmShell, 1500);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) warmShell(); });
}

return {
  setup: setupReaderIntentWarming, warmReaderIntent, cancelReaderWarmup, cacheReaderMetadata,
  warmedReaderAssets, readerAssetWarmups, warmedReaderSources, readerWarmupRetryAt,
  get readerWarmupPending() { return readerWarmupPending; }
};
}

globalThis.VoiceOfMLReaderIntentWarming = { create };
})();
