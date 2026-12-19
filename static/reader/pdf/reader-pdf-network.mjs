import { sharedPdfRangeCache } from "./reader-pdf-range-cache.mjs";
import { PDF_ADAPTIVE_CHUNK_BYTES, PDF_LARGE_FLAT_CHUNK_BYTES, PDF_DEFAULT_CHUNK_BYTES, firstPageSectionEnd,
  firstPageTailHintStart, firstImageSectionEnd, choosePdfRangeChunkSize, adjacentXrefChunkStart }
  from "./reader-pdf-range-hints.mjs";

export const PDF_METADATA_RANGE_CONCURRENCY = 24;
const PDF_WHOLE_BODY_TIMEOUT_MS = 120000;
const PDF_LARGE_FLAT_BATCH_DELAY_MS = 12;
const PDF_LARGE_FLAT_GAP_BUDGET = PDF_LARGE_FLAT_CHUNK_BYTES * 3;

/**
 * @template T
 * @param {PromiseLike<T>} promise
 * @param {AbortSignal} signal
 * @returns {Promise<T>}
 */
function abortable(promise, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, {once:true});
    if (signal.aborted) abort();
    Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

/**
 * @typedef {{url: string, rangeChunkSize: number}} RangeOptions
 * @typedef {{total: number, etag: string | null}} RangeVersion
 * @typedef {ReturnType<typeof import('./reader-pdf-range-cache.mjs').createPdfRangeCache>} RangeCache
 * @typedef {{signal: AbortSignal, readBytes: (response: Response, limit: number) => Promise<Uint8Array>, limit: number, rangeLimit?: number, rangeCache?: RangeCache | null, canPrefetchFirstPage?: () => boolean}} RangeHooks
 * @typedef {({bytes: Uint8Array} & ((RangeVersion & {complete?: boolean}) | {total?: never, etag?: never, complete: true}))} RangeResult
 * @typedef {{begin: number, end: number}} Bounds
 * @typedef {{begin?: number, end?: number}} OptionalBounds
 * @typedef {{bytes: Uint8Array}} BytesResult
 * @typedef {(begin: number, end: number) => Promise<BytesResult>} RangeRead
 * @typedef {RangeHooks & {canPrefetchFirstPage: () => boolean}} LookaheadHooks
 * @typedef {ReturnType<typeof preparePdfRangeHint>} RangeHint
 * @typedef {{begin: number, end: number, hint: RangeHint | null, demanded: boolean}} AdjacentTail
 * @typedef {{tail?: RangeHint | null, extendedTail?: RangeHint | null, xrefTail?: AdjacentTail | null, openingRanges?: RangeHint[], rangeChunkSize?: number, cancelInitial?: (reason?: unknown) => void}} InitialHints
 * @typedef {RangeResult & InitialHints} InitialRange
 * @typedef {import('../../../typings/reader-pdf-engine-strict').PdfDocument} PdfDocument
 * @typedef {{promise: Promise<PdfDocument>, destroy: () => Promise<void> | void}} PdfTask
 * @typedef {{abort: () => void, requestDataRange: (begin: number, end: number) => void, onDataRange: (begin: number, bytes: Uint8Array) => void}} PdfTransport
 * @typedef {{PDFDataRangeTransport?: unknown}} PdfEngine
 * @typedef {RangeHooks & {onError?: (error: unknown) => void, initial?: Promise<InitialRange | null> | null, canPrefetchOpening?: () => boolean, admitRange?: ((signal: AbortSignal) => Promise<(() => void) | null>) | null, boundedMetadata?: boolean, ratePriority?: ((begin: number, end: number) => void) | null}} TransportHooks
 * @typedef {Bounds & {resolve: (value: BytesResult) => void, reject: (reason?: unknown) => void}} DemandRow
 * @typedef {{at: number, attempt: number, range: number[] | null, headersMs: number, bodyMs: number, bytes: number, status?: number, serverTiming?: string, totalMs?: number, error?: string}} TimingRow
 * @typedef {{owner: AbortController, active: AbortSignal, generation: number, row: TimingRow, finished?: boolean, idle?: number, deadline?: number, bodyAt?: number}} RequestRecord
 * @typedef {{signal: AbortSignal, start: number, end: number, url: string, resolve: () => void, reject: (reason?: unknown) => void}} RateAdmission
 */
const invalidRange = () => new Error("PDF_RANGE_INVALID");

/** @param {Response} response */
function matchContentRange(response) {
  return /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get("Content-Range") || "");
}

/** @param {Response} response */
function parseContentRange(response) {
  const match = matchContentRange(response);
  if (!match) throw invalidRange();
  const start = Number(match[1]), last = Number(match[2]), total = Number(match[3]);
  if (![start, last, total].every(Number.isSafeInteger)) throw invalidRange();
  return {start, last, total};
}

/** @param {ReturnType<typeof parseContentRange>} range @param {number} begin @param {number} lastRequested */
function requireRequestedRange({start, last, total}, begin, lastRequested) {
  if (start !== begin || last !== Math.min(lastRequested, total - 1) || total <= start) throw invalidRange();
}

/** @param {Response} response */
function identityEncoding(response) {
  const encoding = response.headers.get("Content-Encoding");
  return !encoding || encoding === "identity";
}

/** @param {string} url */
function rangeCacheKey(url) { return new URL(url, globalThis.location?.href).href; }

/** @param {RangeCache | null | undefined} cache @param {string} key @param {number} begin @param {number} end
 * @param {{total: number, etag: string}} version
 */
function readCachedBytes(cache, key, begin, end, version) {
  try { return cache?.get(key, begin, Math.min(end, version.total), version); }
  catch (_) { return null; /* Allocation failure must retain normal network reading. */ }
}

/** @param {RangeCache | null | undefined} cache @param {string} key @param {number} begin @param {number} end @param {RangeVersion | null} expected */
function readCachedRange(cache, key, begin, end, expected) {
  if (!expected || expected.etag === null) return null;
  const {total, etag} = expected;
  const bytes = readCachedBytes(cache, key, begin, end, {total, etag});
  return bytes ? {bytes, total, etag} : null;
}

/** @param {AbortSignal} signal @param {RangeVersion | null} expected @param {boolean} [partialOnly] */
function rangeRequestSignals(signal, expected, partialOnly) {
  const wholeOwner = !expected && !partialOnly ? new AbortController() : null;
  return {wholeOwner, active:wholeOwner ? AbortSignal.any([signal, wholeOwner.signal]) : signal};
}

// Complete bodies retain `limit`. A validated range-transport document may be
// larger (`rangeLimit`): PDF.js reserves one length-sized buffer, but only
// demanded chunks are fetched or written. See the dated large-PDF report.
/** @param {Response} response @param {number} begin @param {number} end @param {RangeHooks} hooks
 * @param {RangeVersion | null} expected
 */
function validatePdfRangeHeaders(response, begin, end, {limit, rangeLimit = limit}, expected) {
  if (response.status !== 206) throw invalidRange();
  const range = parseContentRange(response);
  const {start, last, total} = range;
  const length = last + 1 - start;
  const ceiling = /** @type {number} */ ([rangeLimit, limit][Number(total === length)]);
  if (total > ceiling)
    throw Object.assign(new Error("READER_RESOURCE_LIMIT"), {code:"READER_RESOURCE_LIMIT"});
  requireRequestedRange(range, begin, end - 1);
  const etag = response.headers.get("ETag");
  if (!identityEncoding(response)) throw invalidRange();
  if (expected) {
    if ([total !== expected.total, etag !== expected.etag].some(Boolean)) throw new Error("PDF_SOURCE_CHANGED");
  } else if (!/^"[^"\r\n]+"$/.test(etag || "") && last+1 < total) return null;
  return {length, total, etag};
}

