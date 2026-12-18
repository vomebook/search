// Isolated decoder worker: the main thread transfers a complete, checked source
// and receives only strictly decoded, complete native pages.
/** @typedef {typeof import('../../vendor/djvu-rs-reader/release-06c82c74447d-03087b1edf0c/simd128/djvu_rs.js')} DjvuEngine */
/** @typedef {import('../../vendor/djvu-rs-reader/release-06c82c74447d-03087b1edf0c/simd128/djvu_rs.js').WasmDocument} DjvuDocument */
/** @typedef {import('../../vendor/djvu-rs-reader/release-06c82c74447d-03087b1edf0c/simd128/djvu_rs.js').WasmLazyDocument} DjvuLazyDocument */
/** @typedef {import('../../vendor/djvu-rs-reader/release-06c82c74447d-03087b1edf0c/simd128/djvu_rs.js').WasmPixmap} DjvuPixmap */
/** @typedef {'page' | 'geometry' | 'text'} PageOperation */
/** @typedef {{width: number, height: number, dpi: number, rotation: number}} Geometry */
/** @typedef {{bytes: ArrayBuffer, total: number, cacheBytes: number, page?: number, targetDpi?: number, simd?: unknown}} WorkerData */
/** @typedef {'prepare' | 'open' | 'open-range' | 'geometry' | 'text' | 'page' | 'outline' | 'stats'} WorkerOperation */
/** @type {DjvuEngine | undefined} */
let engine;
/** @type {DjvuDocument | DjvuLazyDocument | undefined} */
let document;
let pageCount = 0, cacheBudget = 0, lazy = false, activeId = 0, rangeSequence = 0;
const ranges = new Map();
const MAX_PIXELS = 50_000_000;
const METADATA_DPI = /** @type {const} */ ([25, 6000]);
// The historical eager raster reply only requires positive, safe integer DPI.
const EAGER_RASTER_DPI = /** @type {const} */ ([1, Number.MAX_SAFE_INTEGER]);
/** @param {unknown} id @param {string} code */
const fail = (id, code) => self.postMessage({ id, ok: false, error: code });

/** @param {Response} response @returns {Promise<WebAssembly.Module | Response>} */
async function compileWasmResponse(response) {
  if (typeof WebAssembly.compile !== 'function' || typeof response.arrayBuffer !== 'function' ||
      typeof response.headers?.get !== 'function') return response;
  const header = response.headers.get('Content-Type') || '';
  const separator = header.indexOf(';');
  const type = (separator < 0 ? header : header.slice(0, separator)).trim().toLowerCase();
  if (typeof WebAssembly.compileStreaming === 'function' && type === 'application/wasm' &&
      ['basic', 'cors', 'default'].includes(response.type))
    return WebAssembly.compileStreaming(Promise.resolve(response));
  return WebAssembly.compile(await response.arrayBuffer());
}

async function loadEngineSimd() {
  await import('../../reader-resources.js');
  return VoiceOfMLReaderResources.djvuSupportsSIMD();
}

