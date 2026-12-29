(function (root) {
  "use strict";
  // The search document outlives an overlay. Its store can finish a progress
  // transaction after the Reader iframe has already been detached.
  /** @type {Promise<ReaderStoreApi> | null} */
  let progressStorePromise = null;
  /** @type {Map<string, ReaderStoreApi>} */
  const progressStores = new Map();
  /** @param {string} url @param {string | undefined} version @returns {Promise<ReaderStoreApi | undefined>} */
  function progressStore(url, version) {
    const key = (version || "unversioned") + "|" + url;
    if (progressStores.has(key)) return Promise.resolve(progressStores.get(key));
    if (root.VoiceOfMLReaderStore && (root.VoiceOfMLReaderStore.STORE_VERSION || "") === (version || ""))
      return Promise.resolve(root.VoiceOfMLReaderStore);
    if (progressStorePromise) return progressStorePromise.catch(() => null).then(() => progressStore(url, version));
    progressStorePromise = /** @type {Promise<ReaderStoreApi>} */ (new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = url;
      if (version) script.dataset.readerStoreVersion = version;
      script.onload = () => root.VoiceOfMLReaderStore ? resolve(root.VoiceOfMLReaderStore) : reject(new Error("Reader store unavailable"));
      script.onerror = () => reject(new Error("Reader store unavailable"));
      document.head.append(script);
    })).then(store => { progressStores.set(key, store); progressStorePromise = null; return store; },
      error => { progressStorePromise = null; throw error; });
    return progressStorePromise;
  }
  /** @param {string} readerPath @param {{resume?: (url: string) => void; close?: () => void}} [options] */
  function createNavigation(readerPath, options = {}) {
    const historyTabStorageKey = "voice-search-history-tab";
    const historyVersion = 2;
    let fallbackHistoryTabId = "";
    function randomHistoryId() {
      try {
        if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function")
          return crypto.randomUUID();
        if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
          const values = new Uint32Array(4);
          crypto.getRandomValues(values);
          return Array.from(values, value => value.toString(16).padStart(8, "0")).join("");
        }
      } catch (_) {}
      return Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);
    }
    function historyTabId() {
      if (fallbackHistoryTabId) return fallbackHistoryTabId;
      try {
        const stored = sessionStorage.getItem(historyTabStorageKey);
        if (stored) { fallbackHistoryTabId = stored; return stored; }
        const created = randomHistoryId();
        sessionStorage.setItem(historyTabStorageKey, created);
        fallbackHistoryTabId = created;
        return created;
      } catch (_) {
        fallbackHistoryTabId = "memory-" + randomHistoryId();
        return fallbackHistoryTabId;
      }
    }
    function readerSearchPath() {
      return readerPath.slice(0, -"static/reader.html".length) || "/";
    }
    function defaultSearchUrl() {
      return new URL(readerSearchPath(), location.origin).href;
    }
    function topLocationIsSearchDocument() {
      const pathname = location.pathname;
      if (pathname === readerPath) return false;
      if (readerPath.startsWith("/search/")) return pathname === "/search/" || pathname === "/search/index.html";
      const parts = pathname.split("/").filter(Boolean);
      return parts.length <= 1 && !["static", "api", "reader", "reader.html"].includes(parts[0] || "");
    }
    /** @param {string} [rawUrl] */
    function stripReaderParam(rawUrl) {
      const url = new URL(rawUrl || location.href, location.origin);
      url.searchParams.delete("reader");
      return url.href;
    }
    const readerIdPattern = /^[A-Za-z0-9_-]{1,128}$/;
    /** @param {URL} url */
    function readerShareId(url) {
      const id = url.searchParams.get("id");
      return id && readerIdPattern.test(id) ? id : "";
    }
    /** @param {string} readerId */
    function readerUrlForId(readerId) {
      const url = new URL(readerPath, location.origin);
      url.searchParams.set("id", readerId);
      return url;
    }
    /** @param {string | undefined} baseSearchUrl @param {string} readerId */
    function readerEntryUrl(baseSearchUrl, readerId) {
      if (!readerIdPattern.test(readerId)) throw new Error("Invalid reader share id");
      const base = new URL(baseSearchUrl || defaultSearchUrl(), location.origin);
      base.searchParams.delete("reader");
      base.searchParams.set("reader", readerId);
      return base.href;
    }
    function readerParamUrl() {
      try {
        const raw = new URL(location.href).searchParams.get("reader");
        if (!raw || !readerIdPattern.test(raw)) return null;
        return readerUrlForId(raw);
      } catch (_) { return null; }
    }
    /** @param {unknown} state */
    function isOwnedReaderState(state) {
      if (!state || typeof state !== "object") return false;
      const candidate = /** @type {{voiceReaderOverlay?: unknown; navVersion?: unknown; navTabId?: unknown; navEntryId?: unknown; readerUrl?: unknown; searchUrl?: unknown}} */ (state);
      if (candidate.voiceReaderOverlay !== true || candidate.navVersion !== historyVersion ||
          candidate.navTabId !== historyTabId() || typeof candidate.navEntryId !== "string" || !candidate.navEntryId ||
          typeof candidate.readerUrl !== "string" || typeof candidate.searchUrl !== "string") return false;
      try {
        if (!topLocationIsSearchDocument()) return false;
        const reader = parse(candidate.readerUrl);
        const readerId = readerShareId(reader);
        const locationReader = readerParamUrl();
        if (!readerId || !locationReader || readerShareId(locationReader) !== readerId) return false;
        const base = new URL(candidate.searchUrl, location.origin);
        if (base.origin !== location.origin || base.pathname === readerPath) return false;
        return readerEntryUrl(candidate.searchUrl, readerId) === location.href;
      } catch (_) { return false; }
    }
    /** @param {string | null} [entryId] */
    function pruneStaleSession(entryId = null) {
      try {
        const record = /** @type {{navVersion?: unknown; navTabId?: unknown; navEntryId?: unknown} | null} */ (saved());
        if (!record || typeof record !== "object") return;
        if (record.navVersion !== historyVersion || record.navTabId !== historyTabId() ||
            (entryId !== null && record.navEntryId !== entryId))
          sessionStorage.removeItem(sessionKey);
      } catch (_) {}
    }
    function readerStoreScriptUrl() {
      const script = frame?.contentDocument?.querySelector('script[src*="/reader/core/reader-store"]');
      const url = new URL(script?.getAttribute("src") || readerPath.replace(/reader\.html$/, "reader/core/reader-store.js"), location.origin);
      const prefix = readerPath.slice(0, -"reader.html".length) + "reader/core/";
      if (url.origin !== location.origin || !url.pathname.startsWith(prefix) ||
          !/^reader-store(?:\.[0-9a-f]{12})?\.js$/.test(url.pathname.slice(prefix.length))) return null;
      return url;
    }
    /** @param {{url?: unknown; closeTime?: unknown} | null | undefined} progress */
    function persistProgress(progress) {
      if (!progress || typeof progress.url !== "string" || !progress.url) return;
      let readerStoreUrl;
      try { readerStoreUrl = readerStoreScriptUrl(); }
      catch (_) { return; }
      if (!readerStoreUrl) return;
      const { closeTime, ...snapshot } = progress;
      const entry = { ...snapshot, url: progress.url, lastReadAt: Number.isFinite(closeTime) ? closeTime : Date.now() };
      const version = /^reader-store\.([0-9a-f]{12})$/.exec(
        /** @type {string} */ (readerStoreUrl.pathname.split("/").pop()).replace(/\.js$/, "")
      )?.[1];
      progressStore(readerStoreUrl.href, version).then(store => /** @type {ReaderStoreApi} */ (store).put(entry)).catch(error => console.warn("Reader progress was not saved", error));
    }
    /** @type {HTMLIFrameElement | null} */
    let frame = null;
    let revision = 0;
    /** @type {HTMLElement | null} */
    let returnFocus = null;
    /** @type {{element: Element; inert: boolean; ariaHidden: string | null}[]} */
    let background = [];
    /** @type {HTMLDivElement | null} */
    let opening = null;
    /** @type {(() => void) | null} */
    let releaseOpening = null;
    // The outer search document owns the browser tab. Only the active Reader
    // may change its title; restore it on dismiss, including parked speech.
    /** @type {string | null} */
    let searchTitle = null;
    let titleDismissed = false;
    // A fresh object identifies each mount, even when reusing a parked frame.
    /** @type {{frame: HTMLIFrameElement; url: string; title: string; deferred: boolean} | null} */
    let titleMount = null;
    let reusedMount = false;
    function restoreTitle() {
      if (searchTitle !== null) document.title = searchTitle;
    }
    /** @param {HTMLIFrameElement} target @param {unknown} title */
    function showTitle(target, title) {
      if (frame !== target || titleDismissed || typeof title !== "string" || !title.trim()) return;
      target.title = title;
      if (titleMount?.frame === target) {
        titleMount.title = title;
        if (titleMount.deferred) return;
      }
      if (document.title === title) return;
      document.title = title;
    }
    /** @param {URL} url */
    function initialTitle(url) {
      const title = url.searchParams.get("title");
      return title && title.trim() ? title : "";
    }
    // A Reader closed while reading aloud stays alive, hidden, with a small
    // player on the search page; reopening the same book without a target reuses it.
    /** @type {{frame: HTMLIFrameElement; bar: HTMLDivElement; key: string; timer: number} | null} */
    let parked = null;
    /** @type {WeakMap<HTMLIFrameElement, number>} */
    const speechDeadline = new WeakMap();
    /** @param {HTMLIFrameElement} target */
    const awaitingSpeech = target => (speechDeadline.get(target) || 0) > Date.now();
    const sessionKey = "reader-navigation-current";
    /** @param {string} raw */
    function bookKey(raw) {
      try {
        const params = new URL(raw, location.origin).searchParams;
        return params.get("id") ? "id:" + params.get("id") : "url:" + params.get("url") + "|" + params.get("ext");
      } catch (_) {
        return "";
      }
    }
    /** @param {HTMLIFrameElement} target */
    function speech(target) {
      try {
        return target?.contentWindow?.CCRDSpeech?.state?.() || null;
      } catch (_) {
        return null;
      }
    }
    /** @param {HTMLIFrameElement} target */
    function dispose(target) {
      try {
        // Run lifecycle cleanup before detaching the browsing context.
        target.contentWindow?.dispatchEvent(new Event("voice-reader-dispose"));
        target.contentWindow?.postMessage({ type: "voice-reader-abort" }, location.origin);
      } catch (_) {}
      target.src = "about:blank";
      target.remove();
    }
    /** @param {HTMLIFrameElement} target @param {string} selector @param {string} fallback */
    function speechText(target, selector, fallback) {
      return inFrame(target, selector)?.textContent?.trim() || fallback;
    }
    /** @param {HTMLIFrameElement} target @param {HTMLElement} label @param {HTMLButtonElement} play */
    function syncParkedSpeech(target, label, play) {
      const state = speech(target);
      if (!state?.active) return handleInactiveParked(target, label);
      speechDeadline.delete(target);
      const title = speechText(target, "#speech-title", "朗读");
      const status = speechText(target, "#speech-status", "");
      label.textContent = status ? `${title} · ${status}` : title;
      play.textContent = speechText(target, "#speech-play", state.playing ? "暂停" : "继续");
    }
    /** @param {HTMLIFrameElement} target @param {HTMLElement} label */
    function handleInactiveParked(target, label) {
      if (awaitingSpeech(target)) {
        label.textContent = "正在恢复朗读…";
        return;
      }
      if (parked?.frame === target) disposeParked();
    }
    function releaseParked() {
      if (!parked) return null;
      const current = parked;
      parked = null;
      clearInterval(current.timer);
      current.bar.remove();
      return current;
    }
    function disposeParked() {
      const current = releaseParked();
      if (current) dispose(current.frame);
    }
    /** @param {HTMLIFrameElement} target @param {string} selector */
    function inFrame(target, selector) {
      try {
        return target.contentDocument?.querySelector(selector) || null;
      } catch (_) {
        return null;
      }
    }
    // `restartBy`: a Reader resumed after a page navigation is not reading yet;
    // keep it until then (bounded) instead of disposing it on the first check.
    /** @param {HTMLIFrameElement} target @param {number} [restartBy] */
    function park(target, restartBy = 0) {
      disposeParked();
      if (restartBy) speechDeadline.set(target, restartBy);
      target.classList.add("reader-overlay-parked");
      target.setAttribute("inert", "");
      target.setAttribute("aria-hidden", "true");
      const bar = document.createElement("div");
      bar.className = "reader-speech-mini";
      bar.setAttribute("role", "region");
      bar.setAttribute("aria-label", "后台朗读");
      const label = document.createElement("span");
      label.className = "reader-speech-mini-title";
      /** @param {string} text @param {() => void} action */
      const button = (text, action) => {
        const element = document.createElement("button");
        element.type = "button";
        element.textContent = text;
        element.addEventListener("click", action);
        return element;
      };
      const back = button("返回阅读", () => {
        // Resume the live position, not the fragment or bookmark that originally opened it.
        const url = new URL(target.src);
        url.hash = "";
        url.searchParams.delete("bookmark");
        url.searchParams.delete("bookmark_source");
        options.resume?.(url.href);
      });
      back.className = "reader-speech-mini-back";
      const play = button("暂停", () => /** @type {HTMLElement | null} */ (inFrame(target, "#speech-play"))?.click());
      const stop = button("停止", () => {
        /** @type {HTMLElement | null} */ (inFrame(target, "#speech-stop"))?.click();
        disposeParked();
      });
      stop.setAttribute("aria-label", "停止朗读并关闭阅读器");
      bar.append(label, back, play, stop);
      const sync = () => syncParkedSpeech(target, label, play);
      document.body.append(bar);
      parked = { frame: target, bar, key: bookKey(target.src), timer: setInterval(sync, 1000) };
      sync();
    }
    /** @param {string | URL} raw */
    function parse(raw) {
      const url = new URL(raw, location.origin);
      if (url.origin !== location.origin || url.pathname !== readerPath)
        throw new Error("Invalid reader destination");
      return url;
    }
    /** @param {URLSearchParams} params @param {URLSearchParams} sourceParams @param {readonly string[]} keys */
    function mergeParameterValues(params, sourceParams, keys) {
      for (const key of keys) {
        params.delete(key);
        for (const value of sourceParams.getAll(key)) params.append(key, value);
      }
    }
    /** @param {string | URL} rawTarget @param {URLSearchParams | string} source @param {{hashRoute?: boolean; keys?: readonly string[]}} [options] */
    function mergeSearchParams(rawTarget, source, { hashRoute = false, keys = [] } = {}) {
      const target = new URL(rawTarget, location.origin);
      const sourceParams = source instanceof URLSearchParams ? source : new URLSearchParams(source || "");
      if (!hashRoute) {
        mergeParameterValues(target.searchParams, sourceParams, keys);
        return target;
      }
      const hashParts = target.hash.split("?", 2);
      const params = new URLSearchParams(hashParts[1] || "");
      mergeParameterValues(params, sourceParams, keys);
      target.hash = hashParts[0] + (params.toString() ? `?${params.toString()}` : "");
      return target;
    }
    /** @returns {unknown} */
    function saved() {
      try {
        return JSON.parse(sessionStorage.getItem(sessionKey) || "null");
      } catch (_) {
        return null;
      }
    }
    /** @param {URL} url */
    function clear(url) {
      try {
        const token = url.searchParams.get("nav");
        if (token) sessionStorage.removeItem("reader-return:" + token);
        if (/** @type {{readerUrl?: unknown} | null} */ (saved())?.readerUrl === url.href) sessionStorage.removeItem(sessionKey);
      } catch (_) {}
    }
    /** @param {string} raw @param {string} returnUrl */
    function prepare(raw, returnUrl) {
      const url = parse(raw);
      url.searchParams.set("return", returnUrl);
      try {
        const previous = /** @type {{readerUrl?: string} | null} */ (saved());
        if (previous?.readerUrl) clear(new URL(previous.readerUrl, location.origin));
        const token =
          typeof crypto.randomUUID === "function"
            ? crypto.randomUUID()
            : Array.from(crypto.getRandomValues(new Uint32Array(4)), (value) =>
                value.toString(16).padStart(8, "0")
              ).join("");
        sessionStorage.setItem("reader-return:" + token, new URL(returnUrl, location.origin).href);
        url.searchParams.set("nav", token);
      } catch (_) {}
      return url;
    }
    /** @param {URL} url */
    function shareLocation(url) {
      const share = new URL(url.href);
      share.searchParams.delete("return");
      share.searchParams.delete("nav");
      return share;
    }
    function searchLocation() {
      // A Reader's return parameter is a navigation hint, not the prior history entry.
      // Only substitute the prior URL while the matching Reader entry owns the tab.
      const state = history.state;
      if (!isOwnedReaderState(state)) return null;
      try {
        const url = new URL(state.searchUrl);
        return url.origin === location.origin ? url : null;
      } catch (_) { return null; }
    }
    /** @param {URL} url @param {object} returnScroll @param {boolean} [replace] @param {{searchUrl?: string; searchBaseUrl?: string; searchBaseToken?: string | null}} [options] */
    function remember(url, returnScroll, replace = false, options = {}) {
      const pending = titleMount;
      const readerId = readerShareId(url);
      if (!readerId) throw new Error("Invalid reader destination");
      const share = shareLocation(url);
      const current = history.state && typeof history.state === "object" ? history.state : null;
      const searchUrl = typeof options.searchUrl === "string" ? options.searchUrl
        : replace ? (searchLocation()?.href ?? null) : location.href;
      const searchBaseUrl = typeof options.searchBaseUrl === "string" ? options.searchBaseUrl
        : replace && current && typeof current.searchBaseUrl === "string" ? current.searchBaseUrl
        : searchUrl;
      const searchBaseToken = typeof options.searchBaseToken === "string" && options.searchBaseToken
        ? options.searchBaseToken
        : replace && current && typeof current.searchBaseToken === "string" ? current.searchBaseToken
        : history.state && typeof history.state.voiceSearchBaseToken === "string" ? history.state.voiceSearchBaseToken : "";
      const entryId = replace && isOwnedReaderState(current) && typeof current.navEntryId === "string"
        ? current.navEntryId : randomHistoryId();
      const tabId = historyTabId();
      const readerUrl = url.href;
      /** @type {{voiceReaderOverlay: true; readerUrl: string; searchUrl: string | null; searchBaseUrl?: string; searchBaseToken?: string; navVersion: number; navTabId: string; navEntryId: string}} */
      const state = {
        voiceReaderOverlay: true, readerUrl, searchUrl,
        navVersion: historyVersion, navTabId: tabId, navEntryId: entryId
      };
      if (typeof searchBaseUrl === "string") state.searchBaseUrl = searchBaseUrl;
      if (searchBaseToken) state.searchBaseToken = searchBaseToken;
      try {
        sessionStorage.setItem(
          sessionKey,
          JSON.stringify({
            shareUrl: share.href,
            readerUrl,
            returnScroll,
            searchUrl,
            navVersion: historyVersion,
            navTabId: tabId,
            navEntryId: entryId
          })
        );
      } catch (_) {}
      const topUrl = readerEntryUrl(typeof searchUrl === "string" ? searchUrl : stripReaderParam(location.href), readerId);
      history[replace ? "replaceState" : "pushState"](
        state,
        "",
        topUrl
      );
      // Publish only after history succeeds, and only for the mount it owned.
      // A parked iframe may still have an older nav/return URL in its src.
      if (pending && titleMount === pending && frame === pending.frame && pending.url === url.href) {
        pending.deferred = false;
        showTitle(pending.frame, pending.title);
      }
    }
    /** @param {HTMLIFrameElement} current */
    function shade(current) {
      document.body.classList.add("reader-overlay-open");
      background = Array.from(document.body.children)
        .filter((element) => element !== current && element !== opening &&
          !element.classList.contains("reader-speech-mini"))
        .map((element) => {
          const state = {
            element,
            inert: element.hasAttribute("inert"),
            ariaHidden: element.getAttribute("aria-hidden")
          };
          element.setAttribute("inert", "");
          element.setAttribute("aria-hidden", "true");
          return state;
        });
    }
    /** @param {URL} url @param {string | null} key */
    function matchesParkedReader(url, key) {
      return !!parked && !!key && parked.key === key && !url.hash && !url.searchParams.get("bookmark");
    }
    /** @param {HTMLIFrameElement} kept @param {URL} url @param {boolean} deferTitle */
    function restoreParkedFrame(kept, url, deferTitle) {
      returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      frame = kept;
      reusedMount = true;
      searchTitle = document.title;
      titleDismissed = false;
      titleMount = { frame: kept, url: url.href, title: "", deferred: deferTitle };
      try { showTitle(kept, kept.contentDocument?.title); } catch (_) {}
      kept.classList.remove("reader-overlay-parked");
      kept.classList.add("reader-overlay-reused");
      kept.style.removeProperty("opacity");
      kept.style.removeProperty("pointer-events");
      kept.removeAttribute("inert");
      kept.removeAttribute("aria-hidden");
      shade(kept);
    }
    /** @param {HTMLIFrameElement} kept @param {number} owner */
    function resumeParkedFrame(kept, owner) {
      if (revision !== owner) return frame;
      try { kept.contentWindow?.dispatchEvent(new Event("voice-reader-overlay-resume")); } catch (_) {}
      if (revision !== owner) return frame;
      kept.focus();
      if (revision !== owner) return frame;
      try { /** @type {Window} */ (kept.contentWindow).CCRDSpeech?.reveal?.(); } catch (_) {}
      return frame;
    }
    /** @param {URL} url @param {boolean} deferTitle @param {number} owner */
    function mountParkedReader(url, deferTitle, owner) {
      if (frame && frame !== parked?.frame) {
        owner++;
        unmount(false);
        if (revision !== owner) return frame;
      }
      const { frame: kept } = /** @type {NonNullable<ReturnType<typeof releaseParked>>} */ (releaseParked());
      restoreParkedFrame(kept, url, deferTitle);
      return resumeParkedFrame(kept, owner);
    }
    /** @param {URL} url @param {boolean} deferTitle */
    function prepareNewMount(url, deferTitle) {
      searchTitle = document.title;
      titleDismissed = false;
      const next = document.createElement("iframe");
      next.className = "reader-overlay";
      next.title = "在线阅读";
      next.src = parse(url.href).href;
      next.classList.add("reader-overlay-pending");
      returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      frame = next;
      reusedMount = false;
      titleMount = { frame: next, url: url.href, title: "", deferred: deferTitle };
      showTitle(next, initialTitle(url));
      return next;
    }
    function returnToSearch() {
      if (typeof options.close === "function") options.close();
      else history.back();
    }
    /** @param {HTMLIFrameElement} next */
    function revealMountedFrame(next) {
      if (frame !== next || !opening || titleDismissed) return;
      try { next.contentDocument?.documentElement.classList.add("reader-shell-revealed"); } catch (_) {}
      next.classList.remove("reader-overlay-pending");
      opening?.remove();
      opening = null;
      releaseOpening?.();
      next.focus();
    }
    function createOpening() {
      const cover = document.createElement("div");
      cover.className = "reader-overlay-opening";
      const back = document.createElement("button");
      back.className = "icon-button";
      back.type = "button";
      back.setAttribute("aria-label", "返回搜索");
      back.textContent = "\u2190";
      back.addEventListener("click", returnToSearch);
      const status = document.createElement("div");
      status.className = "reader-opening-status";
      status.setAttribute("role", "status");
      const statusTitle = document.createElement("span");
      statusTitle.className = "reader-opening-title";
      statusTitle.textContent = "正在打开阅读器…";
      status.append(statusTitle);
      const openingTitle = titleMount?.frame === frame ? titleMount.title : "";
      if (openingTitle) {
        const statusName = document.createElement("span");
        statusName.className = "reader-opening-name";
        statusName.textContent = openingTitle;
        status.append(statusName);
      }
      cover.append(back, status);
      return {cover, back};
    }
    /** @param {MessageEvent} event @param {HTMLIFrameElement} next */
    function revealFromShell(event, next) {
      if (event.origin === location.origin && event.source === next.contentWindow && event.data?.type === "voice-reader-shell")
        revealMountedFrame(next);
    }
    /** @param {HTMLIFrameElement} next */
    function revealOnLoad(next) {
      if (next.contentDocument?.URL === "about:blank") return;
      try {
        const title = next.contentDocument?.title;
        if (title && title !== "马列之声") showTitle(next, title);
      } catch (_) {}
      revealMountedFrame(next);
    }
    /** @param {HTMLIFrameElement} next */
    function listenForMount(next) {
      /** @param {MessageEvent} event */
      const onShell = event => revealFromShell(event, next);
      window.addEventListener("message", onShell);
      releaseOpening = () => { window.removeEventListener("message", onShell); releaseOpening = null; };
      next.addEventListener("load", () => revealOnLoad(next));
    }
    /** @param {URL} url @param {boolean} deferTitle @param {number} owner */
    function mountNewFrame(url, deferTitle, owner) {
      const next = prepareNewMount(url, deferTitle);
      const overlay = createOpening();
      opening = overlay.cover;
      listenForMount(next);
      document.body.append(next, opening);
      if (revision !== owner) return frame;
      overlay.back.focus();
      if (revision !== owner) return frame;
      shade(next);
      return frame;
    }
    /** @param {URL} url @param {boolean} [deferTitle] @returns {HTMLIFrameElement | null} */
    function mount(url, deferTitle = false) {
      let owner = ++revision;
      const key = bookKey(url.href);
      if (matchesParkedReader(url, key)) return mountParkedReader(url, deferTitle, owner);
      if (frame) {
        owner++;
        unmount(true);
        if (revision !== owner) return frame;
      }
      if (parked && !speech(parked.frame)?.active && !awaitingSpeech(parked.frame)) disposeParked();
      if (revision !== owner) return frame;
      return mountNewFrame(url, deferTitle, owner);
    }
    /** @param {string} raw */
    function showCloseRecovery(raw) {
      if (!frame || !titleDismissed) return;
      const searchPath = readerPath.slice(0, -"static/reader.html".length) || "/";
      let target = new URL(searchPath, location.origin);
      try {
        const candidate = new URL(raw, location.origin);
        if (candidate.origin === location.origin && !candidate.username && !candidate.password &&
            (searchPath === "/" ? candidate.pathname.split("/").filter(Boolean).length <= 1 :
              candidate.pathname === searchPath || candidate.pathname === searchPath + "index.html"))
          target = candidate;
      } catch (_) {}
      if (!opening) {
        opening = document.createElement("div");
        opening.className = "reader-overlay-opening";
        document.body.append(opening);
      }
      const status = document.createElement("span");
      status.setAttribute("role", "status");
      status.textContent = "仍在等待返回搜索，可直接打开搜索页。";
      const link = document.createElement("a");
      link.textContent = "直接打开搜索页";
      link.href = target.href;
      link.addEventListener("click", () => {
        // Native navigation is an explicit recovery choice, not cancellation
        // of the outstanding Back. Reuse the validated focus/scroll handoff.
        try {
          sessionStorage.setItem("reader-navigation-restore", JSON.stringify({
            readerUrl: (reusedMount ? titleMount?.url : frame?.src) || frame?.src, returnUrl: target.href
          }));
        } catch (_) {}
      });
      opening.replaceChildren(status, link);
      opening.style.removeProperty("opacity");
      opening.style.removeProperty("pointer-events");
      link.focus();
    }
    function dismiss() {
      // Visually return immediately; popstate still owns the actual close.
      titleDismissed = true;
      restoreTitle();
      for (const target of [frame, opening]) if (target) {
        target.style.setProperty("opacity", "0", "important");
        target.style.setProperty("pointer-events", "none", "important");
      }
    }
    /** @param {HTMLIFrameElement} target @param {boolean} keepSpeech */
    function preserveSpeech(target, keepSpeech) {
      return keepSpeech && !target.classList.contains("reader-overlay-pending") &&
        (speech(target)?.active || awaitingSpeech(target));
    }
    /** @param {HTMLIFrameElement} target */
    function captureProgress(target) {
      try {
        // Capture synchronously before the iframe or its write queue vanishes.
        target.contentWindow?.dispatchEvent(new CustomEvent("voice-reader-capture-progress", { detail: persistProgress }));
      } catch (_) {}
    }
    function restoreBackground() {
      for (const state of background) {
        if (!state.inert) state.element.removeAttribute("inert");
        if (state.ariaHidden === null) state.element.removeAttribute("aria-hidden");
        else state.element.setAttribute("aria-hidden", state.ariaHidden);
      }
      background = [];
    }
    function releaseMountedFrame() {
      frame = null;
      opening?.remove();
      opening = null;
      releaseOpening?.();
      restoreBackground();
      document.body.classList.remove("reader-overlay-open");
      const focus = returnFocus;
      returnFocus = null;
      return focus;
    }
    // `keepSpeech` parks a Reader that is reading aloud instead of disposing it.
    function unmount(keepSpeech = true) {
      // A close during disposal must also cancel the mount awaiting that disposal.
      revision++;
      if (!frame) return null;
      titleDismissed = true;
      // Reapply after Back: the browser also stores a title on each entry.
      restoreTitle();
      searchTitle = null;
      titleMount = null;
      const target = frame;
      const keep = preserveSpeech(target, keepSpeech);
      captureProgress(target);
      // Release ownership before lifecycle callbacks can synchronously reenter.
      const focus = releaseMountedFrame();
      if (keep) park(target);
      else dispose(target);
      return focus;
    }
    /** @param {string} raw @param {object} returnScroll @returns {HTMLIFrameElement | null} */
    function replace(raw, returnScroll) {
      const next = parse(raw);
      const current = new URL((reusedMount && titleMount?.url) || /** @type {HTMLIFrameElement} */ (frame).src);
      for (const key of ["return", "nav"])
        if (!next.searchParams.get(key) && current.searchParams.get(key))
          next.searchParams.set(key, /** @type {string} */ (current.searchParams.get(key)));
      remember(next, returnScroll, true);
      const expected = revision + 1;
      const focus = unmount(bookKey(next.href) !== bookKey(current.href));
      if (revision !== expected) return frame;
      const mounted = revision + 1;
      mount(next);
      if (revision !== mounted) return frame;
      returnFocus = focus;
      return frame;
    }
    /** @param {string} storageKey @returns {{at: number; settings?: {deadline?: number | null} | null; readerUrl: string} | null} */
    /** @typedef {{at: number; readerUrl: string; pending?: boolean; unit?: number; offset?: number; settings?: {deadline?: number | null; [key: string]: unknown} | null}} SpeechHandoff */
    /** @param {string} storageKey @returns {SpeechHandoff | null} */
    function readSpeechHandoff(storageKey) {
      try {
        let handoff = JSON.parse(sessionStorage.getItem(storageKey) || "null");
        sessionStorage.removeItem(storageKey);
        // A fresh tab has no search document to receive the session.
        if (!handoff) handoff = JSON.parse(localStorage.getItem(storageKey) || "null");
        localStorage.removeItem(storageKey);
        return handoff;
      } catch (_) { return null; }
    }
    /** @param {SpeechHandoff | null} handoff @param {number} windowMs @returns {handoff is SpeechHandoff} */
    function validSpeechHandoff(handoff, windowMs) {
      return !!handoff && Date.now() - handoff.at < windowMs && !frame && !parked && !!document.body &&
        !(handoff.settings?.deadline && handoff.settings.deadline <= Date.now());
    }
    /** @param {SpeechHandoff} handoff */
    function speechResumeUrl(handoff) {
      try { return parse(handoff.readerUrl); }
      catch (_) { return null; }
    }
    /** @param {SpeechHandoff} handoff @param {URL} url @param {number} windowMs
     * @param {ReaderContractApi["speechHandoff"]["frameName"]} frameName */
    function mountResumedSpeech(handoff, url, windowMs, frameName) {
      url.searchParams.delete("return");
      url.searchParams.delete("nav");
      const next = document.createElement("iframe");
      next.className = "reader-overlay reader-overlay-parked";
      next.title = "在线阅读";
      next.name = frameName(handoff);
      next.src = url.href;
      document.body.append(next);
      // Keep the bar until the resumed Reader is reading or the listener stops it.
      park(next, Date.now() + windowMs);
    }
    // A standalone Reader that was reading aloud when the reader went back here
    // (reader-speech.mjs records it): keep reading in a background Reader.
    // Leaving the page cannot keep its audio; this restarts at that sentence.
    function resumeSpeech() {
      const {storageKey, windowMs, frameName} = root.VoiceOfMLReader.speechHandoff;
      const handoff = readSpeechHandoff(storageKey);
      if (!validSpeechHandoff(handoff, windowMs)) return;
      const url = speechResumeUrl(handoff);
      if (url) mountResumedSpeech(handoff, url, windowMs, frameName);
    }
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", resumeSpeech, { once: true });
    else setTimeout(resumeSpeech);
    // A search page restored from the back/forward cache runs no startup code.
    root.addEventListener?.("pageshow", (event) => { if (event.persisted) resumeSpeech(); });
    /** @param {MessageEvent} event */
    function accepts(event) {
      if (!frame || event.origin !== location.origin) return false;
      if (event.source === frame.contentWindow) return true;
      try {
        return !!event.source && /** @type {Window} */ (event.source).frameElement === frame;
      } catch (_) {
        return false;
      }
    }
    // Starting speech in another Reader takes over from the background one.
    root.addEventListener?.("message", (event) => {
      if (!accepts(event) || event.data?.type !== "voice-reader-speech-start") return;
      const background = parked?.frame;
      if (background && event.source !== background.contentWindow) disposeParked();
    });
    root.addEventListener?.("message", (event) => {
      if (accepts(event) && event.data?.type === "voice-reader-title") showTitle(/** @type {HTMLIFrameElement} */ (frame), event.data.title);
    });
    return Object.freeze({
      parse,
      mergeSearchParams,
      saved,
      clear,
      prepare,
      remember,
      searchLocation,
      defaultSearchUrl,
      stripReaderParam,
      readerParamUrl,
      isOwnedReaderState,
      pruneStaleSession,
      mount,
      dismiss,
      showCloseRecovery,
      unmount,
      persistProgress,
      replace,
      accepts,
      disposeBackground: disposeParked,
      get backgroundReader() {
        return parked?.frame || null;
      },
      get readerUrl() { return (reusedMount && titleMount?.url) || frame?.src || null; },
      get reusedMount() { return reusedMount; },
      get returnFocus() {
        return returnFocus;
      }
    });
  }
  root.VoiceOfMLReaderNavigation = Object.freeze({ createNavigation });
})(typeof self !== "undefined" ? self : globalThis);