/** @param {Response} response @param {number} begin @param {number} end @param {RangeHooks} hooks
 * @param {RangeVersion | null} expected @param {AbortController | null} wholeOwner
 */
function classifyPdfResponse(response, begin, end, hooks, expected, wholeOwner) {
  if (!response.ok) throw Object.assign(new Error(`server response (${response.status})`), {status:response.status});
  if ([!expected, response.status === 200].every(Boolean)) return wholeOwner ? {wholeOwner} : null;
  return validatePdfRangeHeaders(response, begin, end, hooks, expected);
}

/**
 * @param {RangeOptions} options @param {number} begin @param {number} end
 * @param {RangeHooks} hooks @param {RangeVersion | null} expected
 * @param {((version: RangeVersion) => void) | null} [onHeaders] @param {boolean} [partialOnly]
 * @returns {Promise<RangeResult | null>}
 */
async function readPdfRange(options, begin, end, hooks, expected, onHeaders, partialOnly) {
  const {signal, readBytes, limit, rangeCache} = hooks;
  signal.throwIfAborted();
  const key = rangeCacheKey(options.url);
  const cached = readCachedRange(rangeCache, key, begin, end, expected);
  if (cached) return cached;
  const {wholeOwner, active} = rangeRequestSignals(signal, expected, partialOnly);
  const response = await fetch(options.url, {
    headers: {Range: `bytes=${begin}-${end-1}`}, signal:active, credentials:"same-origin"
  });
  try {
    const headers = classifyPdfResponse(response, begin, end, hooks, expected, wholeOwner);
    if (!headers) { await response.body?.cancel(); return null; }
    if ("wholeOwner" in headers) {
      // Native staging can await the 200 body before the document timer starts.
      const timer = setTimeout(() => headers.wholeOwner.abort(new DOMException("PDF whole body timed out", "TimeoutError")),
        PDF_WHOLE_BODY_TIMEOUT_MS);
      try {
        active.throwIfAborted();
        const bytes = await abortable(readBytes(response, limit), active);
        active.throwIfAborted();
        return {bytes, complete:true};
      } finally { clearTimeout(timer); }
    }
    const {length, total, etag} = headers;
    onHeaders?.({total, etag});
    const bytes = await readBytes(response, length);
    if (bytes.byteLength !== length) throw invalidRange();
    signal.throwIfAborted();
    retainRange(rangeCache, key, begin, bytes, {total, etag});
    return {bytes, total, etag, complete:bytes.byteLength === total};
  } catch (error) {
    const cancelled = response.body?.cancel().catch(() => {});
    // A failed whole-body read must settle without waiting for stream cleanup.
    if ([!wholeOwner, response.status !== 200].some(Boolean)) await cancelled;
    throw error;
  }
}

/** @param {RangeCache | null | undefined} cache @param {string} key @param {number} begin
 * @param {Uint8Array} bytes @param {RangeVersion} version
 */
function retainRange(cache, key, begin, bytes, {total, etag}) {
  try { if (etag !== null) cache?.put(key, begin, bytes, {total, etag}); }
  catch (_) { /* Retaining an optional copy must never fail the document. */ }
}

/** @param {Response} response @param {number} length */
function requireHintLength(response, length) {
  const declared = response.headers.get("Content-Length");
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) !== length)) throw invalidRange();
}

/** @param {RangeOptions} options @param {number} begin @param {number} end @param {RangeHooks} hooks @param {RangeVersion} expected */
function preparePdfRangeHint(options, begin, end, hooks, expected) {
  /** @type {Set<{begin: number, end: number, resolve: (value: BytesResult | null) => void}>} */
  const waiters = new Set();
  /** @type {Uint8Array | null} */
  let bytes = null;
  let loaded = 0, complete = false, failed = false;
  /** @type {unknown} */
  let failure = null;
  /** @type {((error: unknown) => void) | null} */
  let failureHandler = null;
  let published = false, notified = false;
  const notifyFailure = () => {
    if (!failed || !published || notified || !failureHandler || hooks.signal.aborted) return;
    notified = true;
    failureHandler(failure);
  };
  const flush = () => {
    for (const waiter of waiters) {
      if (failed) { waiters.delete(waiter); waiter.resolve(null); continue; }
      if ([!bytes, loaded < waiter.end - begin, !complete && waiter.end === end].some(Boolean)) continue;
      waiters.delete(waiter);
      published = true;
      // Each PDF.js range reader accepts one complete, exact requested buffer.
      // A proper subrange must not wait for unrelated trailing hint bytes/EOF.
      waiter.resolve({bytes:/** @type {Uint8Array} */ (bytes).slice(waiter.begin - begin, waiter.end - begin)});
    }
  };
  /** @param {unknown} error */
  const failHint = error => {
    failure = error;
    failed = true;
    flush();
    // If a proper subrange was already used, a malformed/truncated remainder
    // must invalidate that document, not silently leave an accepted bad stream.
    notifyFailure();
    return null;
  };
  const promise = readPdfRange(options, begin, end, {
    ...hooks,
    readBytes: async (response, length) => {
      requireHintLength(response, length);
      if (!response.body?.getReader) return hooks.readBytes(response, length);
      const reader = response.body.getReader();
      try {
        bytes = new Uint8Array(length);
        while (true) {
          const {value, done} = await abortable(reader.read(), hooks.signal);
          hooks.signal.throwIfAborted();
          if (done) break;
          if (!value?.byteLength) continue;
          if (loaded + value.byteLength > length) throw new Error("PDF_RANGE_INVALID");
          bytes.set(value, loaded);
          loaded += value.byteLength;
          flush();
        }
        if (loaded !== length) throw new Error("PDF_RANGE_INVALID");
        return bytes;
      } catch (error) {
        await reader.cancel(error).catch(() => {});
        throw error;
      } finally { reader.releaseLock(); }
    }
  }, expected).then(result => {
    // readPdfRange retains only an exact, version-checked complete response.
    if (!result) return failHint(new Error("PDF_RANGE_INVALID"));
    bytes = result.bytes;
    loaded = bytes.byteLength;
    complete = true;
    flush();
    return result;
  }, failHint);
  return {
    begin, end, promise,
    /** @param {number} from @param {number} last */
    read(from, last) {
      if (from < begin || last > end || last <= from) return Promise.reject(new Error("PDF_RANGE_INVALID"));
      /** @type {PromiseWithResolvers<BytesResult | null>} */
      const pending = Promise.withResolvers();
      waiters.add({begin:from, end:last, resolve:pending.resolve});
      flush();
      return pending.promise;
    },
    /** @param {(error: unknown) => void} handler */
    onFailure(handler) { failureHandler = handler; notifyFailure(); }
  };
}

/** @param {RangeResult} prefix @returns {prefix is RangeResult & RangeVersion} */
function hasRangeVersion(prefix) { return prefix.total !== undefined && prefix.etag !== undefined; }

/** @param {RangeOptions} options @param {RangeHooks} hooks @param {RangeVersion} metadata @param {number} chunk */
function prepareAlignedTail(options, hooks, metadata, chunk) {
  const begin = Math.floor((metadata.total - 1) / chunk) * chunk - chunk;
  return preparePdfRangeHint(options, begin, metadata.total, hooks, metadata);
}

/** @param {RangeOptions} options @param {LookaheadHooks} hooks @param {RangeVersion} metadata @param {boolean} allowLookahead */
function prepareBootstrapTail(options, hooks, metadata, allowLookahead) {
  const {rangeChunkSize:chunk} = options;
  // Overlap the only possible two-chunk miss with the prefix body on a
  // known page-one open; larger documents retain the aligned two-chunk tail.
  if ([chunk === PDF_DEFAULT_CHUNK_BYTES, metadata.total > chunk, metadata.total <= chunk * 2,
      allowLookahead, hooks.canPrefetchFirstPage()].every(Boolean))
    return preparePdfRangeHint(options, chunk, metadata.total, hooks, metadata);
  if (metadata.total <= chunk * 4) return null;
  return prepareAlignedTail(options, hooks, metadata, chunk);
}

