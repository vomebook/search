// Search host foundation: constants, preferences, icons, shared UI helpers and network primitives.
const DATA_URL = "/search/data/search_data.json.gz";
const API_BASE = typeof VoiceOfMLReaderResources !== "undefined" && typeof VoiceOfMLReaderResources.apiOrigin === "function" ? VoiceOfMLReaderResources.apiOrigin() : "https://voiceofml-search.hf.space";
const MIRROR_HOST = "hf-mirror.com";

/** @param {string} key */
function readSearchPreference(key) {
  try { return localStorage.getItem(key); } catch (_) { return null; }
}
/** @param {string} key @param {string} value */
function writeSearchPreference(key, value) {
  try { localStorage.setItem(key, value); } catch (_) { /* Preferences are optional. */ }
}
const HF_DATASET_BASE = "https://huggingface.co/datasets";
const WORKER_PROTOCOL_VERSION = 1;
const WORKER_REQUEST_TIMEOUT = 10000;
const WORKER_LOAD_TIMEOUT = 60000;
const SEARCH_REQUEST_TIMEOUT = 10000;
const SEARCH_HEADERS_TIMEOUT = 6000;
const APPEND_REQUEST_TIMEOUT = 5000;
const DOWNLOAD_CHECK_TIMEOUT = 8000;

const ORDERED_EXTENSIONS = VoiceOfMLSearchFileTypes.orderedExtensions;
const FILE_ICON_MAP = VoiceOfMLSearchFileTypes.fileIconMap;

const ICONS = {
  folder: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" width="18" height="18" stroke-linecap="round" stroke-linejoin="round"><path d="M20 20H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2z"/></svg>',
  pdf: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" width="18" height="18" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><path d="M8 17v-6h2a1.5 1.5 0 0 1 0 3H8"/><line x1="13" y1="14" x2="16" y2="14"/><line x1="13" y1="17" x2="16" y2="17"/></svg>',
  doc: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" width="18" height="18" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="8" y1="13" x2="16" y2="13"/><line x1="8" y1="17" x2="14" y2="17"/></svg>',
  book: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" width="18" height="18" stroke-linecap="round" stroke-linejoin="round"><path d="M2 4h6a4 4 0 0 1 4 4v13a3 3 0 0 0-3-3H2z"/><path d="M22 4h-6a4 4 0 0 0-4 4v13a3 3 0 0 1 3-3h7z"/></svg>',
  image: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" width="18" height="18" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/></svg>',
  video: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" width="18" height="18" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="5" width="14" height="14" rx="2"/><path d="M16 10l5-3v10l-5-3z"/></svg>',
  audio: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" width="18" height="18" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V5l11-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="17" cy="16" r="3"/></svg>',
  archive: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" width="18" height="18" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="5" rx="1"/><path d="M5 9v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V9"/><line x1="10" y1="13" x2="14" y2="13"/></svg>',
  code: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" width="18" height="18" stroke-linecap="round" stroke-linejoin="round"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>',
  markdown: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" width="18" height="18" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><path d="M7 17v-6l3 3 3-3v6"/><path d="M16 11v6m-1.5-1.5L16 17l1.5-1.5"/></svg>',
  text: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" width="18" height="18" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="8" y1="11" x2="16" y2="11"/><line x1="8" y1="14" x2="16" y2="14"/><line x1="8" y1="17" x2="13" y2="17"/></svg>',
  ppt: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" width="18" height="18" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 12l3-3 2 2 4-4"/><path d="M12 16v4"/><path d="M8 20h8"/></svg>',
  xls: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" width="18" height="18" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><line x1="3" y1="9.5" x2="21" y2="9.5"/><line x1="3" y1="14.5" x2="21" y2="14.5"/><line x1="9" y1="4" x2="9" y2="20"/><line x1="15" y1="4" x2="15" y2="20"/></svg>',
  file: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" width="18" height="18" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>',
  exe: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" width="18" height="18" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><polyline points="7 9 10 11.5 7 14"/><line x1="12" y1="14" x2="17" y2="14"/></svg>',
  database: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" width="18" height="18" stroke-linecap="round" stroke-linejoin="round"><ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v7c0 1.66 3.58 3 8 3s8-1.34 8-3V5"/><path d="M4 12v7c0 1.66 3.58 3 8 3s8-1.34 8-3v-7"/></svg>',
};

/** @type {HTMLStyleElement | null} */
let sidebarIconStyleSheet = null;

function ensureSidebarIconStyles() {
  if (sidebarIconStyleSheet) return;
  const style = document.createElement("style");
  let css = "";
  for (const [key, markup] of Object.entries(ICONS)) {
    const svg = markup
      .replace("<svg", '<svg xmlns="http://www.w3.org/2000/svg"')
      .replace(/currentColor/g, "#000");
    const data = "data:image/svg+xml," + encodeURIComponent(svg);
    css += `.browser-file-icon.icon-${key}{-webkit-mask-image:url("${data}");mask-image:url("${data}")}`;
  }
  style.textContent = css;
  document.head.appendChild(style);
  sidebarIconStyleSheet = style;
}

