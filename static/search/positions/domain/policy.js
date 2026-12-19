// Persistence budgets and validation of untrusted IndexedDB values.
(function () {
  const POSITION_MAX = 500, POSITION_TTL = 90 * 24 * 60 * 60 * 1000;
  const VIEWPORT_MAX = 64, VIEWPORT_BYTES_MAX = 64 * 1024;
  const RECENT_PAGE_MAX = 32, RECENT_PAGE_BYTES_MAX = 256 * 1024;
  const RECENT_PAGE_TTL = 7 * 24 * 60 * 60 * 1000;

  /** @param {unknown} value @param {number} ttl @returns {boolean} */
  function validPositionTime(value, ttl) {
    return (() => { const v = ((() => { const v = (typeof value === "number"); return /** @type {any} */ ([() => v, () => (/** @type {any} */ (value) <= Date.now() + 1000)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (/** @type {any} */ (value) > Date.now() - ttl)][Number(Boolean(v))])(); })();
  }

  /** @param {unknown} value @returns {value is SearchPosition} */
  function validPosition(value) {
    if ((() => { const v = (!value); return /** @type {any} */ ([() => (typeof value !== "object"), () => v][Number(Boolean(v))])(); })()) return false;
    const item = /** @type {SearchPosition} */ (value);
    return (() => { const v = ((() => { const v = ((() => { const v = ((() => { const v = ((() => { const v = ((() => { const v = ((() => { const v = ((() => { const v = ((() => { const v = (item.version === 1); return /** @type {any} */ ([() => v, () => (typeof item.key === "string")][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (Number.isInteger(item.index))][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (item.index >= 0)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (Number.isFinite(item.offset))][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (item.offset >= 0)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (Number.isInteger(item.loadedPage))][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (item.loadedPage >= 1)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (typeof item.anchorId === "string")][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (validPositionTime(item.savedAt, POSITION_TTL))][Number(Boolean(v))])(); })();
  }

  /** @param {unknown} value */
  function validFolder(value) {
    const folder = /** @type {Record<string, unknown>} */ (value).Folder;
    return (() => { const v = (folder == null); return /** @type {any} */ ([() => ((() => { const v = (Array.isArray(folder)); return /** @type {any} */ ([() => v, () => (Array.from(/** @type {any} */ (folder)).every(item => typeof item === "string"))][Number(Boolean(v))])(); })()), () => v][Number(Boolean(v))])(); })();
  }
  /** @param {unknown} value */
  function validSize(value) {
    const size = /** @type {Record<string, unknown>} */ (value).Size;
    return (() => { const v = ((() => { const v = (size == null); return /** @type {any} */ ([() => (typeof size === "string"), () => v][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => ((() => { const v = ((() => { const v = (typeof size === "number"); return /** @type {any} */ ([() => v, () => (Number.isFinite(size))][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (/** @type {any} */ (size) >= 0)][Number(Boolean(v))])(); })()), () => v][Number(Boolean(v))])(); })();
  }
  /** @param {unknown} value */
  function validRenderingRecord(value) {
    if ((() => { const v = ((() => { const v = (!value); return /** @type {any} */ ([() => (typeof value !== "object"), () => v][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => (Array.isArray(value)), () => v][Number(Boolean(v))])(); })()) return false;
    const record = /** @type {Record<string, unknown>} */ (value);
    return (() => { const v = ((() => { const v = ((() => { const v = ((() => { const v = (typeof record.File === "string"); return /** @type {any} */ ([() => v, () => ((() => { const v = (record.Repo == null); return /** @type {any} */ ([() => (typeof record.Repo === "string"), () => v][Number(Boolean(v))])(); })())][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => ((() => { const v = (record.Extension == null); return /** @type {any} */ ([() => (typeof record.Extension === "string"), () => v][Number(Boolean(v))])(); })())][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (validFolder(record))][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (validSize(record))][Number(Boolean(v))])(); })();
  }

  /** @param {SearchPositionViewport} viewport @param {SearchPosition} position */
  function validViewportIdentity(viewport, position) {
    return (() => { const v = ((() => { const v = ((() => { const v = ((() => { const v = ((() => { const v = ((() => { const v = (viewport.key === position.key); return /** @type {any} */ ([() => v, () => (validPositionTime(viewport.savedAt, POSITION_TTL))][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (Number.isInteger(viewport.total))][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (viewport.total > position.index)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (viewport.total <= 0x7ffffffe)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (Number.isInteger(position.index))][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (position.index >= 0)][Number(Boolean(v))])(); })();
  }
  /** @param {SearchPositionViewport} viewport */
  function validViewportShape(viewport) {
    return (() => { const v = ((() => { const v = ((() => { const v = ((() => { const v = ((() => { const v = ((() => { const v = (viewport.resultBackend == null); return /** @type {any} */ ([() => (viewport.resultBackend === "local"), () => v][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => (viewport.resultBackend === "api"), () => v][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (Array.isArray(viewport.records))][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (viewport.records.length > 0)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (viewport.records.length <= 80)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => ((() => { const v = ((() => { const v = (viewport.estimatedHeight == null); return /** @type {any} */ ([() => (viewport.estimatedHeight === 0), () => v][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => (validHeight(viewport.estimatedHeight)), () => v][Number(Boolean(v))])(); })())][Number(Boolean(v))])(); })();
  }
  /** @param {number} height */
  function validHeight(height) { return (() => { const v = ((() => { const v = (Number.isFinite(height)); return /** @type {any} */ ([() => v, () => (height > 0)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (height <= 1000000)][Number(Boolean(v))])(); })(); }
  /** @param {SearchPositionViewport} viewport @param {SearchPosition} position */
  function validViewportMetadata(viewport, position) {
    return (() => { const v = (validViewportIdentity(viewport, position)); return /** @type {any} */ ([() => v, () => (validViewportShape(viewport))][Number(Boolean(v))])(); })();
  }
  /** @param {unknown} tuple @param {number} total @param {Set<number>} indexes */
  function validViewportTuple(tuple, total, indexes) {
    if ((() => { const v = (!Array.isArray(tuple)); return /** @type {any} */ ([() => (/** @type {any} */ (tuple).length !== 3), () => v][Number(Boolean(v))])(); })()) return false;
    const [index, record, height] = /** @type {any[]} */ (tuple);
    return (() => { const v = ((() => { const v = ((() => { const v = ((() => { const v = ((() => { const v = (Number.isInteger(index)); return /** @type {any} */ ([() => v, () => (index >= 0)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (index < total)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (!indexes.has(index))][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (validRenderingRecord(record))][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (validHeight(height))][Number(Boolean(v))])(); })();
  }
  /** @param {unknown} value @param {SearchPosition | null | undefined} position
   * @param {(record: unknown) => string} stableId @returns {value is SearchPositionViewport} */
  function validViewport(value, position, stableId) {
    if ((() => { const v = ((() => { const v = (!position); return /** @type {any} */ ([() => (!value), () => v][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => (typeof value !== "object"), () => v][Number(Boolean(v))])(); })()) return false;
    const viewport = /** @type {SearchPositionViewport} */ (value);
    if (!validViewportMetadata(viewport, /** @type {any} */ (position))) return false;
    const indexes = new Set();
    let anchor = false;
    for (const tuple of viewport.records) {
      if (!validViewportTuple(tuple, viewport.total, indexes)) return false;
      const [index, record] = tuple;
      indexes.add(index);
      if ((() => { const v = (index === /** @type {any} */ (position).index); return /** @type {any} */ ([() => v, () => (stableId(record) === /** @type {any} */ (position).anchorId)][Number(Boolean(v))])(); })()) anchor = true;
    }
    return anchor;
  }

  /** @param {SearchRecentPage} entry @param {string} key @param {number} page @param {SearchRecentPageExpected} expected */
  function validRecentPageIdentity(entry, key, page, expected) {
    return (() => { const v = ((() => { const v = ((() => { const v = ((() => { const v = ((() => { const v = ((() => { const v = ((() => { const v = ((() => { const v = (entry.key === key); return /** @type {any} */ ([() => v, () => (validPositionTime(entry.savedAt, RECENT_PAGE_TTL))][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (!!expected.generation)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (((() => { const v = (entry.resultBackend); return /** @type {any} */ ([() => v, () => (null)][Number(v === null) + Number(v === undefined)])(); })()) === ((() => { const v = (expected.query.resultBackend); return /** @type {any} */ ([() => v, () => (null)][Number(v === null) + Number(v === undefined)])(); })()))][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (Array.isArray(entry.results))][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (Array.isArray(entry.id))][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (entry.id.length === 2)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (entry.id[0] === key)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (entry.id[1] === page)][Number(Boolean(v))])(); })();
  }
  /** @param {SearchRecentPage} entry */
  function validRecentPageRecords(entry) {
    return (() => { const v = (Object.keys(entry.results).length === entry.results.length); return /** @type {any} */ ([() => v, () => (entry.results.every(validRenderingRecord))][Number(Boolean(v))])(); })();
  }
  /** @param {SearchRecentPage} entry @param {string} key @param {number} page @param {SearchRecentPageExpected} expected */
  function validRecentPageMetadata(entry, key, page, expected) {
    return (() => { const v = (validRecentPageIdentity(entry, key, page, expected)); return /** @type {any} */ ([() => v, () => (validRecentPageRecords(entry))][Number(Boolean(v))])(); })();
  }
  /** @param {unknown} value @param {string} key @param {number} page
   * @param {SearchRecentPageExpected} expected
   * @returns {value is SearchRecentPage} */
  function validRecentPage(value, key, page, expected) {
    if ((() => { const v = (!value); return /** @type {any} */ ([() => (typeof value !== "object"), () => v][Number(Boolean(v))])(); })()) return false;
    const entry = /** @type {SearchRecentPage} */ (value);
    if (!validRecentPageMetadata(entry, key, page, expected)) return false;
    try { VoiceOfMLSearchWindowPage.validate(entry, page, expected.query.pageSize, expected); }
    catch (_) { return false; }
    return true;
  }
  Object.assign(globalThis, {VoiceOfMLPositionPolicy: {POSITION_MAX, POSITION_TTL, VIEWPORT_MAX,
    VIEWPORT_BYTES_MAX, RECENT_PAGE_MAX, RECENT_PAGE_BYTES_MAX, RECENT_PAGE_TTL,
    validPosition, validViewport, validRecentPage}});
})();