/** @param {RangeOptions} options @param {RangeHooks} hooks @param {RangeVersion} metadata @param {Uint8Array} bytes
 * @param {RangeHint | null} tail @param {number} chunk @param {boolean} allowLookahead @param {boolean} extraLookahead
 */
function prepareExtendedTail(options, hooks, metadata, bytes, tail, chunk, allowLookahead, extraLookahead) {
  const prefixChunk = options.rangeChunkSize;
  // Some flat files store a large xref immediately before the ordinary tail.
  // One extra ETag-bound chunk avoids serial tiny reads; not in data-saving modes.
  const largeFlatTail = [allowLookahead, metadata.total > prefixChunk * 6, chunk === PDF_LARGE_FLAT_CHUNK_BYTES].every(Boolean);
  const begin = [largeFlatTail, !!tail].every(Boolean) ? Math.max(prefixChunk, /** @type {RangeHint} */ (tail).begin - prefixChunk)
    : extraLookahead ? firstPageTailHintStart(bytes, metadata.total, prefixChunk) : 0;
  if ([!begin, !tail].some(Boolean)) return null;
  return preparePdfRangeHint(options, begin, /** @type {RangeHint} */ (tail).begin, hooks, metadata);
}

/** @param {RangeOptions} options @param {LookaheadHooks} hooks @param {RangeVersion} metadata @param {Uint8Array} bytes
 * @param {RangeHint} tail @param {number} chunk @returns {AdjacentTail | null}
 */
function prepareAdjacentTail(options, hooks, metadata, bytes, tail, chunk) {
  if (!(tail.begin >= chunk * 2 && chunk === PDF_DEFAULT_CHUNK_BYTES) ||
      /\/Linearized\b/.test(new TextDecoder("latin1").decode(bytes.subarray(0, 1024)))) return null;
  // Read at most the chunk immediately before the trailer, and only after
  // the entire trailer range has passed its byte and version checks.
  /** @type {AdjacentTail} */
  const adjacent = {begin:tail.begin - chunk, end:tail.begin, hint:null, demanded:false};
  void tail.promise.then(result => {
    if (!result || hooks.signal.aborted || adjacent.demanded || !hooks.canPrefetchFirstPage()) return;
    const begin = adjacentXrefChunkStart(result.bytes, adjacent.end, chunk);
    if (begin) adjacent.hint = preparePdfRangeHint(options, begin, adjacent.end, hooks, metadata);
  }).catch(() => {});
  return adjacent;
}

/** @param {RangeOptions} options @param {RangeHooks} hooks @param {RangeVersion} metadata @param {Uint8Array} bytes
 * @param {boolean} allowImageLookahead
 */
function prepareOpeningHints(options, hooks, metadata, bytes, allowImageLookahead) {
  const chunk = options.rangeChunkSize;
  const end = firstPageSectionEnd(bytes, metadata.total, chunk) ||
    (allowImageLookahead ? firstImageSectionEnd(bytes, metadata.total, chunk) : 0);
  const ranges = [];
  for (let begin = chunk; begin < end; begin += chunk * 2) {
    ranges.push(preparePdfRangeHint(options, begin, Math.min(end, begin + chunk * 2), hooks, metadata));
  }
  return ranges;
}

/** @param {RangeOptions} options @param {LookaheadHooks} hooks @param {RangeResult} first
 * @param {RangeHint | null} tail @param {boolean} allowLookahead
 */
function planInitialHints(options, hooks, first, tail, allowLookahead) {
  const prefixChunk = options.rangeChunkSize;
  // A complete 200 has no range metadata; do not run range scheduling on it.
  if (!hasRangeVersion(first)) return {tail, extendedTail:null, xrefTail:null, openingRanges:[], rangeChunkSize:prefixChunk};
  const {total, etag, bytes} = first;
  const metadata = {total, etag};
  const pageOne = !first.complete && hooks.canPrefetchFirstPage();
  const extraLookahead = [pageOne, allowLookahead].every(Boolean);
  const rangeChunkSize = first.complete ? prefixChunk : choosePdfRangeChunkSize(bytes, total, prefixChunk);
  const extendedTail = prepareExtendedTail(options, hooks, metadata, bytes, tail, rangeChunkSize, allowLookahead, extraLookahead);
  const xrefTail = [extraLookahead, !!tail, !extendedTail].every(Boolean)
    ? prepareAdjacentTail(options, hooks, metadata, bytes, /** @type {RangeHint} */ (tail), rangeChunkSize) : null;
  const openingRanges = pageOne ? prepareOpeningHints(options, hooks, metadata, bytes, extraLookahead) : [];
  return {tail, extendedTail, xrefTail, openingRanges, rangeChunkSize};
}

/** @param {RangeCache | null | undefined} cache @param {string} key @param {number} chunk */
function retainedPrefixVersion(cache, key, chunk) {
  try { return cache?.version?.(key, 0, chunk); }
  catch (_) { return null; }
}

/** @param {RangeHooks} hooks */
function initialRangeCache(hooks) {
  return hooks.rangeCache === undefined ? sharedPdfRangeCache() : hooks.rangeCache;
}

function connectionAllowsLookahead() {
  const connection = /** @type {(Navigator & {connection?: {saveData?: boolean, effectiveType?: string}}) | undefined} */ (globalThis.navigator)?.connection;
  return [!connection?.saveData, !["slow-2g", "2g"].includes(String(connection?.effectiveType))].every(Boolean);
}

// The first demand overlaps engine preparation. After its complete validation,
// qualified page-one files may overlap bounded opening or tail range hints.
/** @param {RangeOptions} options @param {RangeHooks} hooks
 * @returns {Promise<(InitialRange & {rangeChunkSize: number}) | null>}
 */
export async function preparePdfInitialRange(options, hooks) {
  hooks = {...hooks, rangeCache:initialRangeCache(hooks)};
  const owner = new AbortController();
  const signal = AbortSignal.any([hooks.signal, owner.signal]);
  const active = {...hooks, signal, canPrefetchFirstPage:() => Boolean(hooks.canPrefetchFirstPage?.())};
  /** @type {{tail: RangeHint | null}} */
  const hints = {tail:null};
  const allowLookahead = connectionAllowsLookahead();
  try {
    /** @param {RangeVersion} metadata */
    const onHeaders = metadata => { hints.tail = prepareBootstrapTail(options, active, metadata, allowLookahead); };
    /** @type {RangeResult | null} */
    let first = null;
    // Read retained prefix bytes only after a fresh no-store one-byte 206
    // proves the strong ETag and whole-document length.
    const key = rangeCacheKey(options.url);
    const previous = retainedPrefixVersion(active.rangeCache, key, options.rangeChunkSize);
    if (previous) {
      const checked = await readPdfRange(options, 0, 1, {...active, rangeCache:null}, null, null, true);
      if (checked && checked.etag === previous.etag && checked.total === previous.total) {
        const bytes = readCachedBytes(active.rangeCache, key, 0, options.rangeChunkSize, previous);
        if (bytes) {
          first = {bytes, total:previous.total, etag:previous.etag, complete:bytes.byteLength === previous.total};
          if (!first.complete) onHeaders(first);
        }
      }
    }
    first ||= await readPdfRange(options, 0, options.rangeChunkSize, active, null, onHeaders);
    if (!first) { owner.abort(); return null; }
    /** @param {unknown} [reason] */
    const cancelInitial = reason => owner.abort(reason);
    return {...first, ...planInitialHints(options, active, first, hints.tail, allowLookahead), cancelInitial};
  } catch (error) {
    owner.abort(error);
    throw error;
  }
}