/** @param {unknown} [requestedSimd] */
async function prepareEngine(requestedSimd) {
  if (engine) return;
  const readSimd = /** @type {() => boolean | Promise<boolean>} */ (
    /** @type {(() => boolean | Promise<boolean>)[]} */ ([
      () => /** @type {boolean} */ (requestedSimd),
      loadEngineSimd
    ])[Number(typeof requestedSimd !== "boolean")]);
  const simd = await readSimd();
  // Both URLs are pinned components of the selected decoder, not book bytes.
  // Start compiling the Wasm as soon as its response arrives so compilation
  // overlaps the glue import instead of waiting for both to finish.
  const controller = new AbortController();
  const wasmUrl = simd
    ? new URL('../../vendor/djvu-rs-reader/release-06c82c74447d-03087b1edf0c/simd128/djvu_rs_bg.wasm', import.meta.url)
    : new URL('../../vendor/djvu-rs-reader/release-06c82c74447d-03087b1edf0c/scalar/djvu_rs_bg.wasm', import.meta.url);
  /** @type {DjvuEngine | undefined} */
  let candidate;
  /** @type {Response | undefined} */
  let response;
  try {
    const [module,compiled] = await Promise.all([
      simd ? import('../../vendor/djvu-rs-reader/release-06c82c74447d-03087b1edf0c/simd128/djvu_rs.js')
           : import('../../vendor/djvu-rs-reader/release-06c82c74447d-03087b1edf0c/scalar/djvu_rs.js'),
      fetch(wasmUrl, {signal:controller.signal}).then(value => {
        if (controller.signal.aborted) { value.body?.cancel().catch(() => {}); throw controller.signal.reason; }
        response = value;
        if (!value.ok) {
          value.body?.cancel().catch(() => {});
          throw new Error(`failed to fetch Wasm: ${value.status} ${value.statusText} fetching '${wasmUrl}'`);
        }
        return compileWasmResponse(value);
      })
    ]);
    candidate = module;
    await candidate.default({module_or_path:compiled});
  } catch (error) {
    controller.abort(error);
    await response?.body?.cancel().catch(() => {});
    throw error;
  }
  engine = candidate;
}

/** @param {number | undefined} width @param {number | undefined} height
 * @param {number | undefined} dpi @param {number | undefined} rotation
 * @param {readonly [number, number]} dpiBounds */
function checkedGeometry(width, height, dpi, rotation, [minDpi, maxDpi]) {
  const w = /** @type {number} */ (width), h = /** @type {number} */ (height),
    d = /** @type {number} */ (dpi), r = /** @type {number} */ (rotation);
  if (![w, h, d].every(Number.isSafeInteger) || w < 1 || h < 1 ||
      d < minDpi || d > maxDpi || w * h > MAX_PIXELS || ![0, 90, 180, 270].includes(r))
    throw new Error('DJVU_PAGE_GEOMETRY_INVALID');
  return {width: w, height: h, dpi: d, rotation: r};
}

/** @param {{title: string, url: string, depth: number}} item */
function validateOutlineEntry(item) {
  if (typeof item.title !== 'string' || item.title.length > 1000) throw new Error('DJVU_OUTLINE_INVALID');
  if (typeof item.url !== 'string' || item.url.length > 1024) throw new Error('DJVU_OUTLINE_INVALID');
  if (!Number.isSafeInteger(item.depth) || item.depth < 0 || item.depth > 32) throw new Error('DJVU_OUTLINE_INVALID');
}

/** @param {string} ref @param {Map<string, number>} pages */
function outlinePage(ref, pages) {
  const numeric = /^\d+$/.test(ref) ? Number(ref) : 0;
  return pages.get(ref) || (numeric >= 1 && numeric <= pageCount ? numeric : 0);
}

/** @param {{title: string, url: string, depth: number}} item @param {Map<string, number>} pages */
function outlineEntry(item, pages) {
  validateOutlineEntry(item);
  const ref = item.url.startsWith('#') ? item.url.slice(1) : '';
  return { title: item.title, depth: item.depth, page: outlinePage(ref, pages) };
}

/** @param {string} text */
function checkTextSize(text) {
  if (text.length > 2_000_000) throw new Error('DJVU_TEXT_SIZE_LIMIT');
}

/** @param {number} id @param {string} text @param {string | undefined} packed */
function postText(id, text, packed) {
  if (packed && packed.length > 4_000_000) throw new Error('DJVU_TEXT_SIZE_LIMIT');
  const zones = packed ? JSON.parse(packed) : [];
  if (!Array.isArray(zones) || zones.length > 20_000) throw new Error('DJVU_TEXT_SIZE_LIMIT');
  self.postMessage({id, ok:true, text, zones});
}

/** @param {unknown} pixels @param {Geometry} geometry */
function checkedPixelBuffer(pixels, {width, height}) {
  if (!(pixels instanceof Uint8ClampedArray) || pixels.byteLength !== width * height * 4)
    throw new Error('DJVU_PAGE_DECODE_INVALID');
  return pixels.buffer;
}