/** @param {string} key */
function sidebarIconMarkup(key) {
  ensureSidebarIconStyles();
  return `<span class="browser-file-icon icon-${key}" aria-hidden="true"></span>`;
}

/** @type {Record<string, number>} */
let extensionCounts = {};
/** @type {VoiceOfMLFilterCount[]} */
let repoList = [];
/** @type {string[]} */
let extensionList = [];
/** @type {{available: boolean, count: number, byRepo: Record<string, number>}} */
let readerMetadata = { available: false, count: 0, byRepo: {} };


/** @type {Promise<Response | null> | null} */
let keepalivePending = null;
let lastKeepaliveAt = 0;
const KEEPALIVE_INTERVAL_MS = 45 * 1000;
const KEEPALIVE_MIN_GAP_MS = 30 * 1000;

/** @param {boolean} visible @param {boolean} animate */
function setExactSearchSectionVisible(visible, animate) {
  if (!DOM.exactSearchSection) return;
  if (!animate) DOM.exactSearchSection.style.transition = "none";
  DOM.exactSearchSection.classList.toggle("exact-section-hidden", !visible);
  // A visually collapsed control must not stay keyboard-reachable: otherwise a
  // hidden checkbox can silently change query semantics.
  DOM.exactSearchSection.inert = !visible;
  if (visible) DOM.exactSearchSection.removeAttribute("aria-hidden");
  else DOM.exactSearchSection.setAttribute("aria-hidden", "true");
  if (DOM.exactSearchToggle) DOM.exactSearchToggle.tabIndex = visible ? 0 : -1;
  if (!animate) {
    void DOM.exactSearchSection.offsetHeight;
    DOM.exactSearchSection.style.transition = "";
  }
}

/** @param {VoiceOfMLResultRecord} rec */
function buildRecordLink(rec) {
  const repo = rec.Repo || "";
  return HF_DATASET_BASE + "/" + repo + "/resolve/main/" + encodeRecordPath(buildRecordRelativePath(rec));
}

/** @param {VoiceOfMLResultRecord} rec */
function buildRecordPath(rec) {
  const repo = rec.Repo || "";
  return HF_DATASET_BASE + "/" + repo + "/blob/main/" + encodeRecordPath(buildRecordRelativePath(rec));
}

/** @param {PagesSearchRecord} rec */
function getRecordPath(rec) {
  return rec.Path || buildRecordPath(rec);
}

/** @param {string} url */
function openExternalWindow(url) {
  const popup = window.open(url, "_blank", "noopener,noreferrer");
  if (popup) popup.opener = null;
  return popup;
}

/** @param {string} url @param {number} timeoutMs @param {boolean} [requireOK] */
async function fetchJsonWithTimeout(url, timeoutMs, requireOK = false) {
  var controller = new AbortController();
  var timeoutId = setTimeout(function() { controller.abort(); }, timeoutMs);
  try {
    var resp = await fetch(url, { signal: controller.signal });
    if (!resp.ok) {
      if (requireOK) throw new Error("HTTP " + resp.status);
      return null;
    }
    return await resp.json();
  } finally {
    clearTimeout(timeoutId);
  }
}

/** @param {string} url @param {number} timeoutMs */
async function fetchWithTimeout(url, timeoutMs) {
  var controller = new AbortController();
  var timeoutId = setTimeout(function() { controller.abort(); }, timeoutMs);
  try {
    return await fetch(url, { signal: controller.signal });
  } finally {
    clearTimeout(timeoutId);
  }
}
/** @type {number | undefined} */
let toastTimer;

/** @param {string} msg @param {number} [dur] */
function showToast(msg, dur) {
  announceSearchStatus(msg);
  dur = dur || 2000;
  DOM.toast.textContent = msg;
  DOM.toast.style.display = "";
  DOM.toast.style.animation = "none";
  void DOM.toast.offsetWidth;
  DOM.toast.style.animation = "toast-in 0.2s ease";
  clearTimeout(toastTimer);
  toastTimer = setTimeout(function() {
    DOM.toast.style.display = "none";
  }, dur);
}

// Keep declarations visible to later classic host scripts under isolated type checking.
void { DATA_URL, API_BASE, MIRROR_HOST, readSearchPreference, writeSearchPreference, HF_DATASET_BASE, WORKER_PROTOCOL_VERSION, WORKER_REQUEST_TIMEOUT, WORKER_LOAD_TIMEOUT, SEARCH_REQUEST_TIMEOUT, SEARCH_HEADERS_TIMEOUT, APPEND_REQUEST_TIMEOUT, DOWNLOAD_CHECK_TIMEOUT, ORDERED_EXTENSIONS, FILE_ICON_MAP, ICONS, sidebarIconStyleSheet, ensureSidebarIconStyles, sidebarIconMarkup, extensionCounts, repoList, extensionList, readerMetadata, keepalivePending, lastKeepaliveAt, KEEPALIVE_INTERVAL_MS, KEEPALIVE_MIN_GAP_MS, setExactSearchSectionVisible, buildRecordLink, buildRecordPath, getRecordPath, openExternalWindow, fetchJsonWithTimeout, fetchWithTimeout, toastTimer, showToast };
