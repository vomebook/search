// One Worker executes one decode at a time. Visible demand outranks queued
// prefetch; completed pages are bounded by count and RGBA bytes.
/** @typedef {ReturnType<typeof import('./reader-djvu-worker.mjs').createDjvuWorkerAdapter>} DjvuDecoder */
/** @typedef {Awaited<ReturnType<DjvuDecoder['page']>>} DjvuPage */
/** @typedef {Awaited<ReturnType<DjvuDecoder['geometry']>>} DjvuGeometry */
/** @typedef {Awaited<ReturnType<DjvuDecoder['text']>>} DjvuText */
/** @typedef {Awaited<ReturnType<DjvuDecoder['outline']>>} DjvuOutline */
/** @template T @typedef {{resolve(value: T): void, reject(reason?: unknown): void,
 * signal?: AbortSignal | undefined, cancel?: (() => void) | undefined, priority?: number | undefined,
 * bytes?: number | undefined, geometryKey?: string | undefined}} DjvuClient */
/** @typedef {{priority: number, seq: number, settled?: boolean, key: number | string}} DjvuTaskBase */
/** @typedef {DjvuTaskBase & {kind: 'page', page: number, targetDpi?: number | undefined, clients: Set<DjvuClient<DjvuPage>>}} PageTask */
/** @typedef {DjvuTaskBase & {kind: 'outline', page: 'outline', clients: Set<DjvuClient<DjvuOutline>>}} OutlineTask */
/** @typedef {DjvuTaskBase & {kind: 'geometry', page: string, number: number, clients: Set<DjvuClient<DjvuGeometry>>}} GeometryTask */
/** @typedef {DjvuTaskBase & {kind: 'text', page: string, number: number, clients: Set<DjvuClient<DjvuText>>}} TextTask */
/** @typedef {PageTask | OutlineTask | GeometryTask | TextTask} DjvuTask */

/** @param {Pick<DjvuDecoder, 'page' | 'outline' | 'geometry' | 'text' | 'close'>} decoder
 * @param {{maxBytes?: number | undefined, maxPages?: number | undefined}} [options] */
