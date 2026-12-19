(function () {
  "use strict";
  const params = new URLSearchParams(location.search);
  const pdf = resolvePdfFlag(params);
  const script = /** @type {HTMLScriptElement} */ (document.currentScript);
  const base = new URL("../../", script.src).href;
  const extension = resolveEngineExtension(params, pdf);
  const workerWrapper = new URL("./pdf-worker-wrapper.mjs", script.src).href;
  // Known DjVu opens need this graph, but not until the format controller
  // runs its dynamic import. Start all three dependency levels together and
  // before the ordered boot scripts; do not execute them or read book bytes.
  preloadDjvuModules(extension, script);
  // Async warming must not hold up demand rendering. When it wins the
  // download race, wait for the two ordered bootstrap dependencies, not DCL
  // (the Reader module graph itself can still be fetching).
  const ready = () => typeof VoiceOfMLReaderResources !== "undefined" && typeof VoiceOfMLReaderSecurity !== "undefined";
  if (ready()) warm();
  else waitForBootDependencies(warm);

  /** @param {URLSearchParams} searchParams @returns {boolean} */
  function resolvePdfFlag(searchParams) {
    let isPdf = String(searchParams.get("ext")).toLowerCase() === "pdf";
    try { isPdf ||= new URL(String(searchParams.get("url"))).pathname.toLowerCase().endsWith(".pdf"); } catch (_) {}
    return isPdf;
  }

  /** @param {URLSearchParams} searchParams @param {boolean} isPdf @returns {string} */
  function resolveEngineExtension(searchParams, isPdf) {
    return /** @type {string} */ ([(searchParams.get("ext") || "").toLowerCase(), "pdf"][Number(!!isPdf)]);
  }

  /** @param {string} extension @param {HTMLScriptElement} script */
  function preloadDjvuModules(extension, script) {
    if ([extension !== "djvu", extension !== "djv"].every(Boolean)) return;
    for (const module of ["./reader-djvu-loader.mjs", "./reader-djvu-adapter.mjs",
      "./reader-djvu-identity.mjs", "./reader-djvu-range.mjs", "./reader-djvu-worker.mjs",
      "./reader-djvu-scheduler.mjs"]) {
      const link = document.createElement("link");
      link.rel = "modulepreload";
      link.href = new URL(module, script.src).href;
      document.head.appendChild(link);
    }
  }

  /** @param {() => void} onReady */
  function waitForBootDependencies(onReady) {
    const dependencies = [document.getElementById("reader-boot-security"), document.getElementById("reader-boot-resources")];
    const stop = () => {
      for (const node of dependencies) {
        if (!node) continue;
        node.removeEventListener("load", start);
        node.removeEventListener("error", stop);
      }
      removeEventListener("DOMContentLoaded", stop);
      removeEventListener("pagehide", stop);
      removeEventListener("voice-reader-dispose", stop);
    };
    const start = () => { if (ready()) { stop(); onReady(); } };
    if ([document.readyState === "complete", !!document.documentElement.dataset.readerPhase].some(Boolean)) return;
    for (const node of dependencies) {
      if (!node) continue;
      node.addEventListener("load", start);
      node.addEventListener("error", stop);
    }
    addEventListener("DOMContentLoaded", stop, {once:true});
    addEventListener("pagehide", stop, {once:true});
    addEventListener("voice-reader-dispose", stop, {once:true});
  }

  /** @param {string[]} assets @param {boolean} isPdf @param {string} workerWrapper @param {string} base @returns {string[]} */
  function warmSupportAssets(assets, isPdf, workerWrapper, base) {
    // PDF.js loads its small ICC color engine synchronously in the Worker. Warm
    // only those pinned bytes; actual color conversion and Worker creation remain
    // document-owned, with exactly the same engine/quality and no book prefetch.
    const support = [];
    const saveData = !!navigator.connection?.saveData;
    if (isPdf) {
      support.push(workerWrapper);
      if (!saveData) support.push(...VoiceOfMLReaderResources.pdfSupportAssets(base));
    } else if (!saveData) {
      support.push(...assets.filter(href => href.endsWith(".wasm")));
    }
    return support;
  }

  /** @param {string[]} support @param {boolean} isPdf */
  function warmSupportBytes(support, isPdf) {
    if (!support.length) return;
    const controller = new AbortController();
    const dispose = () => controller.abort();
    const timer = setTimeout(dispose, 8000);
    addEventListener("pagehide", dispose, {once:true});
    addEventListener("voice-reader-dispose", dispose, {once:true});
    // Worker entry scripts and synchronous ICC XHR use no Origin header. A
    // crossorigin link preload has a different Vary: Origin cache identity on
    // HF, so warm these bytes with the same-origin fetch identity instead.
    Promise.allSettled(support.map(href => fetch(href, {
      mode:/** @type {RequestMode} */ (["cors", "same-origin"][Number(!!isPdf)]), credentials:"same-origin", signal:controller.signal
    }).then(response => {
      if (!response.ok) { response.body?.cancel().catch(() => {}); return; }
      return VoiceOfMLReaderSecurity.readBytes(response, 1024 * 1024);
    }))).finally(() => {
      clearTimeout(timer);
      removeEventListener("pagehide", dispose);
      removeEventListener("voice-reader-dispose", dispose);
    });
  }

  /** @param {string[]} assets @param {string[]} support */
  function warmAssetLinks(assets, support) {
    // Fetch/compile bytes only. The Reader still owns engine execution, source
    // validation and rendering; no book body is speculatively downloaded here.
    for (const href of assets) {
      if ([support.includes(href), href.endsWith(".wasm")].some(Boolean)) continue;
      const link = document.createElement("link");
      link.rel = /** @type {string} */ (["preload", "modulepreload"][Number(/\.mjs(?:\?|$)/.test(href))]);
      if (link.rel === "preload") link.as = "script";
      link.href = href;
      document.head.appendChild(link);
    }
  }

  function warm() {
    const phase = document.documentElement?.dataset.readerPhase;
    if ([phase === "ready", phase === "failed", phase === "disposed"].some(Boolean)) return;
    const assets = VoiceOfMLReaderResources.engineAssets(extension, base, workerWrapper);
    const support = warmSupportAssets(assets, pdf, workerWrapper, base);
    warmSupportBytes(support, pdf);
    warmAssetLinks(assets, support);
  }
})();
