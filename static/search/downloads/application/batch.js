// Owns batch workers and the tab's uncertain-handoff ledger. URL policy and
// selected-record materialization stay with the host; the checker is shared.
(function () {
  /** @param {SearchDownloadBatchDependencies} deps @returns {SearchDownloadBatches} */
  function create(deps) {
    /** @type {SearchDownloadBatch | null} */
    let batch = null;
    const uncertain = restoreUncertainDownloads();

    /** @returns {SearchDownloadItem[]} */
    function restoreUncertainDownloads() {
      try {
        const saved = JSON.parse((() => { const v = (sessionStorage.getItem("uncertain-downloads")); return /** @type {any} */ ([() => ("[]"), () => v][Number(Boolean(v))])(); })());
        return (() => { const v = (Array.isArray(saved)); return /** @type {any} */ ([() => ([]), () => (saved.filter((/** @type {any} */ item) => (() => { const v = ((() => { const v = ((() => { const v = (item); return /** @type {any} */ ([() => v, () => (typeof item.filename === "string")][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (typeof item.link === "string")][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (item.link)][Number(Boolean(v))])(); })()))][Number(Boolean(v))])(); })();
      } catch { return []; }
    }
    function saveUncertainDownloads() {
      try { sessionStorage.setItem("uncertain-downloads", JSON.stringify(uncertain)); }
      catch { /* Keep the current tab's in-memory record when storage is unavailable. */ }
    }
    function render() { deps.render(batch, uncertain, actions); }
    /** @param {string} link */
    function acknowledge(link) {
      const index = uncertain.findIndex(item => item.link === link);
      if (index === -1) return;
      uncertain.splice(index, 1);
      saveUncertainDownloads();
      if (batch) {
        const acknowledged = [...batch.blockedFailures, ...batch.skippedUncertain].filter(item => item.link === link);
        batch.blockedFailures = batch.blockedFailures.filter(item => item.link !== link);
        batch.skippedUncertain = batch.skippedUncertain.filter(item => item.link !== link);
        for (const item of acknowledged) {
          if (!batch.failed.some(failed => failed.link === item.link)) batch.failed.push(item);
        }
      }
      render();
    }
    /** @param {string} filename @param {string} link */
    function onUncertain(filename, link) {
      if (!uncertain.some(item => item.link === link)) uncertain.push({filename, link});
      saveUncertainDownloads();
      if (batch) {
        const index = batch.failed.findIndex(item => item.link === link);
        if (index !== -1) batch.blockedFailures.push(...batch.failed.splice(index, 1));
      }
      render();
    }
    /** @param {SearchDownloadItem[]} items @param {boolean} retry */
    function start(items, retry = false) {
      if ((() => { const v = (batch); return /** @type {any} */ ([() => v, () => (!/** @type {any} */ (batch).done)][Number(Boolean(v))])(); })()) { deps.showToast("已有批量任务，请先完成或取消"); return; }
      items = Array.from(new Map(items.filter(item => item.link).map(item => [item.link, item])).values());
      if (!items.length) { deps.showToast("未选中任何文件"); return; }
      /** @type {SearchDownloadBatch} */
      const current = {
        items, next: 0, started: 0, failed: [], blockedFailures: [], skippedUncertain: [], uncertain, retry, cancelled: false, done: false,
        abortController: new AbortController(),
      };
      batch = current;
      render();
      Promise.all([runWorker(current), runWorker(current)]).then(() => {
        for (const item of current.items.slice(current.next)) current.failed.push(item);
        current.done = true;
        render();
      });
    }
    /** @param {SearchDownloadBatch} current */
    async function runWorker(current) {
      while ((() => { const v = (!current.cancelled); return /** @type {any} */ ([() => v, () => (current.next < current.items.length)][Number(Boolean(v))])(); })()) {
        const item = /** @type {SearchDownloadItem} */ (current.items[current.next++]);
        if (current.uncertain.some(previous => previous.link === item.link)) {
          current.skippedUncertain.push(item);
          render();
          continue;
        }
        const options = { quiet: true, batch: current, observeSharedOnCancel: true };
        const result = await deps.downloadFileDetailed(item.filename, item.link, options);
        if (result === "started") current.started++;
        else if ((() => { const v = (result === "uncertain"); return /** @type {any} */ ([() => v, () => (!current.uncertain.some(previous => previous.link === item.link))][Number(Boolean(v))])(); })()) current.uncertain.push(item);
        else if (result === "cancelled") current.failed.push(item);
        else if (result === "failed") {
          if (current.uncertain.some(previous => previous.link === item.link)) current.blockedFailures.push(item);
          else current.failed.push(item);
        }
        render();
      }
    }
    function cancel() {
      if (!batch) return;
      batch.cancelled = true;
      batch.abortController.abort();
      render();
    }
    function retry() { if ((() => { const v = (batch?.done); return /** @type {any} */ ([() => v, () => (/** @type {any} */ (batch).failed.length)][Number(Boolean(v))])(); })()) start(/** @type {any} */ (batch).failed, true); }
    function close() {
      if (batch?.done) { batch = null; deps.render(batch, uncertain, actions, true); }
    }
    const actions = {
      /** @param {string} link */
      acknowledge(link) { if ((() => { const v = (!batch); return /** @type {any} */ ([() => (/** @type {any} */ (batch).done), () => v][Number(Boolean(v))])(); })()) acknowledge(link); },
      cancel, retry, close,
    };
    return { start, render, onUncertain, ...actions, acknowledge,
      get batch() { return batch; }, get uncertain() { return uncertain; },
      isActive: () => !!((() => { const v = (batch); return /** @type {any} */ ([() => v, () => (!/** @type {any} */ (batch).done)][Number(Boolean(v))])(); })()),
    };
  }
  globalThis.VoiceOfMLDownloadBatch = { create };
})();