/** @param {OptionalBounds} bounds @returns {bounds is Bounds} */
function isOrderedRange(bounds) {
  const {begin, end} = /** @type {Bounds} */ (bounds);
  return [begin, end].every(Number.isSafeInteger) && begin >= 0 && end > begin;
}

/** @param {Bounds} range @param {number} begin @param {number} end */
function containsRange(range, begin, end) { return range.begin <= begin && range.end >= end; }

/** @param {Bounds} range @param {number} begin @param {number} end */
function overlapsRange(range, begin, end) { return range.begin < end && range.end > begin; }

/** @template T @param {T[]} rows @param {T} row @param {number} limit */
function pushRecent(rows, row, limit) {
  rows.push(row);
  if (rows.length > limit) rows.shift();
}

/** @param {number} length @param {Uint8Array[]} parts */
function joinRangeBytes(length, parts) {
  const bytes = new Uint8Array(length);
  let at = 0;
  for (const part of parts) { bytes.set(part, at); at += part.byteLength; }
  return {bytes};
}

/** @param {Uint8Array} bytes @param {number} total */
function openingStreamContinues(bytes, total) {
  // Only a direct Length before the first stream in the bounded opening
  // header is a scheduling hint; PDF.js still owns parsing and validation.
  const header = new TextDecoder("latin1").decode(bytes.subarray(0, 4096));
  const stream = /\bstream(?:\r\n|\r|\n)/.exec(header);
  if (!stream) return false;
  const length = /\/Length\s+(\d+)(?:\s+\d+\s+R)?(?=[\s/>])/.exec(header.slice(0, stream.index));
  if (!length || /\sR$/.test(length[0])) return false;
  const end = stream.index + stream[0].length + Number(length[1]);
  return [Number.isSafeInteger(end), end > bytes.byteLength, end <= total].every(Boolean);
}

/** @param {Uint8Array} bytes @param {number} total @param {number} chunk @param {boolean} metadataAdmission
 * @param {() => boolean} canPrefetch @param {RangeHint[]} opening @param {RangeRead} read
 */
function prepareDemandPrefix(bytes, total, chunk, metadataAdmission, canPrefetch, opening, read) {
  const continues = openingStreamContinues(bytes, total);
  // One chunk only; deep restorations and non-v3/native URLs do not opt in.
  if ([!metadataAdmission, total > chunk * 4, continues, canPrefetch(),
      !opening.some(range => containsRange(range, chunk, chunk * 2))].every(Boolean))
    return {begin:chunk, end:chunk * 2, promise:read(chunk, chunk * 2).catch(() => null)};
  return null;
}

/** @param {InitialRange} first @param {number} total @param {RangeHint[]} opening
 * @param {RangeHint | null} tail @param {RangeHint | null} extendedTail
 * @param {ReturnType<typeof prepareDemandPrefix>} prefix @param {RangeRead} demand @param {(error: unknown) => void} fail
 * @returns {RangeRead}
 */
function createRangeSource(first, total, opening, tail, extendedTail, prefix, demand, fail) {
  /** @param {RangeHint} hint @param {number} begin @param {number} end */
  const readHint = (hint, begin, end) => hint.read(begin, end).then(result => result || demand(begin, end));
  /** @param {number} begin @param {number} end */
  const readAdjacentXref = (begin, end) => {
    const adjacent = first.xrefTail;
    if (adjacent && overlapsRange(adjacent, begin, end)) {
      const hint = adjacent.hint;
      if (hint && containsRange(hint, begin, end)) {
        hint.onFailure(fail);
        return readHint(hint, begin, end);
      }
      // Do not wait for the trailer, or fetch a second copy once PDF.js asks.
      adjacent.demanded = true;
    }
    return demand(begin, end);
  };
  /** @param {number} begin @param {number} end */
  const readTrailer = (begin, end) => {
    if (tail) {
      if ([begin >= tail.begin, end <= total].every(Boolean)) return readHint(tail, begin, end);
    }
    if (extendedTail) {
      if (tail && [begin >= extendedTail.begin, begin < extendedTail.end, end > tail.begin, end <= total].every(Boolean))
        return Promise.all([extendedTail.read(begin, extendedTail.end), tail.read(tail.begin, end)]).then(([a,b]) =>
          [!!a, !!b].every(Boolean) ? joinRangeBytes(end - begin, [/** @type {{bytes: Uint8Array}} */ (a).bytes, /** @type {{bytes: Uint8Array}} */ (b).bytes]) : demand(begin, end));
      if (containsRange(extendedTail, begin, end)) return readHint(extendedTail, begin, end);
    }
    return readAdjacentXref(begin, end);
  };
  /** @param {number} begin @param {number} end */
  const readOrdinary = (begin, end) => {
    if (prefix && containsRange(prefix, begin, end)) return prefix.promise.then(result => result
      ? {bytes:result.bytes.slice(begin - prefix.begin, end - prefix.begin)} : demand(begin, end));
    return readTrailer(begin, end);
  };
  return (begin, end) => {
    const parts = [];
    let offset = begin;
    for (const range of opening) {
      if ([offset < range.begin, offset >= range.end].some(Boolean)) continue;
      const last = Math.min(end, range.end);
      parts.push({range, from:offset, last});
      offset = last;
      if (offset === end) break;
    }
    if (offset !== end) return readOrdinary(begin, end);
    return Promise.all(parts.map(({range, from, last}) => range.read(from, last).then(result => result
      ? result.bytes : demand(from, last).then(row => row.bytes))))
      .then(values => joinRangeBytes(end - begin, values));
  };
}

/** @param {number} opening @param {number} candidate */
function effectiveDemandChunk(opening, candidate) {
  if (opening === PDF_DEFAULT_CHUNK_BYTES && [PDF_ADAPTIVE_CHUNK_BYTES, PDF_LARGE_FLAT_CHUNK_BYTES].includes(candidate)) return candidate;
  return opening;
}