/** @param {number} id @param {Geometry & {pixels: ArrayBufferLike}} result */
function postPage(id, result) {
  /** @type {{postMessage(message: unknown, transfer: Transferable[]): void}} */ (/** @type {unknown} */ (self))
    .postMessage({id, ok:true, ...result}, [/** @type {ArrayBuffer} */ (result.pixels)]);
}

/** @param {number} id @param {PageOperation} operation @param {DjvuDocument} source @param {number} index @param {number | undefined} targetDpi */
function readEagerPage(id, operation, source, index, targetDpi) {
  const page = source.page(index);
  const render = operation === 'page';
  let result;
  try {
    const dpi = page.dpi(), rotation = page.reader_rotation();
    const geometry = checkedGeometry(page.width_at(dpi), page.height_at(dpi), dpi, rotation,
      render ? EAGER_RASTER_DPI : METADATA_DPI);
    if (operation === 'geometry') {
      self.postMessage({id, ok:true, ...geometry});
      return;
    }
    if (operation === 'text') {
      const text = page.text() || '';
      checkTextSize(text);
      postText(id, text, page.text_zones_json(dpi));
      return;
    }
    if (targetDpi !== undefined) {
      const scaled = checkedGeometry(page.width_at(targetDpi), page.height_at(targetDpi), targetDpi, rotation,
        /** @type {const} */ ([1, 6000]));
      result = {...scaled, pixels:checkedPixelBuffer(page.render(targetDpi), scaled)};
    } else {
      // Strict rendering rejects corrupt layers rather than publishing a partial page.
      result = {...geometry, pixels:checkedPixelBuffer(page.reader_render_strict(), geometry)};
    }
  } finally {
    page.free();
    if (render) source.reader_trim_cache(cacheBudget);
  }
  // Never publish a raster before cache cleanup has succeeded.
  postPage(id, result);
}

/** @param {number} id @param {PageOperation} operation @param {DjvuLazyDocument} source @param {number} index @param {number | undefined} targetDpi */
async function readRangePage(id, operation, source, index, targetDpi) {
  const [width, height, dpi, rotation] = await source.reader_geometry(index);
  const geometry = checkedGeometry(width, height, dpi, rotation, METADATA_DPI);
  if (operation === 'geometry') {
    self.postMessage({id, ok:true, ...geometry});
    return;
  }
  if (operation === 'text') {
    const text = (await source.reader_text(index)) || '';
    const packed = await source.reader_text_zones_json(index);
    checkTextSize(text);
    postText(id, text, packed);
    return;
  }
  /** @type {DjvuPixmap | null | undefined} */
  let pixmap;
  try {
    if (targetDpi !== undefined) {
      pixmap = await source.render_page(index, targetDpi);
      const width = pixmap.width(), height = pixmap.height();
      const scaled = checkedGeometry(width, height, targetDpi, rotation, /** @type {const} */ ([1, 6000]));
      const pixels = pixmap.to_bytes();
      const buffer = checkedPixelBuffer(pixels, scaled);
      pixmap.free(); pixmap = null;
      postPage(id, {...scaled, pixels:buffer});
    } else {
      pixmap = await source.reader_render_strict(index);
      const pixels = pixmap.to_bytes();
      if (pixmap.width() !== geometry.width || pixmap.height() !== geometry.height)
        throw new Error('DJVU_PAGE_DECODE_INVALID');
      const buffer = checkedPixelBuffer(pixels, geometry);
      pixmap.free(); pixmap = null;
      postPage(id, {...geometry, pixels:buffer});
    }
  } finally { pixmap?.free(); }
}

/** @param {number} offset @param {number} length */
function requestRange(offset, length) {
  return new Promise((resolve, reject) => {
    const rangeId = ++rangeSequence;
    ranges.set(rangeId, {id:activeId, length, resolve, reject});
    self.postMessage({id:activeId, operation:'range', rangeId, offset, length});
  });
}

