// Queue rendering receives state and actions; it does not own batch transitions.
(function () {
  /** @typedef {Pick<SearchDownloadBatch, "items" | "started" | "failed" | "blockedFailures" | "skippedUncertain" | "uncertain" | "cancelled" | "done">} QueueBatch */
  /** @param {SearchDownloadItem} item */
  function describeItem(item) {
    return `${JSON.stringify(item.filename)}（${JSON.stringify(item.link)}）`;
  }
  /** @param {SearchDownloadQueueActions} actions @returns {HTMLElement} */
  function createPanel(actions) {
    const panel = document.createElement("section");
    panel.id = "download-queue";
    panel.className = "download-queue";
    panel.style.maxHeight = "calc(100vh - 32px)";
    panel.style.overflowY = "auto";
    panel.setAttribute("aria-label", "批量下载");
    panel.innerHTML = '<span role="status" aria-live="polite"></span><div data-uncertain-list></div><button type="button" data-queue="cancel">取消待下载</button><button type="button" data-queue="retry">重试失败项</button><button type="button" data-queue="close">关闭</button>';
    const status = /** @type {HTMLElement} */ (panel.querySelector('[role="status"]'));
    status.style.maxHeight = "min(40vh, 240px)";
    status.style.overflowY = "auto";
    status.style.overflowWrap = "anywhere";
    status.style.wordBreak = "break-word";
    panel.addEventListener("click", event => {
      const target = /** @type {HTMLElement} */ (event.target);
      if (target.dataset.acknowledgeLink) actions.acknowledge(target.dataset.acknowledgeLink);
      const action = target.dataset.queue;
      if (action === "cancel") actions.cancel();
      if (action === "retry") actions.retry();
      if (action === "close") actions.close();
    });
    document.body.appendChild(panel);
    return panel;
  }
  /** @param {HTMLElement} panel @param {QueueBatch} batch */
  function renderStatus(panel, batch) {
    const uncertainFiles = batch.uncertain.map(describeItem).join("、");
    const blockedFiles = batch.blockedFailures.map(describeItem).join("、");
    const skippedFiles = batch.skippedUncertain.map(describeItem).join("、");
    const status = /** @type {HTMLElement} */ (panel.querySelector('[role="status"]'));
    const cancellation = (() => { const v = (!batch.cancelled); return /** @type {any} */ ([() => ((() => { const v = (batch.done); return /** @type {any} */ ([() => ("已取消待下载 · 正在确认共享下载结果 · "), () => ("已取消待下载 · ")][Number(Boolean(v))])(); })()), () => ("")][Number(Boolean(v))])(); })();
    status.textContent = `${cancellation}已发起 ${batch.started}/${batch.items.length} · 失败 ${batch.failed.length} · 本次失败但此前状态不确定（不自动重试） ${batch.blockedFailures.length}${(() => { const v = (blockedFiles); return /** @type {any} */ ([() => (""), () => (`：${blockedFiles}`)][Number(Boolean(v))])(); })()} · 因状态不确定跳过重试 ${batch.skippedUncertain.length}${(() => { const v = (skippedFiles); return /** @type {any} */ ([() => (""), () => (`：${skippedFiles}`)][Number(Boolean(v))])(); })()} · 状态不确定 ${batch.uncertain.length}${(() => { const v = (uncertainFiles); return /** @type {any} */ ([() => (""), () => (`：${uncertainFiles}`)][Number(Boolean(v))])(); })()}。请在浏览器下载列表查看文件进度，不确定项请检查后再手动重试。`;
  }
  /** @param {HTMLElement} panel @param {QueueBatch} batch */
  function renderUncertainList(panel, batch) {
    const uncertainList = /** @type {HTMLElement} */ (panel.querySelector('[data-uncertain-list]'));
    uncertainList.replaceChildren();
    for (const item of batch.uncertain) {
      const row = document.createElement("div");
      const label = document.createElement("span");
      label.textContent = describeItem(item) + " ";
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = "已检查下载列表，清除此项记录";
      button.dataset.acknowledgeLink = item.link;
      button.disabled = !batch.done;
      row.append(label, button);
      uncertainList.append(row);
    }
  }
  /** @param {HTMLElement} panel @param {QueueBatch} batch @param {SearchDownloadBatch | null} downloadBatch */
  function renderQueueActions(panel, batch, downloadBatch) {
    /** @type {HTMLElement} */ (panel.querySelector('[data-queue="cancel"]')).hidden = (() => { const v = (batch.done); return /** @type {any} */ ([() => (batch.cancelled), () => v][Number(Boolean(v))])(); })();
    /** @type {HTMLElement} */ (panel.querySelector('[data-queue="retry"]')).hidden = (() => { const v = (!batch.done); return /** @type {any} */ ([() => (!batch.failed.length), () => v][Number(Boolean(v))])(); })();
    /** @type {HTMLElement} */ (panel.querySelector('[data-queue="close"]')).hidden = (() => { const v = (!batch.done); return /** @type {any} */ ([() => (!downloadBatch), () => v][Number(Boolean(v))])(); })();
  }
  /** @param {SearchDownloadBatch | null} downloadBatch @param {SearchDownloadItem[]} uncertainDownloads @param {SearchDownloadQueueActions} actions @param {boolean} reset */
  function render(downloadBatch, uncertainDownloads, actions, reset = false) {
    let panel = document.getElementById("download-queue");
    if (reset) { panel?.remove(); panel = null; }
    if ((() => { const v = (!downloadBatch); return /** @type {any} */ ([() => v, () => (!uncertainDownloads.length)][Number(Boolean(v))])(); })()) { panel?.remove(); return; }
    const batch = (() => { const v = (downloadBatch); return /** @type {any} */ ([() => ({
      items: [], started: 0, failed: [], blockedFailures: [], skippedUncertain: [],
      uncertain: uncertainDownloads, cancelled: false, done: true,
    }), () => v][Number(Boolean(v))])(); })();
    if (!panel) panel = createPanel(actions);
    renderStatus(panel, batch);
    renderUncertainList(panel, batch);
    renderQueueActions(panel, batch, downloadBatch);
  }
  globalThis.VoiceOfMLDownloadQueue = { render };
})();
