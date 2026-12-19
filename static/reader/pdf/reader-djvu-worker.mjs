// Serialize requests to one decoder worker. A fatal error, timeout or opening
// abort always terminates the worker and settles the outstanding operation.
// An owned read gives the worker exclusive ownership of the returned bytes.
/** @typedef {{total: number, read(offset: number, length: number): Promise<Uint8Array<ArrayBuffer>>,
 * close(): void, readonly failure?: unknown, readonly ownedReads?: boolean}} DjvuRangeReader */
/** @typedef {{id: number, resolve(value: Record<string, unknown>): void, reject(reason?: unknown): void}} DjvuTask */
/** @typedef {{t: string, x: number, y: number, w: number, h: number}} DjvuTextZone */
/** @typedef {{title: string, depth: number, page: number}} DjvuOutlineEntry */
/** @typedef {{width: number, height: number, dpi: number, rotation: number}} DjvuGeometry */
/** @typedef {{rangeId: number, offset: number, length: number}} DjvuRangeRequest */

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) { return [value !== null, [typeof value === 'object', typeof value === 'function'].some(Boolean)].every(Boolean); }

/** @param {unknown} value @returns {value is number} */
function isNonNegativeFinite(value) { return [typeof value === 'number', Number.isFinite(value), /** @type {number} */ (value) >= 0].every(Boolean); }

/** @param {unknown} value @param {number} min @param {number} max @returns {value is number} */
function isIntegerInRange(value, min, max) {
  const candidate = /** @type {number} */ (value);
  return [typeof value === 'number', Number.isSafeInteger(value), candidate >= min, candidate <= max].every(Boolean);
}

/** @param {Record<string, unknown>} value @param {number} minDpi @param {number} maxDpi @param {number} maxPixels
 * @returns {value is Record<string, unknown> & DjvuGeometry} */
function isGeometry(value, minDpi, maxDpi, maxPixels) {
  const {width, height, dpi, rotation} = value;
  return [isIntegerInRange(width, 1, Number.MAX_SAFE_INTEGER), isIntegerInRange(height, 1, Number.MAX_SAFE_INTEGER),
    isIntegerInRange(dpi, minDpi, maxDpi), typeof rotation === 'number', [0,90,180,270].includes(
      /** @type {number} */ (rotation)), !(/** @type {number} */ (width) * /** @type {number} */ (height) > maxPixels)].every(Boolean);
}

/** @param {unknown} offset @param {unknown} length @param {number} total */
function isRangeWindow(offset, length, total) {
  return [isIntegerInRange(offset, 0, Number.MAX_SAFE_INTEGER), isIntegerInRange(length, 1, 65536),
    !(/** @type {number} */ (offset) + /** @type {number} */ (length) > total)].every(Boolean);
}

/** @param {Record<string, unknown>} data @param {number} total
 * @returns {data is Record<string, unknown> & DjvuRangeRequest} */
function isRangeRequest(data, total) {
  return [isIntegerInRange(data.rangeId, 1, Number.MAX_SAFE_INTEGER), isRangeWindow(data.offset, data.length, total)].every(Boolean);
}

/** @param {unknown} error */
function rangeErrorCode(error) {
  if (!isRecord(error)) return 'DJVU_RANGE_FAILED';
  for (const value of [error.code, error.message]) {
    if ([typeof value === 'string', /^DJVU_[A-Z_]+$/.test(String(value))].every(Boolean)) return value;
  }
  return 'DJVU_RANGE_FAILED';
}

/** @param {unknown} value @returns {value is DjvuTextZone} */
function isTextZone(value) {
  if (!isRecord(value)) return false;
  return [typeof value.t === 'string', String(value.t).length <= 4000,
    isNonNegativeFinite(value.x), isNonNegativeFinite(value.y),
    isNonNegativeFinite(value.w), isNonNegativeFinite(value.h)].every(Boolean);
}

/** @param {unknown} value @returns {value is DjvuOutlineEntry} */
function isOutlineEntry(value) {
  if (!isRecord(value)) return false;
  return [typeof value.title === 'string', String(value.title).length <= 1000,
    isIntegerInRange(value.depth, 0, 32), typeof value.page === 'number', Number.isSafeInteger(value.page)].every(Boolean);
}