/** @param {WorkerData} data @param {boolean} openRange */
function validateDocumentInput(data, openRange) {
  if (document) throw new Error('DJVU_DOCUMENT_INVALID');
  const {bytes, total, cacheBytes} = data;
  const invalidSource = openRange ? !Number.isSafeInteger(total) || total < 16 || total > 512 * 1024 * 1024
                                  : !(bytes instanceof ArrayBuffer) || !bytes.byteLength;
  if (invalidSource || !Number.isSafeInteger(cacheBytes) || cacheBytes < 1 || cacheBytes > 64 * 1024 * 1024)
    throw new Error('DJVU_DOCUMENT_INVALID');
}

/** @param {WorkerData} data @param {number} id @param {boolean} openRange */
async function initializeDocument(data, id, openRange) {
  const {bytes, total, cacheBytes} = data;
  const ready = /** @type {DjvuEngine} */ (engine);
  // A rejected second open must not change the existing document's mode.
  document = openRange ? await ready.WasmLazyDocument.open(total, requestRange, cacheBytes)
                       : ready.WasmDocument.reader_open(new Uint8Array(bytes), cacheBytes);
  lazy = openRange;
  cacheBudget = cacheBytes;
  pageCount = document.page_count();
  if (!Number.isSafeInteger(pageCount) || pageCount < 1 || pageCount > 10000)
    throw new Error('DJVU_PAGE_COUNT_INVALID');
  self.postMessage({id, ok:true, count:pageCount,
    outlineNeedsFullSource:lazy && /** @type {DjvuLazyDocument} */ (document).reader_outline_needs_full_source()});
}

/** @param {{bytes: ArrayBuffer, total: number, cacheBytes: number}} data
 * @param {number} id @param {boolean} openRange */
async function openDocument(data, id, openRange) {
  validateDocumentInput(data, openRange);
  await prepareEngine();
  // prepareEngine either assigns the engine or throws.
  return initializeDocument(data, id, openRange);
}

/** @param {DjvuDocument | DjvuLazyDocument} source */
async function readOutline(source) {
  const entries = await source.reader_outline(), ids = source.reader_page_ids();
  if (!Array.isArray(entries) || !Array.isArray(ids) || entries.length > 2000 || ids.length > pageCount)
    throw new Error('DJVU_OUTLINE_INVALID');
  const pages = new Map(ids.map((name, index) => [name, index + 1]));
  return entries.map(item => outlineEntry(item, pages));
}

/** @param {{id: number, rangeId: number, ok: boolean, bytes?: ArrayBuffer, error?: string}} data */
function settleRange(data) {
  const pending = ranges.get(data.rangeId);
  if (!pending || data.id !== activeId || pending.id !== data.id) return;
  ranges.delete(data.rangeId);
  if (data.ok === true && data.bytes instanceof ArrayBuffer && data.bytes.byteLength === pending.length)
    pending.resolve(new Uint8Array(data.bytes));
  else pending.reject(new Error(/^DJVU_[A-Z_]+$/.test(data.error || '') ? data.error : 'DJVU_RANGE_INVALID'));
}

/** @type {readonly PageOperation[]} */
const PAGE_OPERATIONS = ['geometry', 'text', 'page'];
/** @param {string} operation @returns {operation is PageOperation} */
function pageOperation(operation) {
  return PAGE_OPERATIONS.includes(/** @type {PageOperation} */ (operation));
}

/** @param {WorkerData} data @param {number} id @param {PageOperation} operation */
function readRequestedPage(data, id, operation) {
  const number = /** @type {number} */ (data.page);
  if (!Number.isSafeInteger(number) || number < 1 || number > pageCount)
    throw new Error('DJVU_PAGE_INVALID');
  const index = number - 1;
  const targetDpi = data.targetDpi;
  if (targetDpi !== undefined && !(Number.isSafeInteger(targetDpi) && targetDpi >= 1 && targetDpi <= 6000))
    throw new Error('DJVU_PAGE_GEOMETRY_INVALID');
  if (lazy) return readRangePage(id, operation, /** @type {DjvuLazyDocument} */ (document), index, targetDpi);
  readEagerPage(id, operation, /** @type {DjvuDocument} */ (document), index, targetDpi);
  return undefined;
}