/** @param {PdfEngine} pdfjs @param {RangeOptions} options @param {TransportHooks} hooks */
export async function openPdfRangeTask(pdfjs, options, {signal, readBytes, limit, rangeLimit = limit, onError, initial,
  rangeCache = sharedPdfRangeCache(), canPrefetchFirstPage = () => false, canPrefetchOpening = () => false, admitRange,
  boundedMetadata, ratePriority}) {
  const engine = /** @type {PdfEngine & {getDocument: (options: RangeOptions & {data?: Uint8Array, range?: PdfTransport}) => PdfTask, PDFDataRangeTransport?: new (total: number, bytes: Uint8Array, progressiveDone: boolean) => PdfTransport}} */ (pdfjs);
  if (typeof engine.PDFDataRangeTransport !== "function") return engine.getDocument(options);
  let chunkSize = options.rangeChunkSize;
  const owner = new AbortController();
  const active = AbortSignal.any([signal, owner.signal]);
  const rangeHooks = {signal:active, readBytes, limit, rangeLimit, rangeCache};
  /** @type {PdfTask | null} */
  let task = null;
  /** @type {InitialRange | null} */
  let prepared = null;
  /** @type {RangeVersion | null} */
  let version = null;
  let stopped = false;
  /** @type {PromiseWithResolvers<never>} */
  const failure = Promise.withResolvers();
  failure.promise.catch(() => {});
  /** @type {(Bounds & {resolve: () => void})[]} */
  const rangeWaiters = [];
  /** @type {DemandRow[]} */
  const demandQueue = [];
  /** @type {Bounds[]} */
  const priorityRanges = [];
  let demandScheduled = false, demandTimer = 0;
  let rangeReads = 0, metadataAdmission = false;
  // Reserve one existing transport slot for current foreground demand ranges.
  // This promotes a PDF.js demand already in the queue; it never fetches a
  // guessed page range and never raises the document's concurrency ceiling.
  /** @param {Bounds} row */
  const isPriority = row => priorityRanges.some(range => overlapsRange(row, range.begin, range.end));
  const backgroundRangeLimit = boundedMetadata ? PDF_METADATA_RANGE_CONCURRENCY - 1 : PDF_METADATA_RANGE_CONCURRENCY;
  const drainRanges = () => {
    while ([rangeWaiters.length, rangeReads < PDF_METADATA_RANGE_CONCURRENCY].every(Boolean)) {
      const priority = rangeWaiters.findIndex(isPriority);
      const index = /** @type {number} */ ([[-1, 0][Number(rangeReads < backgroundRangeLimit)], priority][Number(priority >= 0)]);
      if (index < 0) return;
      /** @type {{begin: number, end: number, resolve: () => void}} */
      const waiter = /** @type {{begin: number, end: number, resolve: () => void}} */ (rangeWaiters.splice(index,1)[0]);
      waiter.resolve();
    }
  };
  /** @param {number} begin @param {number} end @returns {Promise<(() => void) | null>} */
  const admitMetadata = (begin,end) => {
    if (!metadataAdmission) return Promise.resolve(null);
    active.throwIfAborted();
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      rangeReads--;
      drainRanges();
    };
    const row = {begin,end};
    if ([rangeReads < backgroundRangeLimit,
        [rangeReads < PDF_METADATA_RANGE_CONCURRENCY, isPriority(row)].every(Boolean)].some(Boolean)) {
      rangeReads++;
      return Promise.resolve(release);
    }
    return new Promise((resolve, reject) => {
      const waiter = {begin,end,resolve: () => {
        active.removeEventListener('abort', abort);
        rangeReads++;
        resolve(release);
      }};
      const abort = () => {
        const index = rangeWaiters.indexOf(waiter);
        if (index >= 0) rangeWaiters.splice(index, 1);
        reject(active.reason);
      };
      active.addEventListener('abort', abort, {once:true});
      rangeWaiters.push(waiter);
      if (active.aborted) abort();
    });
  };
  /** @param {unknown} [reason] */
  const stop = reason => {
    if (stopped) return;
    stopped = true;
    owner.abort(reason);
    clearTimeout(demandTimer);
    demandTimer = 0;
    demandQueue.splice(0).forEach(row => row.reject(active.reason));
    if (prepared?.cancelInitial) prepared.cancelInitial(reason);
    signal.removeEventListener("abort", cancelled);
  };
  const cancelled = () => stop(signal.reason);
  signal.addEventListener("abort", cancelled, {once:true});
  // Optional admission for demand reads only: the bootstrap, tail and opening
  // hints are already bounded. A queued read is cancelled with its document.
  /** @param {number} begin @param {number} end */
  const read = async (begin, end) => {
    const expected = version;
    if (!expected) throw new Error("PDF_RANGE_INVALID");
    const metadataRelease = await admitMetadata(begin,end);
    let release = null;
    try {
      release = admitRange ? await admitRange(active) : null;
      const result = await readPdfRange(options, begin, end, rangeHooks, expected);
      if (!result) throw new Error("PDF_RANGE_INVALID");
      return result;
    } finally {
      release?.();
      metadataRelease?.();
    }
  };
  // Coalesce only queued PDF.js requests. The large-flat policy may bridge at
  // most 96 KiB in total per 256 KiB response; no future request is guessed.
  // Other documents retain the old adjacent-only, immediate-microtask path.
  const flushDemand = () => {
    demandScheduled = false;
    demandTimer = 0;
    if (active.aborted) {
      demandQueue.splice(0).forEach(row => row.reject(active.reason));
      return;
    }
    const pending = demandQueue.splice(0).sort((a, b) => a.begin - b.begin || a.end - b.end);
    /** @type {(Bounds & {rows: DemandRow[], gapBytes: number})[]} */
    const groups = [];
    for (const row of pending) {
      const previous = groups.at(-1);
      const gap = previous ? Math.max(0, row.begin - previous.end) : 0;
      const maxGap = /** @type {number} */ ([0, PDF_LARGE_FLAT_GAP_BUDGET][Number(chunkSize === PDF_LARGE_FLAT_CHUNK_BYTES)]);
      if (previous && [previous.gapBytes + gap <= maxGap,
          Math.max(previous.end, row.end) - previous.begin <= PDF_DEFAULT_CHUNK_BYTES].every(Boolean)) {
        previous.end = Math.max(previous.end, row.end);
        previous.gapBytes += gap;
        previous.rows.push(row);
      } else groups.push({begin:row.begin, end:row.end, rows:[row], gapBytes:0});
    }
    groups.forEach(group => read(group.begin, group.end).then(result => {
      for (const row of group.rows)
        row.resolve({bytes:result.bytes.slice(row.begin - group.begin, row.end - group.begin)});
    }, error => { for (const row of group.rows) row.reject(error); }));
  };
  const expediteBatch = () => {
    clearTimeout(demandTimer);
    demandTimer = 0;
    queueMicrotask(flushDemand);
  };
  /** @type {RangeRead} */
  const demand = (begin, end) => {
    if (!metadataAdmission) return read(begin, end);
    if (active.aborted) return Promise.reject(active.reason);
    return new Promise((resolve, reject) => {
      demandQueue.push({begin, end, resolve, reject});
      const priority = isPriority({begin,end});
      if ([priority, !!demandTimer].every(Boolean)) { expediteBatch(); return; }
      if (demandScheduled) return;
      demandScheduled = true;
      if ([chunkSize === PDF_LARGE_FLAT_CHUNK_BYTES, !priority].every(Boolean))
        demandTimer = setTimeout(flushDemand, PDF_LARGE_FLAT_BATCH_DELAY_MS);
      else queueMicrotask(flushDemand);
    });
  };
  /** @param {unknown} error */
  const fail = error => {
    if (stopped) return;
    failure.reject(error);
    stop(error);
    const destroyed = task?.destroy();
    if (destroyed) destroyed.catch?.(() => {});
    onError?.(error);
  };
  /** @param {PdfTransport} transport @param {RangeRead} fetchRange @param {number} total */
  const startTransport = (transport, fetchRange, total) => {
    /** @param {OptionalBounds} [range] */
    const prioritizeRange = (range = {}) => {
      if ([!isOrderedRange(range), /** @type {Bounds} */ (range).end > total].some(Boolean)) return;
      const {begin, end} = /** @type {Bounds} */ (range);
      ratePriority?.(begin,end);
      // A foreground miss can promote an already queued large-flat batch.
      if ([!!demandTimer, demandQueue.some(row => overlapsRange(row, begin, end))].every(Boolean)) expediteBatch();
      if (!priorityRanges.some(row => containsRange(row, begin, end))) pushRecent(priorityRanges, {begin,end}, 32);
      drainRanges();
    };
    transport.requestDataRange = (begin, end) => {
      fetchRange(begin,end).then(result => {
        const served = {begin,end};
        priorityRanges.splice(0, priorityRanges.length, ...priorityRanges.filter(row =>
          !(row && containsRange(served, row.begin, row.end))));
        if (!stopped) transport.onDataRange(begin,result.bytes);
      }).catch(fail);
    };
    task = engine.getDocument({...options, rangeChunkSize:chunkSize, range:transport});
    const activeTask = task;
    activeTask.promise.catch(error => stop(error));
    return {
      promise:Promise.race([activeTask.promise,failure.promise]),
      prioritizeRange,
      destroy() {transport.abort();return activeTask.destroy();}
    };
  };
  /** @param {InitialRange} first */
  const startPreparedRange = first => {
    if (!hasRangeVersion(first)) throw invalidRange();
    const {total, etag} = first;
    version = {total, etag};
    // Only the subsequent demand chunk granularity changes, not the bootstrap.
    const candidate = first.rangeChunkSize ?? choosePdfRangeChunkSize(first.bytes, total, options.rangeChunkSize);
    chunkSize = effectiveDemandChunk(options.rangeChunkSize, candidate);
    metadataAdmission = [!!boundedMetadata, chunkSize < options.rangeChunkSize].some(Boolean);
    const RangeTransport = /** @type {NonNullable<typeof engine.PDFDataRangeTransport>} */ (engine.PDFDataRangeTransport);
    const transport = new RangeTransport(total, first.bytes, true);
    transport.abort = () => stop(new DOMException("PDF transport closed", "AbortError"));
    // Fetch the last two aligned chunks once, alongside PDF.js startup.
    let tail = first.tail || null;
    const extendedTail = first.extendedTail || null;
    if ([!tail, total > chunkSize * 4].every(Boolean)) tail = prepareAlignedTail(options, rangeHooks, version, chunkSize);
    const openingRanges = /** @type {RangeHint[]} */ ([first.openingRanges, []][Number(!first.openingRanges)]);
    const prefix = prepareDemandPrefix(first.bytes, total, chunkSize, metadataAdmission, canPrefetchOpening, openingRanges, read);
    const fetchRange = createRangeSource(first, total, openingRanges, tail, extendedTail, prefix, demand, fail);
    [tail, extendedTail, ...openingRanges].forEach(hint => hint?.onFailure(fail));
    return startTransport(transport, fetchRange, total);
  };
  try {
    const first = prepared = await (initial || preparePdfInitialRange(options, {...rangeHooks, canPrefetchFirstPage}));
    active.throwIfAborted();
    if (!first || first.complete) {
      stop();
      return engine.getDocument(first ? {...options, data:first.bytes} : options);
    }
    return startPreparedRange(first);
  } catch (error) {
    stop(error);
    throw error;
  }
}