export function createDjvuScheduler(decoder, { maxBytes = 64 * 1024 * 1024, maxPages = 3 } = {}) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || !Number.isSafeInteger(maxPages) || maxPages < 1)
    throw new Error("DJVU_CACHE_LIMIT_INVALID");
  /** @type {Map<number | string, DjvuPage>} */
  const cache = new Map();
  /** @type {Map<number | string, DjvuTask>} */
  const pending = new Map();
  /** @type {DjvuTask | null} */
  let active = null;
  /** @type {{page: number | string, value: DjvuPage} | null} */
  let ephemeral = null;
  let closed = false, sequence = 0, retained = 0;
  const abort = () => new DOMException("DjVu render cancelled", "AbortError");
  /** @param {AbortSignal | undefined} signal */
  function closedOrAborted(signal) { return [closed, Boolean(signal?.aborted)].includes(true); }
  /** @param {number} page */
  function drop(page) {
    const value = cache.get(page);
    if (value) { retained -= value.image.data.byteLength; cache.delete(page); }
  }
  /** @param {number} page */
  function touch(page) {
    const value = cache.get(page);
    if (!value) return null;
    cache.delete(page); cache.set(page, value); return value;
  }
  /** @template T @param {Set<DjvuClient<T>>} clients @param {T} value */
  function resolveClients(clients, value) {
    for (const client of clients) {
      if (client.cancel) client.signal?.removeEventListener("abort", client.cancel);
      client.resolve(value);
    }
    clients.clear();
  }
  /** @param {DjvuTask} task @param {unknown} error */
  function rejectClients(task, error) {
    for (const client of task.clients) {
      if (client.cancel) client.signal?.removeEventListener("abort", client.cancel);
      client.reject(error);
    }
    task.clients.clear();
  }
  /** @param {PageTask} task @param {DjvuPage} value */
  function finishPage(task, value) {
    if (!value?.image || !(value.image.data instanceof Uint8ClampedArray)) throw new Error("DJVU_DECODE_INVALID");
    const bytes = value.image.data.byteLength;
    // A decode that was already running cannot be interrupted without losing
    // the document worker, but canceled demand must not populate the cache.
    if (task.clients.size) {
      if (bytes <= maxBytes) {
        drop(/** @type {number} */ (task.key)); cache.set(task.key, value); retained += bytes;
        while (cache.size > maxPages || retained > maxBytes) {
          const oldest = cache.keys().next().value;
          if (oldest === undefined) break;
          drop(/** @type {number} */ (oldest));
        }
      } else ephemeral = { page: task.key, value };
    }
    resolveClients(task.clients, value);
  }
  // Only demand may evict ahead of decoding. Geometry is supplied by the
  // adapter without scheduling an additional worker operation. Evictions are
  // deliberately not restored after failure/cancellation: retaining rollback
  // references would defeat the peak-memory saving.
  /** @param {PageTask} task */
  function reserve(task) {
    const demand = [...task.clients].filter(client => (client.priority || 0) >= 2);
    // Unknown demand or conflicting live estimates are not reliable enough
    // to justify dropping completed pages, regardless of client priority.
    if (!demand.length || demand.some(client => client.bytes === undefined)) return;
    const known = [...task.clients].filter(client => client.geometryKey !== undefined);
    if (known.some(client => client.geometryKey !== known[0]?.geometryKey)) return;
    const bytes = demand[0]?.bytes;
    if (bytes === undefined) return;
    while (retained > Math.max(0, maxBytes - bytes)) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      drop(/** @type {number} */ (oldest));
    }
  }
  /** @template T @param {DjvuTask} task @param {() => Promise<T>} decode @param {(value: T) => void} finish */
  function run(task, decode, finish) {
    Promise.resolve().then(() => {
      if (closed || !task.clients.size) throw abort();
      return decode();
    }).then(value => {
      task.settled = true;
      if (!closed) finish(value);
    }).catch(error => { task.settled = true; if (!closed) rejectClients(task, error); }).finally(() => {
      active = null;
      ephemeral = null;
      next();
    });
  }
  function next() {
    if (closed || active || !pending.size) return;
    const task = /** @type {DjvuTask} */ ([...pending.values()].sort((a, b) => b.priority - a.priority || a.seq - b.seq)[0]);
    pending.delete(task.key); active = task;
    if (task.kind === 'page') run(task, () => {
      reserve(task); return decoder.page(task.page, undefined, task.targetDpi);
    }, value => finishPage(task, value));
    else if (task.kind === 'outline') run(task, () => decoder.outline(), value => resolveClients(task.clients, value));
    else if (task.kind === 'geometry') run(task, () => decoder.geometry(task.number), value => resolveClients(task.clients, value));
    else run(task, () => decoder.text(task.number), value => resolveClients(task.clients, value));
  }
  /** @param {number} page @param {number} priority @param {number | string} key @param {number | undefined} targetDpi @returns {PageTask} */
  function pageTask(page, priority, key, targetDpi) {
    /** @type {DjvuTask | undefined} */
    let task = active?.key === key && !active.settled ? active : pending.get(key);
    if (!task) {
      task = { kind:'page', page, key, targetDpi, priority: Number(priority) || 0, seq: sequence++, clients: new Set() };
      pending.set(key, task);
    } else task.priority = Math.max(task.priority, Number(priority) || 0);
    if (task.kind !== 'page') throw new Error('DJVU_SCHEDULER_PROTOCOL');
    return task;
  }
  /** @template T @param {DjvuTaskBase & {page: number | string, clients: Set<DjvuClient<T>>}} task
   * @param {AbortSignal | undefined} signal @param {number} priority
   * @param {number} [bytes] @param {string} [geometryKey] @returns {Promise<T>} */
  function priorityClient(task, signal, priority, bytes, geometryKey) {
    return new Promise((resolve, reject) => {
      /** @type {DjvuClient<T>} */
      const client = { resolve, reject, signal, priority, bytes, geometryKey };
      const cancel = () => {
        signal?.removeEventListener("abort", cancel);
        task.clients.delete(client);
        task.priority = task.clients.size ? Math.max(...[...task.clients].map(other => other.priority || 0)) : 0;
        reject(signal?.reason || abort());
        if (!task.clients.size && pending.get(task.key) === task) pending.delete(task.key);
      };
      client.cancel = cancel;
      task.clients.add(client);
      signal?.addEventListener("abort", client.cancel, { once: true });
      if (signal?.aborted) client.cancel();
    });
  }
  /** @param {number} page */
  function validPage(page) { return Number.isSafeInteger(page) && page >= 1; }
  /** @param {number | string} key @returns {DjvuPage | null} */
  function cachedPage(key) {
    const hit = touch(/** @type {number} */ (key));
    if (hit) return hit;
    return ephemeral?.page === key ? ephemeral.value : null;
  }
  /** @param {{width: number, height: number} | undefined} geometry
   * @returns {{bytes: number | undefined, geometryKey: string | undefined}} */
  function estimateGeometry(geometry) {
    const {width, height} = geometry || {};
    if (typeof width !== 'number' || typeof height !== 'number' ||
        !Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0)
      return {bytes: undefined, geometryKey: undefined};
    const bytes = width * height * 4;
    return Number.isSafeInteger(bytes) ? {bytes, geometryKey: `${width}x${height}`} :
      {bytes: undefined, geometryKey: undefined};
  }
  /** @param {number} page @param {number} [priority] @param {{signal?: AbortSignal | undefined, geometry?: {width: number, height: number} | undefined, cacheKey?: string | undefined, targetDpi?: number | undefined}} [options]
   * @returns {Promise<DjvuPage>} */
  function request(page, priority = 0, options = {}) {
    const signal = options.signal;
    if (closedOrAborted(signal)) return Promise.reject(signal?.reason || abort());
    if (!validPage(page)) return Promise.reject(new Error("DJVU_PAGE_INVALID"));
    const key = options.cacheKey ?? page;
    const hit = cachedPage(key);
    if (hit) return Promise.resolve(hit);
    const task = pageTask(page,priority,key,options.targetDpi);
    const {bytes, geometryKey} = estimateGeometry(options.geometry);
    const promise = priorityClient(task,signal,Number(priority),bytes,geometryKey);
    next(); return promise;
  }
  /** @template T @param {Set<DjvuClient<T>>} clients @returns {Promise<T>} */
  function passiveClient(clients) {
    return new Promise((resolve, reject) => clients.add({resolve,reject}));
  }
  /** @returns {Promise<DjvuOutline>} */
  function requestOutline() {
    if (closed) return Promise.reject(abort());
    const key = 'outline';
    let task = active?.kind === 'outline' && !active.settled ? active : pending.get(key);
    if (!task) {
      task = { kind:'outline', page:key, key, priority:-1, seq:sequence++, clients:new Set() };
      pending.set(key,task);
    }
    if (task.kind !== 'outline') throw new Error('DJVU_SCHEDULER_PROTOCOL');
    const promise = passiveClient(task.clients);
    next(); return promise;
  }
  /** @param {number} number @param {number} priority @param {AbortSignal | undefined} signal @returns {Promise<DjvuGeometry>} */
  function requestGeometry(number, priority, signal) {
    const key = `geometry:${number}`;
    let task = active?.page === key && !active.settled ? active : pending.get(key);
    if (!task) {
      task = {kind:'geometry', page:key, key, number, priority:Number(priority) || 0, seq:sequence++, clients:new Set()};
      pending.set(key,task);
    } else task.priority = Math.max(task.priority, Number(priority) || 0);
    if (task.kind !== 'geometry') throw new Error('DJVU_SCHEDULER_PROTOCOL');
    const promise = priorityClient(task,signal,Number(priority));
    next(); return promise;
  }
  /** @param {number} number @param {number} priority @param {AbortSignal | undefined} signal @returns {Promise<DjvuText>} */
  function requestText(number, priority, signal) {
    const key = `text:${number}`;
    let task = active?.page === key && !active.settled ? active : pending.get(key);
    if (!task) {
      task = {kind:'text', page:key, key, number, priority:Number(priority) || 0, seq:sequence++, clients:new Set()};
      pending.set(key,task);
    } else task.priority = Math.max(task.priority, Number(priority) || 0);
    if (task.kind !== 'text') throw new Error('DJVU_SCHEDULER_PROTOCOL');
    const promise = priorityClient(task,signal,Number(priority));
    next(); return promise;
  }
  /** @typedef {{signal?: AbortSignal | undefined}} GeometryRequestOptions */
  /** @overload @param {'geometry'} operation @param {number} number @param {number} [priority]
   * @param {GeometryRequestOptions} [options] @returns {Promise<DjvuGeometry>} */
  /** @overload @param {'text'} operation @param {number} number @param {number} [priority] @param {GeometryRequestOptions} [options] @returns {Promise<DjvuText>} */
  /** @param {'geometry' | 'text'} operation @param {number} number @param {number} [priority]
   * @param {GeometryRequestOptions} [options] */
  function requestMetadata(operation, number, priority = 0, options = {}) {
    const signal = options.signal;
    if (closedOrAborted(signal)) return Promise.reject(signal?.reason || abort());
    if (!validMetadataRequest(operation, number)) return Promise.reject(new Error('DJVU_PAGE_INVALID'));
    return operation === 'geometry' ? requestGeometry(number,priority,signal) : requestText(number,priority,signal);
  }
  /** @param {string} operation @param {number} number */
  function validMetadataRequest(operation, number) {
    return ['geometry','text'].includes(operation) && Number.isSafeInteger(number) && number >= 1;
  }
  function close() {
    if (closed) return;
    closed = true;
    for (const task of pending.values()) rejectClients(task, abort());
    pending.clear();
    if (active) rejectClients(active, abort());
    cache.clear(); retained = 0; ephemeral = null; decoder.close();
  }
  return { request, requestOutline, requestMetadata, close,
    stats: () => ({ retainedBytes: retained, pages: [...cache.keys()], queued: pending.size, active: active?.page || null }) };
}
