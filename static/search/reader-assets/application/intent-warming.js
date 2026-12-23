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
      readerSessionEntries.set(id, (readerSessionEntries.get(id) || 0) +
        2 * (key.length + (sessionStorage.getItem(key) || "").length));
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
  while (readerSessionEntries.size > 128 || total > 512 * 1024) {
    // Either limit can only be exceeded while an entry remains.
    const oldest = /** @type {string} */ (readerSessionEntries.keys().next().value);
    total -= /** @type {number} */ (readerSessionEntries.get(oldest));
    removeReaderSessionEntry(oldest);
  }
}

/** @param {string} key @param {string | null} value */
function readerSessionItemBytes(key, value) {
  return value ? 2 * (key.length + value.length) : 0;
}

/** @param {string} id @param {unknown} data @param {boolean} [source] */
function cacheReaderMetadata(id, data, source = false) {
  if (!id) return;
  const sourceKey = `reader-source:${id}`, resolveKey = `reader-resolve:${id}`;
  try {
    loadReaderSessionEntries();
    const encoded = JSON.stringify(data);
    const sourceValue = source ? encoded : sessionStorage.getItem(sourceKey);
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
      if (!response.ok || Number(response.headers.get("content-length")) > 1024 * 1024) {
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
          if (size > 1024 * 1024 || controller.signal.aborted) {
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
  if (!urgent || readerWarmupPending.key === key) return false;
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
  return !!data && typeof data.url === "string" && !!data.url;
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
    if (success) {
      rememberReaderWarmup(key, readerId);
    } else {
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
      if (readerId) cacheReaderMetadata(readerId, data);
      finish(true);
    } catch (_) { finish(false); }
  })();
}
/** @param {string} rawUrl @param {boolean} [urgent] */
function warmReaderIntent(rawUrl, urgent = false) {
  if (!rawUrl || document.hidden || !navigator.onLine) return;
  var extension = "", sourceUrl = "", readerId = "";
  try {
    var readerUrl = new URL(rawUrl, location.origin);
    extension = (readerUrl.searchParams.get("ext") || "").toLowerCase();
    sourceUrl = readerUrl.searchParams.get("url") || "";
    readerId = readerUrl.searchParams.get("id") || "";
  } catch (_) { return; }
  const shellAssets = VoiceOfMLReaderResources.shellAssets("/search/static/");
  const engineAssets = VoiceOfMLReaderResources.engineAssets(extension, "/search/static/");
  const controlled = !!(navigator.serviceWorker && navigator.serviceWorker.controller);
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
  if (href.endsWith(".wasm") || /\/pdf-worker-wrapper(?:\.[a-f0-9]+)?\.mjs$/.test(href)) {
    if (href.endsWith(".wasm") && navigator.connection?.saveData) { warmedReaderAssets.delete(href); return; }
    warmReaderEngineBytes(href, href.includes("/djvu-rs-reader/") ? "cors" : "same-origin");
    return;
  }
  const preload = () => {
    const link = document.createElement("link");
    const module = href.endsWith(".mjs") || (href.endsWith(".js") && !engineAssets.includes(href));
    link.rel = module ? "modulepreload" : "preload";
    if (!module) link.as = href.endsWith(".css") ? "style" : "script";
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
  if (shellFile || (controlled && !engineAssets.includes(href))) {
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
    if (target instanceof HTMLElement) warmReaderIntent(target.dataset.readerUrl || target.dataset.readUrl || "",
      event.type === "pointerdown" || event.type === "focusin");
  };
  ["pointerover", "pointerdown", "focusin"].forEach(function(type) { document.addEventListener(type, warm, { passive: true }); });
  var warmShellPending = false;
  var shellWarmTimer = 0;
  var warmShell = () => {
    if (!warmShellPending || document.hidden) return;
    warmShellPending = false;
    if (navigator.connection?.saveData) return;
    warmReaderIntent("/search/static/reader.html");
  };
  /** @param {number} delay */
  var armShellWarm = delay => {
    warmShellPending = true;
    if (shellWarmTimer) clearTimeout(shellWarmTimer);
    shellWarmTimer = setTimeout(() => { shellWarmTimer = 0; warmShell(); }, delay);
  };
  var scheduleShellWarm = () => {
    if (document.readyState === "complete") armShellWarm(2000);
    else window.addEventListener("load", () => armShellWarm(2000), { once: true });
  };
  navigator.serviceWorker?.addEventListener("controllerchange", () => {
    for (const href of VoiceOfMLReaderResources.shellAssets("/search/static/")) warmedReaderAssets.delete(href);
    armShellWarm(1500);
  });
  scheduleShellWarm();
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && warmShellPending && !shellWarmTimer) warmShell();
  });
}

return {
  setup: setupReaderIntentWarming, warmReaderIntent, cancelReaderWarmup, cacheReaderMetadata,
  warmedReaderAssets, readerAssetWarmups, warmedReaderSources, readerWarmupRetryAt,
  get readerWarmupPending() { return readerWarmupPending; }
};
}

globalThis.VoiceOfMLReaderIntentWarming = { create };
})();
