// Quotation owns its request, refresh and animation lifecycle.
(function () {
  /** @param {{element(): HTMLElement}} deps */
  function create(deps) {
    /** @type {VoiceOfMLQuotationState} */
    const hitokotoState = { timer: null, controller: null, lastAt: 0, animation: null, suspended: false };

    // Browsers accept null timer handles as a no-op.
    /** @param {ReturnType<typeof setTimeout> | null} timer */
    function clearTimeout(timer) { globalThis.clearTimeout(/** @type {number} */ (timer)); }

    function hitokotoVisible() { return (() => { const v = (!document.hidden); return /** @type {any} */ ([() => v, () => (!hitokotoState.suspended)][Number(Boolean(v))])(); })(); }

    function scheduleHitokoto() {
      clearTimeout(hitokotoState.timer);
      hitokotoState.timer = null;
      if ((() => { const v = (!hitokotoVisible()); return /** @type {any} */ ([() => (hitokotoState.controller), () => v][Number(Boolean(v))])(); })()) return;
      hitokotoState.timer = setTimeout(fetchHitokoto, Math.max(0, 30000 - (Date.now() - hitokotoState.lastAt)));
    }

    /** @param {any} data */
    function showHitokoto(data) {
      const text = (() => { const v = ((() => { const v = ((() => { const v = ((() => { const v = (data.hitokoto); return /** @type {any} */ ([() => (data.text), () => v][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => (data.content), () => v][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => (data.sentence), () => v][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => (""), () => v][Number(Boolean(v))])(); })();
      if ((() => { const v = (typeof text === "string"); return /** @type {any} */ ([() => v, () => (text)][Number(Boolean(v))])(); })()) typewriter(deps.element(), text);
    }

    async function fetchHitokoto() {
      if ((() => { const v = (!hitokotoVisible()); return /** @type {any} */ ([() => (hitokotoState.controller), () => v][Number(Boolean(v))])(); })()) return;
      clearTimeout(hitokotoState.timer);
      hitokotoState.timer = null;
      const controller = new AbortController();
      hitokotoState.controller = controller;
      const timeout = setTimeout(() => controller.abort(), 8000);
      try {
        const resp = await fetch("https://vomebook-hitokoto.hf.space/", { signal: controller.signal });
        if (!resp.ok) throw new Error("Hitokoto unavailable");
        const data = await resp.json();
        if ((() => { const v = ((() => { const v = (hitokotoState.controller !== controller); return /** @type {any} */ ([() => (!hitokotoVisible()), () => v][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => (controller.signal.aborted), () => v][Number(Boolean(v))])(); })()) return;
        showHitokoto(data);
      } catch (_) {
        // Keep the current quotation on transient failures.
      } finally {
        clearTimeout(timeout);
        if (hitokotoState.controller === controller) {
          hitokotoState.controller = null;
          hitokotoState.lastAt = Date.now();
          scheduleHitokoto();
        }
      }
    }

    function resumeHitokotoAnimation() {
      const animation = hitokotoState.animation;
      if ((() => { const v = ((() => { const v = (!animation); return /** @type {any} */ ([() => (/** @type {any} */ (animation).timer), () => v][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => (!hitokotoVisible()), () => v][Number(Boolean(v))])(); })()) return;
      if (matchMedia("(prefers-reduced-motion: reduce)").matches) {
        /** @type {any} */ (animation).el.textContent = /** @type {any} */ (animation).chars.join("");
        hitokotoState.animation = null;
        return;
      }
      /** @type {any} */ (animation).timer = setTimeout(() => {
        /** @type {any} */ (animation).timer = null;
        if (!hitokotoVisible()) return;
        /** @type {any} */ (animation).el.textContent = /** @type {any} */ (animation).chars.slice(0, ++/** @type {any} */ (animation).index).join("");
        if (/** @type {any} */ (animation).index >= /** @type {any} */ (animation).chars.length) hitokotoState.animation = null;
        else resumeHitokotoAnimation();
      }, /** @type {any} */ (animation).speed);
    }

    /** @param {HTMLElement} el @param {string} text @param {number} speed */
    function typewriter(el, text, speed = 60) {
      if (hitokotoState.animation) clearTimeout(hitokotoState.animation.timer);
      el.style.opacity = "0.55";
      el.textContent = "";
      hitokotoState.animation = { el, chars: Array.from(text), index: 0, speed, timer: null };
      resumeHitokotoAnimation();
    }

    function updateHitokotoVisibility() {
      if (hitokotoVisible()) {
        resumeHitokotoAnimation();
        scheduleHitokoto();
      } else {
        clearTimeout(hitokotoState.timer);
        hitokotoState.timer = null;
        if (hitokotoState.controller) hitokotoState.controller.abort();
        hitokotoState.controller = null;
        if (hitokotoState.animation) {
          clearTimeout(hitokotoState.animation.timer);
          hitokotoState.animation.timer = null;
        }
      }
    }

    function setupHitokoto() {
      document.addEventListener("visibilitychange", updateHitokotoVisibility);
      window.addEventListener("pagehide", () => { hitokotoState.suspended = true; updateHitokotoVisibility(); });
      window.addEventListener("pageshow", () => { hitokotoState.suspended = false; updateHitokotoVisibility(); });
      updateHitokotoVisibility();
    }

    return { setup: setupHitokoto };
  }
  globalThis.VoiceOfMLQuotation = { create };
})();