/** @param {string | URL} workerUrl
 * @param {{maxPixels?: number, timeoutMs?: number, cacheBytes?: number | undefined,
 * rangeReader?: DjvuRangeReader | null | undefined, onRangeFailure?: (error: unknown) => void,
 * createWorker?: ((url: string | URL) => Worker) | undefined}} [options] */
const DJVU_WORKER_DEFAULTS = { maxPixels: 50_000_000, timeoutMs: 60000, cacheBytes: 32 * 1024 * 1024 };

/** @param {string | URL} url */
function defaultCreateWorker(url) { return new Worker(url, { type: 'module' }); }

/** @param {string | URL} workerUrl
 * @param {{maxPixels?: number, timeoutMs?: number, cacheBytes?: number | undefined,
 * rangeReader?: DjvuRangeReader | null | undefined, onRangeFailure?: (error: unknown) => void,
 * createWorker?: ((url: string | URL) => Worker) | undefined}} [options] */
export function createDjvuWorkerAdapter(workerUrl, { onRangeFailure, ...values } = {}) {
  const settings = {...DJVU_WORKER_DEFAULTS};
  const overrides = /** @type {Partial<Record<keyof typeof DJVU_WORKER_DEFAULTS, number | undefined>>} */ (values);
  for (const key of /** @type {(keyof typeof DJVU_WORKER_DEFAULTS)[]} */ (Object.keys(settings))) {
    const value = overrides[key];
    if (value !== undefined) settings[key] = value;
  }
  const { maxPixels, timeoutMs, cacheBytes } = settings;
  const rangeReader = /** @type {DjvuRangeReader | null} */ ([null, values.rangeReader][Number(values.rangeReader !== undefined)]);
  const createWorker = /** @type {(url: string | URL) => Worker} */ (
    [defaultCreateWorker, values.createWorker][Number(values.createWorker !== undefined)]);
  const worker = createWorker(workerUrl);
  // The main thread already knows which decoder variant the engine preload
  // warmed. Send it with prepare so the worker need not load the inventory.
  const resources = /** @type {{VoiceOfMLReaderResources?: {djvuSupportsSIMD(): boolean}}} */ (/** @type {unknown} */ (globalThis)).VoiceOfMLReaderResources;
  const readSimd = /** @type {() => boolean | undefined} */ (
    /** @type {(() => boolean | undefined)[]} */ ([
      () => undefined,
      () => /** @type {{djvuSupportsSIMD(): boolean}} */ (resources).djvuSupportsSIMD()
    ])[Number(resources !== undefined)]);
  const simd = readSimd();
  let closed = false, sequence = 0, pageCount = 0, outlineNeedsFullSource = false, outstandingRange = 0;
  /** @type {unknown} */
  let fatal = null;
  /** @type {DjvuTask | null} */
  let active = null;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let lifetimeTimer;
  function armTimer() { clearTimeout(timer); timer = setTimeout(() => close(new Error('DJVU_WORKER_TIMEOUT')), timeoutMs); }
  const abort = () => new DOMException('DjVu task cancelled', 'AbortError');
  /** @param {unknown} [reason] */
  function close(reason) {
    reason = [abort(), reason][Number(reason !== undefined)];
    if (closed) return;
    closed = true; fatal = reason;
    clearTimeout(timer); clearTimeout(lifetimeTimer);
    worker.terminate();rangeReader?.close();
    active?.reject(reason);
    active = null;
  }
  worker.onerror = event => close(Object.assign(new Error('DJVU_WORKER_FAILED'), { cause: event.message }));
  worker.onmessageerror = () => close(new Error('DJVU_WORKER_MESSAGE_FAILED'));
  /** @param {Record<string, unknown>} data */
  function handleRange(data) {
    const reader = rangeReader;
    if (!reader || !active || [data.id !== active.id, !!outstandingRange,
        !isRangeRequest(data, reader.total)].some(Boolean)) {
      close(new Error('DJVU_WORKER_PROTOCOL'));return;
    }
    const {id, rangeId, offset, length} = /** @type {DjvuRangeRequest & {id: number}} */ (data);
    outstandingRange=rangeId;
    // The range reader owns its bounded per-attempt deadlines and retries.
    clearTimeout(timer);
    timer = setTimeout(() => close(new Error('DJVU_WORKER_TIMEOUT')), Math.max(timeoutMs, 5 * 60_000));
    Promise.resolve().then(()=>reader.read(offset,length)).then(bytes=>{
      if (closed || active?.id !== id) return;
      const buffer=[reader.ownedReads === true, bytes.byteOffset === 0, bytes.byteLength === bytes.buffer.byteLength].every(Boolean)
        ? bytes.buffer : bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.byteLength);
      outstandingRange=0;
      armTimer();
      worker.postMessage({id,operation:'range-result',rangeId,ok:true,bytes:buffer},[buffer]);
    }).catch(error=>{
      if (closed || active?.id !== id) return;
      const failure=reader.failure;
      if (failure) {
        // The pinned handle is dead. Never let the decoder reinterpret a
        // terminal transport/identity error or continue with cached bytes.
        close(failure);
        onRangeFailure?.(failure);
        return;
      }
      const code=rangeErrorCode(error);
      outstandingRange=0;
      armTimer();
      worker.postMessage({id,operation:'range-result',rangeId,ok:false,error:code});
    });
  }
  worker.onmessage = event => {
    /** @type {unknown} */
    const data = event.data;
    if (!isRecord(data)) { close(new Error('DJVU_WORKER_PROTOCOL')); return; }
    if (data.operation === 'range') { handleRange(data); return; }
    if (!active || data.id !== active.id) { close(new Error('DJVU_WORKER_PROTOCOL')); return; }
    const task = active;
    active = null;
    const okTrue = data.ok === true;
    const okError = [data.ok === false, typeof data.error === 'string',
      /^DJVU_[A-Z_]+$/.test(String(data.error))].every(Boolean);
    if (okTrue) task.resolve(data);
    else if (okError) task.reject(new Error(/** @type {string} */ (data.error)));
    else { active = task; close(new Error('DJVU_WORKER_PROTOCOL')); }
  };
  /** @param {number} id */
  function clearTask(id) { if (active?.id === id) active = null; }
  /** @param {AbortSignal} [signal] */
  function checkAvailable(signal) {
    if (closed) throw [abort(), fatal][Number(!!fatal)];
    if (signal?.aborted) { const reason = [abort(), signal.reason][Number(!!signal.reason)]; close(reason); throw reason; }
    if (active) throw new Error('DJVU_ADAPTER_CONCURRENT_TASK');
  }
  /** @param {string} operation @param {Record<string, unknown>} data
   * @param {{signal?: AbortSignal | undefined, transfer?: Transferable[]}} options */
  async function request(operation, data, options) {
    const signal = options.signal, rawTransfer = options.transfer;
    const transfer = /** @type {Transferable[]} */ ([ [], rawTransfer][Number(rawTransfer !== undefined)]);
    checkAvailable(signal);
    const id = ++sequence;
    /** @type {(() => void) | undefined} */
    let onAbort;
    try {
      return await new Promise((resolve, reject) => {
        active = { id, resolve, reject };
        armTimer();
        lifetimeTimer = setTimeout(() => close(new Error('DJVU_WORKER_TIMEOUT')), Math.max(timeoutMs, 30 * 60_000));
        onAbort = () => close(signal?.reason || abort());
        signal?.addEventListener('abort', onAbort, { once: true });
        if (signal?.aborted) { onAbort(); return; }
        try { worker.postMessage({ id, operation, ...data }, transfer); }
        catch (error) { close(Object.assign(new Error('DJVU_WORKER_FAILED'), { cause: error })); }
      });
    } finally {
      clearTimeout(timer); clearTimeout(lifetimeTimer); if (onAbort) signal?.removeEventListener('abort', onAbort);
      clearTask(id);
    }
  }
  /** @param {ArrayBuffer | undefined} bytes @param {AbortSignal} [signal] */
  async function open(bytes, signal) {
    if (!(bytes instanceof ArrayBuffer)) throw new Error('DJVU_DOCUMENT_INVALID');
    if ([!bytes.byteLength, bytes.byteLength > 512 * 1024 * 1024].some(Boolean)) throw new Error('DJVU_DOCUMENT_INVALID');
    try {
      const value = await request('open', { bytes, cacheBytes }, { signal, transfer: [bytes] });
      const count = /** @type {number} */ (value.count);
      if ([typeof value.count !== 'number', !Number.isSafeInteger(count), count < 1, count > 10000].some(Boolean))
        throw new Error('DJVU_PAGE_COUNT_INVALID');
      pageCount = value.count;
      return pageCount;
    } catch (error) { close(error); throw error; }
  }
  /** @param {AbortSignal} [signal] */
  async function prepare(signal) {
    try { await request('prepare', {simd}, {signal}); }
    catch (error) { close(error); throw error; }
  }
  /** @param {AbortSignal} [signal] */
  async function openRange(signal) {
    if (!rangeReader) throw new Error('DJVU_DOCUMENT_INVALID');
    const total = rangeReader.total;
    if ([!Number.isSafeInteger(total), total < 16, total > 512*1024*1024].some(Boolean))
      throw new Error('DJVU_DOCUMENT_INVALID');
    try {
      const value=await request('open-range',{total:rangeReader.total,cacheBytes},{signal});
      const count = /** @type {number} */ (value.count);
      if ([typeof value.count !== 'number', !Number.isSafeInteger(count), count < 1, count > 10000].some(Boolean))
        throw new Error('DJVU_PAGE_COUNT_INVALID');
      outlineNeedsFullSource=value.outlineNeedsFullSource===true;
      pageCount=count;return pageCount;
    } catch(error){close(error);throw error;}
  }
  /** @param {number} number @param {AbortSignal} [signal] @param {number} [targetDpi] */
  async function page(number, signal, targetDpi) {
    if (!isIntegerInRange(number, 1, pageCount)) throw new Error('DJVU_PAGE_INVALID');
    const value = await request('page', { page: number, targetDpi }, { signal });
    if ([!isGeometry(value, 1, Number.MAX_SAFE_INTEGER, maxPixels), !(value.pixels instanceof ArrayBuffer),
        /** @type {ArrayBuffer | undefined} */ (value.pixels)?.byteLength !== value.width * value.height * 4].some(Boolean))
      throw new Error('DJVU_PAGE_DECODE_INVALID');
    const {width, height, dpi, rotation, pixels} = value;
    return { image: new ImageData(new Uint8ClampedArray(pixels), width, height), width, height, dpi, rotation };
  }
  /** @param {number} number */
  async function geometry(number) {
    if (!isIntegerInRange(number, 1, pageCount)) throw new Error('DJVU_PAGE_INVALID');
    const value = await request('geometry', {page:number}, {});
    if (!isGeometry(value, 25, 6000, maxPixels)) throw new Error('DJVU_PAGE_GEOMETRY_INVALID');
    const {width,height,dpi,rotation} = value;
    return {width,height,dpi,rotation};
  }
  /** @param {number} number */
  async function text(number) {
    if (!isIntegerInRange(number, 1, pageCount)) throw new Error('DJVU_PAGE_INVALID');
    const {text, zones} = await request('text', {page:number}, {});
    const validZones = Array.isArray(zones) ? [zones.length <= 20_000, zones.every(isTextZone)].every(Boolean) : false;
    if ([typeof text !== 'string', String(text).length > 2_000_000, !validZones].some(Boolean)) throw new Error('DJVU_TEXT_INVALID');
    return {text,zones};
  }
  /** @param {AbortSignal} [signal] */
  async function outline(signal) {
    const { entries } = await request('outline', {}, { signal });
    if (!Array.isArray(entries)) throw new Error('DJVU_OUTLINE_INVALID');
    if ([entries.length > 2000, !entries.every(isOutlineEntry)].some(Boolean)) throw new Error('DJVU_OUTLINE_INVALID');
    if (entries.some((entry, index) => {
      const previous = entries[index - 1]?.depth ?? -2;
      return [[entry.depth > previous + 1, entry.depth !== 0][Number(index === 0)],
        entry.page < 0, entry.page > pageCount].some(Boolean);
    })) throw new Error('DJVU_OUTLINE_INVALID');
    return entries;
  }
  async function stats() {
    const value = await request('stats', {}, {});
    const cacheBytes = /** @type {number} */ (value.cacheBytes);
    if ([typeof value.cacheBytes !== 'number', !Number.isSafeInteger(cacheBytes), cacheBytes < 0].some(Boolean)) throw new Error('DJVU_WORKER_PROTOCOL');
    return { decodedCacheBytes: value.cacheBytes };
  }
  return { prepare, open, openRange, page, geometry, text, outline, stats, close,
    get outlineNeedsFullSource() {return outlineNeedsFullSource;}, get closed() { return closed; } };
}
