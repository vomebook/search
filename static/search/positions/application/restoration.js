// Owns the restore task and its preview-to-validated transition. The host
// renders snapshots and detaches the displayed pagination window on cancellation.
(function () {
  /** @param {SearchPositionRestoreInput} input */
  function createTask({ key, position, previous, backend }) {
    const pinned = (() => { const v = (backend); return /** @type {any} */ ([() => v, () => (previous?.backend)][Number(v === null) + Number(v === undefined)])(); })();
    const reusable = (() => { const v = ((() => { const v = ((() => { const v = (previous?.key === key); return /** @type {any} */ ([() => v, () => (/** @type {any} */ (previous).backend === pinned)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (/** @type {any} */ (previous).position.anchorId === position.anchorId)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => (null), () => (previous)][Number(Boolean(v))])(); })();
    return /** @type {SearchPositionRestoreTask} */ ({ key, controller: new AbortController(),
      position: { ...position }, backend: pinned,
      lookup: reusable?.lookup, ready: (() => { const v = (reusable?.ready); return /** @type {any} */ ([() => (new Map()), () => v][Number(Boolean(v))])(); })() });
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
      const same = (() => { const v = (active?.key === key); return /** @type {any} */ ([() => (null), () => (active)][Number(Boolean(v))])(); })();
      const previous = (() => { const v = ((() => { const v = (same?.failed); return /** @type {any} */ ([() => v, () => (!options.position)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => (null), () => (same)][Number(Boolean(v))])(); })();
      const position = (() => { const v = ((() => { const v = (options.position); return /** @type {any} */ ([() => (previous?.position), () => v][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => (host.getPosition(key)), () => v][Number(Boolean(v))])(); })();
      return { same, previous, position };
    }

    /** @param {string} key @param {SearchPositionRestoreOptions} [options] */
    function start(key, options = {}) {
      const { same, previous, position } = resolveRestoreRequest(key, options);
      if (!globalThis.VoiceOfMLPositionPolicy.validPosition(position)) return false;
      host.noteSearchIntent();
      if ((() => { const v = ((() => { const v = (!options.position); return /** @type {any} */ ([() => v, () => (same)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (!same.failed)][Number(Boolean(v))])(); })()) return true;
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
      if ((() => { const v = (!active?.failed); return /** @type {any} */ ([() => (!globalThis.VoiceOfMLSearchRecovery.isRecoverable(/** @type {any} */ (active).error)), () => v][Number(Boolean(v))])(); })()) return false;
      if (canRetry(/** @type {any} */ (active).key, /** @type {any} */ (active).backend)) start(/** @type {any} */ (active).key);
      return true;
    }

    /** @param {number} page @param {SearchRecentPage} data */
    function rememberPreviewPage(page, data) {
      if (active?.preview) (active.cachedPages ||= new Map()).set(page, data);
    }

    /** @param {SearchPositionViewport | null} viewport @param {SearchPosition} position @param {SearchPositionRestoreTask} task */
    function showPreview(viewport, position, task) {
      if (!globalThis.VoiceOfMLPositionPolicy.validViewport(viewport, position, host.stableId)) return;
      const size = JSON.parse(position.key).pageSize;
      const results = new Array(Math.min(viewport.total, position.loadedPage * size));
      for (const [index, record] of viewport.records) if ((() => { const v = ((() => { const v = (Number.isInteger(index)); return /** @type {any} */ ([() => v, () => (index >= 0)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (index < results.length)][Number(Boolean(v))])(); })()) results[index] = record;
      const snapshot = { version: globalThis.VoiceOfMLSnapshotPolicy.VERSION, key: position.key, results, total: viewport.total,
        loadedPage: position.loadedPage, pageCache: {}, hasMore: results.length < viewport.total,
        resultBackend: viewport.resultBackend,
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
      const index = (() => { const v = ((() => { const v = ((() => { const v = (Number.isInteger(anchorIndex)); return /** @type {any} */ ([() => v, () => (anchorIndex >= 0)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (anchorIndex < total)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => (Math.min(position.index, limit)), () => (anchorIndex)][Number(Boolean(v))])(); })();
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
      for (const [page, data] of (() => { const v = (task.cachedPages); return /** @type {any} */ ([() => ([]), () => v][Number(Boolean(v))])(); })()) {
        if ((() => { const v = ((() => { const v = ((() => { const v = (!task.ready.has(page)); return /** @type {any} */ ([() => v, () => (data.resultBackend === task.backend)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (data.generation === lookup.generation)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (data.total === total)][Number(Boolean(v))])(); })()) task.ready.set(page, data);
      }
    }

    /** @param {SearchPositionRestoreTask} task */
    function resetRestoreLookup(task) {
      task.lookup = null;
      task.ready.clear();
    }

    /** @param {SearchPositionRestoreTask} task @param {SearchPosition} position */
    function reconcilePreviewAnchor(task, position) {
      const latest = (() => { const v = (task.preview); return /** @type {any} */ ([() => (null), () => (host.capturePreviewAnchor())][Number(Boolean(v))])(); })();
      // Preserve geometry when the reader moved into a hole; a missing ID
      // at the untouched saved location still uses the nearby fallback.
      const geometry = (() => { const v = ((() => { const v = ((() => { const v = (latest); return /** @type {any} */ ([() => v, () => (!latest.anchorId)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => ((() => { const v = (latest.index !== task.position.index); return /** @type {any} */ ([() => (latest.offset !== task.position.offset), () => v][Number(Boolean(v))])(); })())][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => (null), () => (latest)][Number(Boolean(v))])(); })();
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
        scroll: { index: (() => { const v = (geometry); return /** @type {any} */ ([() => ((() => { const v = (found < 0); return /** @type {any} */ ([() => (found), () => (index)][Number(Boolean(v))])(); })()), () => (Math.min(geometry.index, limit))][Number(Boolean(v))])(); })(),
          offset: (() => { const v = (total); return /** @type {any} */ ([() => (0), () => ((() => { const v = (geometry?.offset); return /** @type {any} */ ([() => v, () => (position.offset)][Number(v === null) + Number(v === undefined)])(); })())][Number(Boolean(v))])(); })(), viewKey: key }, savedAt: Date.now() };
      active = null;
      host.status("finished", "");
      if ((() => { const v = (task.preview); return /** @type {any} */ ([() => v, () => ((() => { const v = (geometry); return /** @type {any} */ ([() => (found === position.index), () => v][Number(Boolean(v))])(); })())][Number(Boolean(v))])(); })()) host.applyPreview(snapshot);
      else {
        snapshots.putRestored(key, snapshot);
        host.restoreSnapshot(key);
      }
      snapshots.trim();
      if ((() => { const v = ((() => { const v = (!geometry); return /** @type {any} */ ([() => v, () => (found < 0)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (position.anchorId)][Number(Boolean(v))])(); })()) host.notify("搜索结果已变化，已恢复到原位置附近");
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
      const current = () => (() => { const v = ((() => { const v = (active === task); return /** @type {any} */ ([() => v, () => (key === host.currentKey())][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (!controller.signal.aborted)][Number(Boolean(v))])(); })();
      const waitingForDrag = () => (() => { const v = ((() => { const v = (task.preview); return /** @type {any} */ ([() => v, () => (host.isDragging())][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (current())][Number(Boolean(v))])(); })();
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
          const responses = await Promise.all(plan.pages.map(async page => {
            try { return {page, data: task.ready.get(page) || await host.fetchPage(pinnedQuery, page, controller.signal)}; }
            catch (error) { return {page, error}; }
          }));
          if (!current()) return;
          retainRestorePages(task, plan, responses);
          while (waitingForDrag()) await new Promise(resolve => setTimeout(resolve, 30));
          if (!current()) return;
          mergePreviewPages(task, plan);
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
    return { get current() { return active; }, get entry() { return entry; }, start, cancel, resume, rememberPreviewPage };
  }
  globalThis.VoiceOfMLPositionRestoration = { create };
})();
