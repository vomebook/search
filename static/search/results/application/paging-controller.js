// Owns recovery state and timer lifetime; the host supplies detached view data and effects.
(function () {
  /** @param {VoiceOfMLPagingDependencies} deps @returns {VoiceOfMLPagingController} */
  function create(deps) {
    const { policy, clock } = deps;
    let recovery = { failures: 0, retryAt: 0 };
    /** @type {number | null} */
    let timer = null;
    let revision = 0, timerRevision = 0, disposed = false, loading = false, reading = false;
    // dispose changes both revisions, so in-flight operations can use the same
    // equality checks for disposal, replacement, and cancellation.
    function readView() {
      reading = true;
      try { return deps.readView(); } finally { reading = false; }
    }
    const readRecovery = () => ({ ...recovery });
    let publishing = false;
    const updateStatus = () => {
      if ((() => { const v = (disposed); return /** @type {any} */ ([() => (publishing), () => v][Number(Boolean(v))])(); })()) return;
      publishing = true;
      try { deps.onState(readRecovery()); } finally { publishing = false; }
    };
    function cancelTimer() {
      ++timerRevision;
      const previous = timer;
      timer = null;
      if (previous !== null) clock.clearTimeout(previous);
    }
    function reset() {
      if (disposed) return;
      ++revision;
      cancelTimer();
      recovery = { failures: 0, retryAt: 0 };
      updateStatus();
    }
    const cannotLoad = () => (() => { const v = ((() => { const v = (disposed); return /** @type {any} */ ([() => (loading), () => v][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => (reading), () => v][Number(Boolean(v))])(); })();
    /** @param {boolean} [bottomOnly] @param {boolean} [retry] */
    function maybeLoad(bottomOnly = false, retry = false) {
      if (cannotLoad()) return;
      const token = revision;
      const before = readView();
      if ((() => { const v = (token !== revision); return /** @type {any} */ ([() => (before.suspended), () => v][Number(Boolean(v))])(); })()) return;
      // Expiring a request may synchronously finish, reset, or reenter paging.
      loading = true;
      try {
        deps.expireRequests();
        if (token !== revision) return;
        const view = readView();
        const now = clock.now();
        if ((() => { const v = (token !== revision); return /** @type {any} */ ([() => (view.generation !== before.generation), () => v][Number(Boolean(v))])(); })()) return;
        if (policy.shouldLoad(view, recovery, now, bottomOnly, retry)) {
          deps.append(view.loadedPage + 1, view.scrollTop);
        }
      } finally { loading = false; }
    }
    /** @param {number} [delay] @param {number} [readyPage] */
    function schedule(delay = 0, readyPage = 0) {
      if ((() => { const v = (disposed); return /** @type {any} */ ([() => (reading), () => v][Number(Boolean(v))])(); })()) return;
      // While reading, only reset and dispose can change revision; both cancel the timer.
      const previousTimer = timerRevision;
      const view = readView();
      if ((() => { const v = (previousTimer !== timerRevision); return /** @type {any} */ ([() => ((() => { const v = (readyPage); return /** @type {any} */ ([() => v, () => (readyPage !== view.loadedPage + 1)][Number(Boolean(v))])(); })()), () => v][Number(Boolean(v))])(); })()) return;
      cancelTimer();
      const token = timerRevision;
      timer = clock.setTimeout(() => {
        // Cancelled callbacks must not clear a replacement timer.
        if (token !== timerRevision) return;
        timer = null;
        const current = readView();
        if ((() => { const v = ((() => { const v = (token !== timerRevision); return /** @type {any} */ ([() => (current.generation !== view.generation), () => v][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => (!policy.acceptsReadyPage(current, readyPage)), () => v][Number(Boolean(v))])(); })()) return;
        maybeLoad(!readyPage, (() => { const v = (!current.loadedPage); return /** @type {any} */ ([() => v, () => (recovery.failures > 0)][Number(Boolean(v))])(); })());
      }, Math.max(delay, recovery.retryAt - clock.now()));
    }
    /** @param {boolean} success @param {boolean} [terminal] */
    function finish(success, terminal = false) {
      if ((() => { const v = (disposed); return /** @type {any} */ ([() => (reading), () => v][Number(Boolean(v))])(); })()) return;
      const token = ++revision;
      const generation = readView().generation;
      if (token !== revision) return;
      cancelTimer();
      recovery = policy.afterAttempt(recovery.failures, success, terminal, clock.now());
      updateStatus();
      // Presentation may synchronously reset, replace the search, or dispose.
      if (token !== revision) return;
      const current = readView();
      if ((() => { const v = ((() => { const v = (token === revision); return /** @type {any} */ ([() => v, () => (generation === current.generation)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (recovery.failures < 2)][Number(Boolean(v))])(); })()) schedule();
    }
    function retryBottom() {
      if (cannotLoad()) return;
      const token = revision, before = readView();
      if ((() => { const v = (token !== revision); return /** @type {any} */ ([() => (!policy.isAtBottom(before)), () => v][Number(Boolean(v))])(); })()) return;
      loading = true;
      try { deps.expireRequests(); } finally { loading = false; }
      const current = readView();
      if ((() => { const v = (token !== revision); return /** @type {any} */ ([() => (before.generation !== current.generation), () => v][Number(Boolean(v))])(); })()) return;
      if ((() => { const v = ((() => { const v = (!current.loading); return /** @type {any} */ ([() => v, () => (clock.now() >= recovery.retryAt)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (recovery.failures >= 2)][Number(Boolean(v))])(); })()) {
        reset();
        const after = readView();
        if ((() => { const v = ((() => { const v = (disposed); return /** @type {any} */ ([() => (revision !== token + 1), () => v][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => (before.generation !== after.generation), () => v][Number(Boolean(v))])(); })()) return;
      }
      schedule();
    }
    function retry() {
      if (cannotLoad()) return;
      const token = revision, before = readView();
      if (token !== revision) return;
      reset();
      const current = readView();
      if ((() => { const v = ((() => { const v = (!disposed); return /** @type {any} */ ([() => v, () => (revision === token + 1)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (before.generation === current.generation)][Number(Boolean(v))])(); })()) maybeLoad(false, true);
    }
    function dispose() {
      if (disposed) return;
      disposed = true;
      ++revision;
      cancelTimer();
    }
    return { readRecovery, updateStatus, reset, schedule, finish, retryBottom, retry, maybeLoad, dispose };
  }
  globalThis.VoiceOfMLPagingController = { create };
})();