/** @template T @param {number} id @param {string} operation @param {boolean} opening
 * @param {Promise<T>} pending @param {(value: T) => void} [publish] */
function watchWorkerOperation(id, operation, opening, pending, publish = () => {}) {
  return pending.then(value => publish(value), error => reportWorkerFailure(id, operation, opening, error))
    .catch(error => reportWorkerFailure(id, operation, opening, error));
}

/** @param {WorkerData} data @param {number} id @param {WorkerOperation} operation @param {boolean} opening
 * @returns {Promise<void> | undefined} */
function dispatchWorkerOperation(data, id, operation, opening) {
  if (operation === 'prepare') {
    return watchWorkerOperation(id, operation, opening, prepareEngine(data.simd), () => self.postMessage({id,ok:true}));
  }
  if (opening) {
    return watchWorkerOperation(id, operation, opening, openDocument(data, id, operation === 'open-range'));
  }
  if (!document) throw new Error('DJVU_DOCUMENT_INVALID');
  if (pageOperation(operation)) {
    const pending = readRequestedPage(data, id, operation);
    return pending ? watchWorkerOperation(id, operation, opening, pending) : undefined;
  }
  if (operation === 'outline') {
    return watchWorkerOperation(id, operation, opening, readOutline(document), entries => self.postMessage({id, ok:true, entries}));
  }
  if (operation === 'stats') {
    if (!lazy) {
      self.postMessage({id,ok:true, cacheBytes:/** @type {DjvuDocument} */ (document).reader_cache_bytes()});
      return undefined;
    }
    return watchWorkerOperation(id, operation, opening, /** @type {DjvuLazyDocument} */ (document).reader_cache_stats(),
      stats => self.postMessage({id,ok:true, cacheBytes:stats[2]}));
  }
  throw new Error('DJVU_WORKER_PROTOCOL');
}

/** @param {unknown} error @param {string} operation @param {boolean} opening */
function requestErrorCode(error, operation, opening) {
  const message = String(/** @type {{message?: unknown} | null | undefined} */ (error)?.message || error || '');
  const known = message.match(/\bDJVU_[A-Z_]+\b/)?.[0];
  if (known) return known;
  if (opening) return 'DJVU_OPEN_FAILED';
  if (operation === 'page') return 'DJVU_PAGE_DECODE_FAILED';
  if (operation === 'text') return 'DJVU_TEXT_DECODE_FAILED';
  return 'DJVU_WORKER_FAILED';
}

/** @param {number} id */
function rejectPendingRanges(id) {
  for (const [key,pending] of ranges) {
    if (pending.id !== id) continue;
    ranges.delete(key);
    pending.reject(new Error('DJVU_WORKER_PROTOCOL'));
  }
}

/** @param {number} id */
function finishWorkerRequest(id) {
  if (activeId !== id) return;
  rejectPendingRanges(id);
  activeId=0;
}

/** @param {number} id @param {string} operation @param {boolean} opening @param {unknown} error */
function reportWorkerFailure(id, operation, opening, error) {
  fail(id, requestErrorCode(error, operation, opening));
}

/** @param {WorkerData} data @param {number} id @param {WorkerOperation} operation @param {boolean} opening */
async function dispatchWorkerRequest(data, id, operation, opening) {
  if (activeId) { fail(id,'DJVU_WORKER_PROTOCOL');return; }
  try {
    if (!Number.isSafeInteger(id) || id < 1) throw new Error('DJVU_WORKER_PROTOCOL');
    activeId=id;
    const pending = dispatchWorkerOperation(data, id, operation, opening);
    if (pending) await pending;
    finishWorkerRequest(id);
  } catch (error) {
    reportWorkerFailure(id, operation, opening, error);
    finishWorkerRequest(id);
  }
}

self.onmessage = async ({ data }) => {
  const { id, operation } = data || {};
  const opening = operation === 'open' || operation === 'open-range';
  if (operation === 'range-result') { settleRange(data); return; }
  return dispatchWorkerRequest(data, id, operation, opening);
};
