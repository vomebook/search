// Owns the restore task and its preview-to-validated transition. The host
// renders snapshots and detaches the displayed pagination window on cancellation.
(function () {
  /** @param {SearchPositionRestoreInput} input */
  function createTask({ key, position, previous, backend }) {
    const reusable = previous?.key === key && previous.position.anchorId === position.anchorId ? previous : null;
    const pinned = backend ?? reusable?.backend;
    const reused = reusable?.backend === pinned ? reusable : null;
    return /** @type {SearchPositionRestoreTask} */ ({ key, controller: new AbortController(),
      position: { ...position }, backend: pinned,
      lookup: reused?.lookup, ready: reused?.ready || new Map() });
  }

  /** @param {SearchPositionRestorationHost} host */
  function create(host) {
    const { snapshots } = host;
    /** @type {SearchPositionRestoreTask | null} */
    let active = null;
    let entry = 0;

    function cancel() {
      snapshots.cancelClone();
      entry++;
      const previous = active;
      active = null;
      const windowController = host.detachWindow();
      if (previous) host.status("cancelled", "");
      // Both owners and their UI are cleared before abort listeners can reenter.
      windowController?.abort();
      previous?.controller.abort();
    }

    /** @param {string} key @param {SearchPositionRestoreOptions} options */
    function resolveRestoreRequest(key, options) {
      const same = active?.key === key ? active : null;
      const previous = same?.failed && !options.position ? same : null;
      const position = options.position || previous?.position || host.getPosition(key);
      return { same, previous, position };
    }

    /** @param {string} key @param {SearchPositionRestoreOptions} [options] */
    function start(key, options = {}) {
      const { same, previous, position } = resolveRestoreRequest(key, options);
      if (!globalThis.VoiceOfMLPositionPolicy.validPosition(position)) return false;
      host.noteSearchIntent();
      if (!options.position && same && !same.failed) return true;
      const stillOwnsSearch = host.retireSearch();
      if (!stillOwnsSearch) return false;
      cancel();
      if (!stillOwnsSearch()) return false;
      const task = createTask({ key, position, previous, backend: options.backend });
      active = task;
      host.status("started", "正在恢复上次位置…");
      void run(task, options.viewport);
      return true;
    }

    /** @param {(key: string, backend: SearchResultBackend | undefined) => boolean} canRetry */
    function resume(canRetry) {
      if (!active?.failed || !globalThis.VoiceOfMLSearchRecovery.isRecoverable(active.error)) return false;
      if (canRetry(active.key, active.backend)) start(active.key);
      return true;
    }

    /** @param {number} page @param {SearchRecentPage} data */
    function rememberPreviewPage(page, data) {
      if (active?.preview) (active.cachedPages ||= new Map()).set(page, data);
    }

    /** @param {number} page */
    function claimsPage(page) {
      if (!active) return false;
      if (active.restorePages) return active.restorePages.has(page);
      if (page === 1) return true;
      const pageSize = JSON.parse(active.key).pageSize;
      const target = Math.floor(active.position.index / pageSize) + 1;
      return Math.abs(page - target) <= 1;
    }

    /** @param {SearchPositionViewport | null} viewport @param {SearchPosition} position @param {SearchPositionRestoreTask} task */
    function showPreview(viewport, position, task) {
      if (!globalThis.VoiceOfMLPositionPolicy.validViewport(viewport, position, host.stableId)) return;
      const query = JSON.parse(position.key);
      const size = query.pageSize;
      const results = new Array(Math.min(viewport.total, position.loadedPage * size));
      for (const [index, record] of viewport.records) if (Number.isInteger(index) && index >= 0 && index < results.length) results[index] = record;
      const snapshot = { version: globalThis.VoiceOfMLSnapshotPolicy.VERSION, key: position.key, results, total: viewport.total,
        loadedPage: position.loadedPage, pageCache: {}, hasMore: results.length < viewport.total,
        resultBackend: viewport.resultBackend || host.preferredBackend?.(query) || "api",
        window: { preview: true, generation: viewport.generation, pages: [], count: Object.keys(results).length }, estimatedHeight: viewport.estimatedHeight,
        heightCache: viewport.records.map(([, record, height]) => /** @type {SearchSnapshotHeightEntry} */ ([host.stableId(record), {height, measurementKey: viewport.measurementKey}])),
        scroll: {index: position.index, offset: position.offset, viewKey: position.key}, savedAt: Date.now() };
      task.preview = true;
      snapshots.put(position.key, snapshot);
      host.restoreSnapshot(position.key, true);
      snapshots.remove(position.key);
      host.status("preview", "已恢复上次画面，正在核对结果…");
    }

    /** @param {VoiceOfMLSearchViewProjection} query @param {SearchPositionRestorePage} lookup @param {SearchPosition} position */
    function planRestoreWindow(query, lookup, position) {
      const total = lookup.total, limit = Math.max(0, total - 1);
      const anchorIndex = /** @type {number} */ (lookup.anchor_index);
      const index = Number.isInteger(anchorIndex) && anchorIndex >= 0 && anchorIndex < total
        ? anchorIndex : Math.min(position.index, limit);
      const targetPage = Math.floor(index / query.pageSize) + 1;
      const lastPage = Math.max(1, Math.ceil(total / query.pageSize));
      const firstNeighbor = Math.max(1, targetPage - 1);
      const pages = Array.from({length: Math.min(lastPage, targetPage + 1) - firstNeighbor + 1}, (_, i) => firstNeighbor + i);
      return { query, lookup, total, limit, index, targetPage, lastPage, pages };
    }

    /** @param {SearchPositionRestoreTask} task @param {ReturnType<typeof planRestoreWindow>} plan
     * @param {{page: number, data?: SearchPositionRestorePage | undefined, error?: unknown}[]} responses */
    function retainRestorePages(task, { query, lookup }, responses) {
      for (const {page, data, error} of responses) if (!error) {
        host.validatePage(data, page, query.pageSize, lookup);
        task.ready.set(page, /** @type {SearchPositionRestorePage} */ (data));
      }
      const failure = responses.find(response => response.error);
      if (failure) throw failure.error;
    }

    /** @param {SearchPositionRestoreTask} task @param {ReturnType<typeof planRestoreWindow>} plan */
    function mergePreviewPages(task, { lookup, total }) {
      // Preview pages are authoritative only on the same backend and generation.
      for (const [page, data] of task.cachedPages || []) {
        if (!task.ready.has(page) && data.resultBackend === task.backend && data.generation === lookup.generation && data.total === total) task.ready.set(page, data);
      }
    }

    /** @param {SearchPositionRestoreTask} task */
    function resetRestoreLookup(task) {
      task.lookup = null;
      task.restorePages = undefined;
      task.ready.clear();
    }

    /** @param {SearchPositionRestoreTask} task @param {SearchPosition} position */
    function reconcilePreviewAnchor(task, position) {
      const latest = task.preview ? host.capturePreviewAnchor() : null;
      // Preserve geometry when the reader moved into a hole; a missing ID
      // at the untouched saved location still uses the nearby fallback.
      const geometry = latest && !latest.anchorId &&
        (latest.index !== task.position.index || latest.offset !== task.position.offset) ? latest : null;
      let needsLookup = false;
      if (latest?.anchorId) {
        const { anchorId, offset } = latest;
        if (anchorId !== position.anchorId) {
          position = task.position = {...position, index: latest.index, offset, anchorId};
          needsLookup = ![...task.ready.values()].some(data => data.results.some(item => host.stableId(item) === anchorId));
        } else position = task.position = {...position, offset};
      }
      return { position, geometry, needsLookup };
    }

    /** @param {SearchPositionRestoreTask['ready']} ready @param {SearchPosition} position @param {ReturnType<typeof planRestoreWindow>} plan */
    function materializeRestoreRows(ready, position, { query, total, targetPage, lastPage }) {
      // Empty slots reserve scroll geometry only; visible slots are fetched on demand.
      let lastReady = 1;
      for (const page of ready.keys()) lastReady = Math.max(lastReady, page);
      const page = Math.min(lastPage, Math.max(position.loadedPage, targetPage + 1, lastReady));
      const results = new Array(Math.min(total, page * query.pageSize));
      let found = -1;
      for (const [number, data] of ready) data.results.forEach((record, offset) => {
        const index = (number - 1) * query.pageSize + offset;
        results[index] = record;
        if (host.stableId(record) === position.anchorId) found = index;
      });
      return { page, results, found };
    }

    /** @param {SearchPositionRestoreTask} task @param {string} key @param {ReturnType<typeof planRestoreWindow>} plan
     * @param {ReturnType<typeof reconcilePreviewAnchor>} preview */
    function finishRestore(task, key, plan, { position, geometry }) {
      const { lookup, total, limit, index } = plan;
      const { page, results, found } = materializeRestoreRows(task.ready, position, plan);
      const snapshot = { version: globalThis.VoiceOfMLSnapshotPolicy.VERSION, key, results, total,
        loadedPage: page, pageCache: {}, hasMore: results.length < total,
        resultBackend: task.backend,
        window: { generation: lookup.generation, pages: [...task.ready.keys()], count: [...task.ready.values()].reduce((sum, data) => sum + data.results.length, 0) },
        estimatedHeight: host.estimatedHeight(), heightCache: [], heightRecords: [],
        scroll: { index: geometry ? Math.min(geometry.index, limit) : found < 0 ? index : found,
          offset: total ? geometry?.offset ?? position.offset : 0, viewKey: key }, savedAt: Date.now() };
      active = null;
      host.status("finished", "");
      if (task.preview && (geometry || found === position.index)) host.applyPreview(snapshot);
      else {
        snapshots.putRestored(key, snapshot);
        host.restoreSnapshot(key);
      }
      snapshots.trim();
      if (!geometry && found < 0 && position.anchorId) host.notify("搜索结果已变化，已恢复到原位置附近");
    }

    /** @param {SearchPositionRestoreTask} task @param {unknown} error */
    function reportRestoreFailure(task, error) {
      const err = /** @type {Error} */ (error);
      task.failed = true;
      task.error = err;
      if (err.message === "RESTORE_PAGE_CHANGED") {
        resetRestoreLookup(task);
        host.status("failed", "搜索数据已更新，请重试恢复");
      } else {
        host.status("failed", "暂时无法加载原位置附近的结果");
      }
    }

    /** @param {SearchPositionRestoreTask} task @param {SearchPositionViewport | null | undefined} viewport */
    async function run(task, viewport) {
      const { key, controller } = task;
      let position = task.position;
      const current = () => active === task && key === host.currentKey() && !controller.signal.aborted;
      const waitingForDrag = () => task.preview && host.isDragging() && current();
      try {
        const query = JSON.parse(key);
        if (viewport === undefined) viewport = await host.readViewport(key);
        if (!current()) return;
        showPreview(viewport, position, task);
        while (current()) {
          if (!task.lookup) {
            const {data, backend} = await host.lookupPage(query, controller.signal, position.anchorId, task.backend);
            if (!current()) return;
            host.validatePage(data, 1, query.pageSize);
            task.backend = backend;
            task.lookup = data;
          }
          const lookup = task.lookup;
          const pinnedQuery = {...query, resultBackend: task.backend};
          task.ready.set(1, lookup);
          const plan = planRestoreWindow(query, lookup, position);
          task.restorePages = new Set(plan.pages);
          mergePreviewPages(task, plan);
          const responses = await Promise.all(plan.pages.map(async page => {
            try { return {page, data: task.ready.get(page) || await host.fetchPage(pinnedQuery, page, controller.signal)}; }
            catch (error) { return {page, error}; }
          }));
          if (!current()) return;
          retainRestorePages(task, plan, responses);
          while (waitingForDrag()) await new Promise(resolve => setTimeout(resolve, 30));
          if (!current()) return;
          const preview = reconcilePreviewAnchor(task, position);
          position = preview.position;
          if (preview.needsLookup) {
            resetRestoreLookup(task);
            continue;
          }
          finishRestore(task, key, plan, preview);
          return;
        }
      } catch (error) {
        if (current()) reportRestoreFailure(task, error);
      }
    }
    return { get current() { return active; }, get entry() { return entry; }, start, cancel, resume, rememberPreviewPage, claimsPage };
  }
  globalThis.VoiceOfMLPositionRestoration = { create };
})();