/** @param {string | null} etag */
function strongEtag(etag) { return /** @type {string | null} */ ([null, etag][Number(/^"[^"\r\n]+"$/.test(etag ?? ""))]); }

/** @param {Parameters<typeof fetch>[0]} input @param {RequestInit | undefined} init */
function describePdfRequest(input, init) {
  const config = /** @type {RequestInit} */ (init || {});
  const request = input instanceof Request ? input : {method:"GET", signal:null, headers:undefined};
  const callerSignal = config.signal || request.signal;
  const headers = new Headers(config.headers || request.headers);
  const method = (config.method || request.method).toUpperCase();
  return {callerSignal, ...describeRequestRange(headers, method)};
}

/** @param {Headers} headers @param {string} method */
function describeRequestRange(headers, method) {
  const range = headers.get("Range");
  const match = /^bytes=(\d+)-(\d+)$/.exec(range ?? "");
  const parts = /** @type {RegExpExecArray | []} */ (match || []);
  const start = Number(parts[1]), end = Number(parts[2]);
  const conditional = ["If-Range","If-None-Match","If-Match","If-Modified-Since","If-Unmodified-Since"]
    .some(name => headers.has(name));
  const get = [method === "GET", !conditional].every(Boolean);
  const initialRecovery = [get, range === null].every(Boolean);
  const eligible = [get, boundedRequestRange(start, end)].every(Boolean);
  return {match, start, end, eligible, initialRecovery};
}

/** @param {AbortSignal} owner @param {AbortSignal | null} caller @param {boolean} eligible */
function pdfRequestSignals(owner, caller, eligible) {
  // Body cancellation also stops replay admission when there is no active fetch.
  const bodyOwner = eligible ? new AbortController() : null;
  const signals = /** @type {AbortSignal[]} */ ([[owner], [caller, owner]][Number(!!caller)]);
  if (bodyOwner) signals.push(bodyOwner.signal);
  return {bodyOwner, signal:signals.length === 1 ? owner : AbortSignal.any(signals)};
}

/** @param {number} start @param {number} end */
function boundedRequestRange(start, end) {
  return [[start, end].every(Number.isSafeInteger), start <= end, end - start < 2 * 1024 * 1024].every(Boolean);
}

/** @param {{url: string | null}} range @param {string} url */
function priorityMatchesUrl(range, url) { return [!range.url, range.url === url].some(Boolean); }

/** @param {RequestRecord} record */
function clearAttemptTimers(record) { clearTimeout(record.idle); clearTimeout(record.deadline); }

/** @param {string | null} value @param {number} fallback */
function retryAfterDelay(value, fallback) {
  if (!value) return fallback;
  if (/^\d+$/.test(value.trim())) return Number(value.trim()) * 1000;
  const at = Date.parse(value);
  return /** @type {number} */ ([fallback, Math.max(0, at - Date.now())][Number(Number.isFinite(at))]);
}

/** @param {unknown} error */
function retryableAttemptError(error) {
  const cause = /** @type {{retryable?: boolean, name?: string} | null} */ (error);
  return [!!cause?.retryable, cause?.name === "TimeoutError", cause instanceof TypeError].some(Boolean);
}

/**
 * @param {{idleMs?: number, attemptMs?: number, initialIdleMs?: number,
 *   initialTotalMs?: number, rateLimitDelayMs?: number, rateLimitSpacingMs?: number,
 *   maxRateLimitDelayMs?: number, rateLimitRecoveryMs?: number}} [options]
 */
const PDF_FETCH_POLICY_DEFAULTS = {
  attemptMs: 45000, initialIdleMs: 10000, initialTotalMs: 120000,
  rateLimitDelayMs: 1000, rateLimitSpacingMs: 100, maxRateLimitDelayMs: 10000,
  rateLimitRecoveryMs: 3000
};

export function createPdfFetchPolicy({idleMs = 15000, ...values} = {}) {
  const settings = {...PDF_FETCH_POLICY_DEFAULTS};
  const overrides = /** @type {Partial<Record<keyof typeof PDF_FETCH_POLICY_DEFAULTS, number | undefined>>} */ (values);
  for (const key of /** @type {(keyof typeof PDF_FETCH_POLICY_DEFAULTS)[]} */ (Object.keys(settings))) {
    const value = overrides[key];
    if (value !== undefined) settings[key] = value;
  }
  const {attemptMs, initialIdleMs, initialTotalMs, rateLimitDelayMs, rateLimitSpacingMs,
    maxRateLimitDelayMs, rateLimitRecoveryMs} = settings;
  /** @type {Set<string>} */
  const documents = new Set();
  /** @type {Map<string, string>} */
  const versions = new Map();
  /** @type {TimingRow[]} */
  const timings = [];
  const controller = new AbortController();
  const nativeFetch = globalThis.fetch;
  /** @type {string | null} */
  let version = null;
  let inconsistent = false;
  // Shared per-document admission activates only after HTTP 429. The 100ms
  // recovery spacing is a conservative retry policy, not a claimed origin
  // limit; normal traffic is unaffected and all waiters remain cancellable.
  let throttled = false, throttleUntil = 0, nextRateStart = 0, rateGeneration = 0;
  /** @type {Map<string, number>} */
  const blockedUntil = new Map();
  /** @type {(Bounds & {url: string | null})[]} */
  const ratePriorityRanges = [];
  /** @type {RateAdmission[]} */
  const rateAdmissions = [];
  let recoveryIdle = 0, rateTimer = 0, normalRecoveryAdmissions = 0;
  const now = () => performance.now();
  const clearRateTimer = () => { clearTimeout(rateTimer); rateTimer = 0; };
  const drainRate = () => {
    clearRateTimer();
    if (controller.signal.aborted) {
      rateAdmissions.splice(0).forEach(item => item.reject(controller.signal.reason));
      return;
    }
    if (!rateAdmissions.length) return;
    const delay=Math.max(throttleUntil,nextRateStart)-now();
    if (delay > 0) {rateTimer=setTimeout(drainRate,delay);return;}
    const priority=rateAdmissions.findIndex(item=>ratePriority(item.start,item.end,item.url));
    const chosen = /** @type {RateAdmission} */ (rateAdmissions.splice(Math.max(0, priority),1)[0]);
    if (chosen.signal.aborted) chosen.reject(chosen.signal.reason);
    else {
      nextRateStart=now()+rateLimitSpacingMs;
      normalRecoveryAdmissions++;
      chosen.resolve();
    }
    if (rateAdmissions.length) rateTimer=setTimeout(drainRate,Math.max(0,nextRateStart-now()));
  };
  /** @param {Response} response @param {string} url */
  const noteRateLimit = (response,url) => {
    rateGeneration++;
    normalRecoveryAdmissions = 0;
    clearTimeout(recoveryIdle);
    const delay = retryAfterDelay(response.headers.get("Retry-After"), rateLimitDelayMs);
    const finite = Number.isFinite(delay);
    if ([!finite, delay > maxRateLimitDelayMs].some(Boolean)) {
      const until=[Infinity, now()+delay][Number(finite)];
      blockedUntil.set(url,Math.max(blockedUntil.get(url) || 0,/** @type {number} */ (until)));
      // A longer response must reject existing queued admissions as well as
      // future ones. Never retry before the server's announced time.
      for (let index=rateAdmissions.length;index--;) {
        const item=/** @type {RateAdmission} */ (rateAdmissions[index]);
        if (item.url!==url) continue;
        rateAdmissions.splice(index,1);
        item.reject(Object.assign(new Error("PDF rate limited"),{status:429,code:"READER_PDF_RATE_LIMIT",retryable:false}));
      }
      if (!rateAdmissions.length) clearRateTimer();
      return false;
    }
    throttled = true;
    throttleUntil = Math.max(throttleUntil, now() + Math.max(delay,rateLimitDelayMs));
    return true;
  };
  /** @param {number} generation */
  const noteRateSuccess = generation => {
    if ([!throttled, generation !== rateGeneration].some(Boolean)) return;
    clearTimeout(recoveryIdle);
    recoveryIdle = setTimeout(() => {
      if ([now() >= throttleUntil, normalRecoveryAdmissions > 0, !rateAdmissions.length].every(Boolean)) {
        throttled = false;
        clearRateTimer();
      }
    },rateLimitRecoveryMs);
  };
  /** @param {number} begin @param {number} end @param {string | null} [url] */
  const enqueueRangePriority = (begin,end,url) => {
    if (!isOrderedRange({begin,end})) return;
    try {url = url ? new URL(url,location.href).href : null;} catch (_) {return;}
    pushRecent(ratePriorityRanges, {begin,end,url}, 32);
  };
  /** @param {number} start @param {number} end @param {string} url */
  const ratePriority = (start,end,url) => ratePriorityRanges.some(range =>
    [priorityMatchesUrl(range,url), start < range.end, end >= range.begin].every(Boolean));
  /** @param {AbortSignal} signal @param {number} start @param {number} end @param {string} url */
  const rateAdmission = async (signal,start,end,url) => {
    signal.throwIfAborted();
    if (Number(blockedUntil.get(url)) > now())
      throw Object.assign(new Error("PDF rate limited"),{status:429,code:"READER_PDF_RATE_LIMIT",retryable:false});
    blockedUntil.delete(url);
    if (!throttled) return;
    /** @type {{resolve: () => void, reject: (reason?: unknown) => void} | undefined} */
    let complete;
    /** @type {Promise<void>} */
    const admitted = new Promise((resolve,reject)=>{complete={resolve,reject};});
    const row={signal,start,end,url,.../** @type {{resolve: () => void, reject: (reason?: unknown) => void}} */ (complete)};rateAdmissions.push(row);
    const cancel = () => {
      const index=rateAdmissions.indexOf(row);
      rateAdmissions.splice(index,Number(index >= 0));
      if (!rateAdmissions.length) clearRateTimer();
      row.reject(signal.reason);
    };
    signal.addEventListener("abort",cancel,{once:true});
    if (signal.aborted) cancel();
    if (!rateTimer) drainRate();
    return admitted.finally(()=>signal.removeEventListener("abort",cancel));
  };
  /** @param {Response} response @param {string} url */
  const remember = (response, url) => {
    const etag = response.headers.get("ETag");
    const range = matchContentRange(response);
    const size = Number(range ? range[3] : response.headers.get("Content-Length"));
    if ([!strongEtag(etag), !Number.isSafeInteger(size), size < 1, !identityEncoding(response)].some(Boolean)) {
      if (versions.has(url)) inconsistent = true;
      return;
    }
    const identity = JSON.stringify([etag, size]);
    if ([versions.has(url), versions.get(url) !== identity].every(Boolean)) {
      inconsistent = true;
      throw new Error("PDF_SOURCE_CHANGED");
    }
    versions.set(url, identity);
    version = identity;
  };
  /** @type {typeof fetch} */
  const pdfFetch = async (input, init) => {
    /** @type {string} */
    let url;
    try { url = new URL(input instanceof Request ? input.url : input, location.href).href; }
    catch (_) { return nativeFetch.call(globalThis, input, init); }
    if (!documents.has(url)) return nativeFetch.call(globalThis, input, init);
    const {callerSignal, match, start, end, eligible, initialRecovery} = describePdfRequest(input, init);
    const {bodyOwner, signal} = pdfRequestSignals(controller.signal, callerSignal, eligible);
    // Only called after an eligible 206 has been fully read.
    const clearRatePriority = () => {
      const served = {begin:start, end:end + 1};
      ratePriorityRanges.splice(0, ratePriorityRanges.length, ...ratePriorityRanges.filter(range =>
        !(range && priorityMatchesUrl(range,url) && containsRange(served, range.begin, range.end))));
    };
    const recoveryEligible = [eligible, initialRecovery].some(Boolean);
    const initialAt = performance.now();
    const admissionRemaining = () => Math.max(0, /** @type {number} */ ([attemptMs * 2, initialTotalMs][Number(initialRecovery)]) -
      (performance.now()-initialAt));
    let attempt = 0, rateRetried = false, length = 0, delivered = 0, stopped = false;
    /** @type {RequestRecord} */
    let record;
    /** @type {Response | null} */
    let response = null;
    /** @type {ReadableStreamDefaultReader<Uint8Array> | null} */
    let reader = null;
    /** @type {string | null} */
    let validator = null;
    /** @param {unknown} [error] */
    function finish(error) {
      if (!record || record.finished) return;
      record.finished = true;
      clearAttemptTimers(record);
      const row = record.row;
      if (error) {
        row.error = timingError(error);
        record.owner.abort(error);
      }
      if (reader) {
        const owned = reader; reader = null;
        owned.cancel().catch(() => {}).finally(() => owned.releaseLock());
      } else if (error) response?.body?.cancel().catch(() => {});
      row.totalMs = performance.now()-row.at;
      if (record.bodyAt) row.bodyMs = performance.now()-record.bodyAt;
      else if (!row.status) row.headersMs = row.totalMs;
      if (!controller.signal.aborted) pushRecent(timings, row, 64);
    }
    /** @param {unknown} error */
    function timingError(error) {
      const index = Number(/** @type {{name?: string}} */ (error).name === "TimeoutError") + 2 * Number(signal.aborted);
      return /** @type {string} */ (["failure", "timeout", "cancelled", "cancelled"][index]);
    }
    function arm() {
      clearAttemptTimers(record);
      const owner = record.owner;
      const timeout = () => owner.abort(new DOMException("PDF request stalled", "TimeoutError"));
      if ([!initialRecovery, attempt === 0].some(Boolean))
        record.idle = setTimeout(timeout,[idleMs, initialIdleMs][Number(initialRecovery)]);
      record.deadline = setTimeout(timeout,Math.max(0,initialRecovery
        ? initialTotalMs-(performance.now()-initialAt) : attemptMs-(performance.now()-record.row.at)));
    }
    /** @param {unknown} cause */
    function retryable(cause) {
      const error = /** @type {{status?: number, retryable?: boolean} | null} */ (cause);
      const valid = [!signal.aborted, initialRecovery
        ? performance.now()-initialAt < initialTotalMs
        : [eligible, [!delivered, !!validator].some(Boolean)].every(Boolean)].every(Boolean);
      const limited = error?.status === 429;
      const rateAllowed = [!rateRetried, !!error?.retryable].every(Boolean);
      const attemptAllowed = [attempt === 0, retryableAttemptError(error)].every(Boolean);
      return [valid, [attemptAllowed, rateAllowed][Number(limited)]].every(Boolean);
    }
    /** @param {unknown} cause */
    function advance(cause) {
      const error = /** @type {{status?: number} | null} */ (cause);
      if (error?.status === 429) rateRetried = true;
      else attempt++;
    }
    async function open() {
      signal.throwIfAborted();
      if (recoveryEligible) {
        const remaining=admissionRemaining();
        if (!remaining) throw new DOMException("PDF recovery deadline elapsed", "TimeoutError");
        const admissionSignal=AbortSignal.any([signal,AbortSignal.timeout(Math.ceil(remaining))]);
        await rateAdmission(admissionSignal,start,end,url);
        // The Reader or caller may have closed after admission resolved but
        // before this continuation ran. Do not start even an aborted fetch.
        signal.throwIfAborted();
      }
      response = null;
      const owner = new AbortController();
      record = {owner, active:AbortSignal.any([signal,owner.signal]), generation:rateGeneration,
        row:{at:performance.now(),attempt,range:/** @type {number[] | null} */ ([null,[start,end]][Number(!!match)]),headersMs:0,bodyMs:0,bytes:0}};
      if (recoveryEligible) arm();
      const received = await abortable(Promise.resolve(nativeFetch.call(globalThis,input,{...init,cache:"no-store",signal:record.active}))
        .then(value => {
          if ([owner.signal.aborted, signal.aborted].some(Boolean)) {value.body?.cancel().catch(() => {});throw record.active.reason;}
          return value;
        }),record.active);
      response = received;
      observeHeaders(received);
      return attachRangeReader(received);
    }
    /** @param {Response} received */
    function observeHeaders(received) {
      const row = record.row;
      row.headersMs = performance.now()-row.at;
      row.status = received.status;
      row.serverTiming = (received.headers.get("Server-Timing") || "").slice(0,512);
      if (recoveryEligible) {
        if (row.status === 429) {
          const retryable = noteRateLimit(received,url);
          throw Object.assign(new Error("PDF rate limited"),{retryable,status:429,code:"READER_PDF_RATE_LIMIT"});
        }
        if ([408,500,502,503,504].includes(row.status))
          throw Object.assign(new Error("PDF temporary upstream failure"),{retryable:true});
      }
      if (received.ok) {
        remember(received,url);
        if (recoveryEligible) noteRateSuccess(record.generation);
      }
    }
    /** @param {Response} received */
    function attachRangeReader(received) {
      // Full GET headers must be handed off without reading from the body.
      if ([!eligible, received.status !== 206].some(Boolean)) {
        if (delivered) throw invalidRange();
        return false;
      }
      const range = parseContentRange(received);
      requireRequestedRange(range, start, end);
      const size = range.last - start + 1, etag = received.headers.get("ETag");
      if ([!!delivered, [etag !== validator, size !== length].some(Boolean)].every(Boolean)) throw new Error("PDF_SOURCE_CHANGED");
      length = size;
      validator = strongEtag(etag);
      reader = /** @type {ReadableStream<Uint8Array>} */ (received.body).getReader();
      record.bodyAt = performance.now();
      clearAttemptTimers(record);
      return true;
    }
    let streaming;
    while (true) {
      try {streaming = await open();break;}
      catch(error) {const retry = retryable(error);finish(error);if (!retry) throw error;advance(error);}
    }
    if (!streaming) {finish();return /** @type {Response} */ (/** @type {unknown} */ (response));}
    const firstResponse = /** @type {Response} */ (/** @type {unknown} */ (response));
    /** @type {ReadableStreamDefaultController<Uint8Array>} */
    let output;
    const abort = () => {
      if (stopped) return;
      stopped = true;finish(signal.reason);output.error(signal.reason);
      signal.removeEventListener("abort",abort);
    };
    /** @param {ReadableStreamDefaultController<Uint8Array>} control */
    function closeRange(control) {
      if (record.row.bytes !== length) throw Object.assign(new Error("PDF_RANGE_TRUNCATED"),{retryable:true});
      stopped=true;clearRatePriority();finish();signal.removeEventListener("abort",abort);control.close();
    }
    /** @param {Uint8Array} chunk */
    function unreadRangeBytes(chunk) {
      const offset = record.row.bytes;
      record.row.bytes += chunk.byteLength;
      if (record.row.bytes > length) throw invalidRange();
      // A validated retry replays only bytes not already delivered.
      const skip = Math.min(chunk.byteLength, Math.max(0, delivered - offset));
      if (skip === chunk.byteLength) return null;
      // PDF.js consumes value.buffer, ignoring typed-array offsets.
      return [!!skip, !!chunk.byteOffset, chunk.byteLength !== chunk.buffer.byteLength].some(Boolean) ? chunk.slice(skip) : chunk;
    }
    const stream = new ReadableStream({
      start(control) {output=control;signal.addEventListener("abort",abort,{once:true});if (signal.aborted) abort();},
      async pull(control) {
        while (!stopped) {
          try {
            arm();
            const chunk = await abortable(/** @type {ReadableStreamDefaultReader<Uint8Array>} */ (reader).read(),record.active);
            clearAttemptTimers(record);
            if (stopped) return;
            if (chunk.done) { closeRange(control); return; }
            const value = unreadRangeBytes(chunk.value);
            if (!value) continue;
            delivered += value.byteLength;control.enqueue(value);return;
          } catch(error) {
            if (stopped) return;
            finish(error);
            while (retryable(error)) {
              advance(error);
              try {
                if (await open()) {error=null;break;}
                error = invalidRange();finish(error);
              } catch(next) {error=next;finish(error);}
            }
            if (stopped) return;
            if (!error) continue;
            stopped=true;signal.removeEventListener("abort",abort);control.error(error);return;
          }
        }
      },
      cancel(reason) {
        stopped=true;signal.removeEventListener("abort",abort);
        const error = reason || new DOMException("PDF read cancelled","AbortError");
        finish(error);
        bodyOwner?.abort(error);
      }
    },{highWaterMark:0});
    const result = new Response(stream,{status:firstResponse.status,statusText:firstResponse.statusText,headers:firstResponse.headers});
    Object.defineProperty(result,"url",{value:firstResponse.url});
    return result;
  };
  globalThis.fetch = pdfFetch;
  return {
    /** @param {Iterable<string>} urls */
    add(urls) {
      for (const url of urls) documents.add(new URL(url, location.href).href);
    },
    get identity() { return inconsistent ? null : version; },
    get queuedAdmissions() { return rateAdmissions.length; },
    prioritizeRange: enqueueRangePriority,
    get timings() { return timings.map(row => ({...row,range:row.range?.slice() || null})); },
    dispose() {
      clearTimeout(recoveryIdle);
      clearRateTimer();
      controller.abort(new DOMException("Reader closed", "AbortError"));
      documents.clear();
      blockedUntil.clear();
      versions.clear(); timings.length = 0;
      if (globalThis.fetch === pdfFetch) globalThis.fetch = nativeFetch;
    }
  };
}
