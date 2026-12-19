// Directory browsing: explicit view and effect ports, owned lifecycle.
(function () {
  /** @param {VoiceOfMLSidebarScrollDependencies} deps */
  function create(deps) {
const SIDEBAR_SCROLL_STORAGE_KEY = deps.storageKey;
const SIDEBAR_SCROLL_LIMIT = 80;
/** @type {Map<string, number>} */
const sidebarScrollPositions = new Map();
let activeSidebarScrollKey = "";
let sidebarScrollFrame = 0;
let sidebarScrollRestoreFrame = 0;
let sidebarScrollRestoring = false;
let sidebarScrollPersistTimer = 0;

/** @param {string | null} repo @param {string} path */
function sidebarScrollKeyFor(repo, path) {
  return (() => { const v = (repo); return /** @type {any} */ ([() => ("global"), () => (`repo:${repo}|path:${(() => { const v = (path); return /** @type {any} */ ([() => (""), () => v][Number(Boolean(v))])(); })()}`)][Number(Boolean(v))])(); })();
}

/** @param {string} key @param {number} top */
function setSidebarScrollPosition(key, top) {
  if ((() => { const v = ((() => { const v = (!key); return /** @type {any} */ ([() => (!Number.isFinite(top)), () => v][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => (top < 0), () => v][Number(Boolean(v))])(); })()) return;
  sidebarScrollPositions.delete(key);
  sidebarScrollPositions.set(key, Math.round(top));
  while (sidebarScrollPositions.size > SIDEBAR_SCROLL_LIMIT) {
    sidebarScrollPositions.delete(/** @type {string} */ (sidebarScrollPositions.keys().next().value));
  }
  scheduleSidebarScrollPersist();
}

function scheduleSidebarScrollPersist() {
  if (sidebarScrollPersistTimer) return;
  sidebarScrollPersistTimer = setTimeout(() => {
    sidebarScrollPersistTimer = 0;
    persistSidebarScrollPositions();
  }, 250);
}

function loadSidebarScrollPositions() {
  try {
    const raw = sessionStorage.getItem(SIDEBAR_SCROLL_STORAGE_KEY);
    if (!raw) return;
    const stored = JSON.parse(raw);
    if ((() => { const v = (!stored); return /** @type {any} */ ([() => (typeof stored !== "object"), () => v][Number(Boolean(v))])(); })()) return;
    for (const [key, value] of Object.entries(stored)) {
      if ((() => { const v = ((() => { const v = (typeof key === "string"); return /** @type {any} */ ([() => v, () => (Number.isFinite(value))][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (value >= 0)][Number(Boolean(v))])(); })()) {
        sidebarScrollPositions.set(key, Math.round(value));
      }
    }
    while (sidebarScrollPositions.size > SIDEBAR_SCROLL_LIMIT) {
      sidebarScrollPositions.delete(/** @type {string} */ (sidebarScrollPositions.keys().next().value));
    }
  } catch (_) {}
}

function persistSidebarScrollPositions() {
  try {
    /** @type {Record<string, number>} */
    const stored = {};
    for (const [key, value] of sidebarScrollPositions) {
      if (value > 0) stored[key] = value;
    }
    sessionStorage.setItem(SIDEBAR_SCROLL_STORAGE_KEY, JSON.stringify(stored));
  } catch (_) {}
}

function rememberSidebarScroll() {
  if ((() => { const v = ((() => { const v = (!deps.content()); return /** @type {any} */ ([() => (!activeSidebarScrollKey), () => v][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => (sidebarScrollRestoring), () => v][Number(Boolean(v))])(); })()) return;
  const top = deps.content().scrollTop;
  if ((() => { const v = (Number.isFinite(top)); return /** @type {any} */ ([() => v, () => (top >= 0)][Number(Boolean(v))])(); })()) setSidebarScrollPosition(activeSidebarScrollKey, top);
}

/** @param {string} key */
function activateSidebarScrollKey(key) {
  if (key === activeSidebarScrollKey) return;
  rememberSidebarScroll();
  activeSidebarScrollKey = key;
}

function restoreSidebarScroll() {
  if ((() => { const v = (!deps.content()); return /** @type {any} */ ([() => (!activeSidebarScrollKey), () => v][Number(Boolean(v))])(); })()) return;
  const target = (() => { const v = (sidebarScrollPositions.get(activeSidebarScrollKey)); return /** @type {any} */ ([() => (0), () => v][Number(Boolean(v))])(); })();
  const max = Math.max(0, deps.content().scrollHeight - deps.content().clientHeight);
  const next = Math.min(target, max);
  sidebarScrollRestoring = true;
  if (Math.abs(deps.content().scrollTop - next) > 1) deps.content().scrollTop = next;
  if (!sidebarScrollRestoreFrame) {
    sidebarScrollRestoreFrame = requestAnimationFrame(() => {
      sidebarScrollRestoreFrame = 0;
      sidebarScrollRestoring = false;
    });
  }
}

function handleSidebarScroll() {
  if ((() => { const v = (sidebarScrollRestoring); return /** @type {any} */ ([() => (sidebarScrollFrame), () => v][Number(Boolean(v))])(); })()) return;
  sidebarScrollFrame = requestAnimationFrame(() => {
    sidebarScrollFrame = 0;
    rememberSidebarScroll();
  });
}

function flushSidebarScroll() {
  rememberSidebarScroll();
  if (sidebarScrollFrame) {
    cancelAnimationFrame(sidebarScrollFrame);
    sidebarScrollFrame = 0;
  }
  if (sidebarScrollPersistTimer) {
    clearTimeout(sidebarScrollPersistTimer);
    sidebarScrollPersistTimer = 0;
  }
  persistSidebarScrollPositions();
}
function install() {
  loadSidebarScrollPositions();
  deps.content().addEventListener("scroll", handleSidebarScroll, { passive: true });
  window.addEventListener("pagehide", flushSidebarScroll);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flushSidebarScroll();
  });
}
    return { keyFor: sidebarScrollKeyFor, activate: activateSidebarScrollKey, remember: rememberSidebarScroll, restore: restoreSidebarScroll, install, positions: sidebarScrollPositions, get activeKey() { return activeSidebarScrollKey; }, get restoring() { return sidebarScrollRestoring; } };
  }
  /** @type {typeof globalThis & {VoiceOfMLSidebarScroll: typeof VoiceOfMLSidebarScroll}} */
  const globals = globalThis;
  globals.VoiceOfMLSidebarScroll = {create};
})();
