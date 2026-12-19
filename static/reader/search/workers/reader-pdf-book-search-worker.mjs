// @ts-check
import "../../core/reader-security.js";
import { searchBookText } from "../reader-book-text.js";
import { validatePdfBookText } from "../reader-pdf-book-validate.mjs";
import { validPdfBookUrl } from "../reader-pdf-book-url.mjs";
import { validatePdfPartitionConfiguration } from "../reader-pdf-partition-config.mjs";
import { canPrefetchPdfPartition, canRetainPdfPartition } from "../reader-pdf-partition-policy.mjs";
import { pdfPartitionPageOffset, decoratePdfPartitionHits } from "../reader-pdf-partition-page.mjs";
import { createPdfPartitionRequests } from "../reader-pdf-partition-requests.mjs";
import { compactPdfBookPage } from "../reader-pdf-book-compact.mjs";
import { readPdfSearchBytes } from "../reader-pdf-search-stream.mjs";
import { readVerifiedPdfSearchText } from "../reader-pdf-search-decode.mjs";
import { validatePdfSearchPartition } from "../reader-pdf-partition-shape.mjs";

/** @typedef {import('../../../../typings/reader-pdf-worker-strict').Configuration} Configuration */
/** @typedef {import('../../../../typings/reader-pdf-worker-strict').Index} Index */
/** @typedef {import('../../../../typings/reader-pdf-worker-strict').Message} Message */
/** @typedef {Extract<Message, {type: 'search' | 'page' | 'prefetch'}>} SearchRequest */
/** @typedef {import('../reader-pdf-partition-config.mjs').PartitionReference} PartitionReference */
/** @typedef {import('../reader-pdf-partition-shape.mjs').SearchPartition} SearchPartition */
/** @typedef {import('../../../../typings/reader-book-text-strict').SearchIndex} SearchIndex */
/** @typedef {import('../../../../typings/reader-pdf-worker-strict').FirstHits} FirstHits */
const aborted = () => new DOMException("Search cancelled", "AbortError");
const limit = (/** @type {typeof self & {VoiceOfMLReaderSecurity: {LIMITS: {chapterTotalBytes: number}}}} */ (self)).VoiceOfMLReaderSecurity.LIMITS.chapterTotalBytes;
const pause = () => new Promise(resolve => setTimeout(resolve, 0));
/** @param {() => boolean} current */
function assertCurrent(current) { if (!current()) throw aborted(); }
/** @param {AbortSignal} signal */
function assertActive(signal) { if (signal.aborted) throw aborted(); }
/** @param {import('../../../../typings/reader-pdf-worker-strict').Message} message @returns {message is SearchRequest} */
function isSearchRequest(message) {
  return ["search", "page", "prefetch"].includes(message.type);
}
/** @type {Configuration} */ let configuration;
/** @type {import('../../../../typings/reader-pdf-worker-strict').CompactBook | null} */ let book = null;
/** @type {Promise<import('../../../../typings/reader-pdf-worker-strict').CompactBook> | null} */ let pendingBook = null;
/** @type {AbortController | null} */ let controller = null;
/** @type {import('../../../../typings/reader-pdf-worker-strict').Session | null} */ let session = null;
let active = 0;
const partitionRequests = createPdfPartitionRequests();

/** @param {{url: string, bytes: number}} source @param {AbortSignal} signal */
async function fetchSearchBytes(source, signal) {
  const response = await fetch(source.url, { signal, credentials: "omit" });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  // The bounded reader enforces both the global limit and the exact declared size.
  return readPdfSearchBytes(/** @type {ReadableStream<Uint8Array>} */ (response.body), signal, source.bytes, limit);
}

async function loadBook() {
  const ready = [book, pendingBook].find(Boolean);
  if (ready) return ready;
  if ([!validPdfBookUrl(configuration.url, self.location.href),
      !Number.isSafeInteger(configuration.bytes), configuration.bytes < 1, configuration.bytes > limit,
      !/^[0-9a-f]{64}$/.test(configuration.sha256)].some(Boolean)) throw new Error("PDF_OCR_SOURCE_INVALID");
  const request = new AbortController();
  controller = request;
  const timer = setTimeout(() => request.abort(), 120000);
  pendingBook = (async () => {
    /** @type {Uint8Array<ArrayBuffer> | null} */
    let packed = await fetchSearchBytes(configuration, request.signal);
    const decoding = readVerifiedPdfSearchText(packed, configuration.sha256, request.signal, limit);
    packed = null;
    const decoded = JSON.parse(await decoding);
    assertActive(request.signal);
    const validated = validatePdfBookText(decoded, configuration.pageCount, configuration.sourceSha);
    // Search needs offsets and hit boxes, not the duplicate full page layout.
    // The validated array is deliberately updated in place during compaction.
    /** @type {{pages: import('../reader-pdf-book-compact.mjs').SearchPage[]}} */
    const compact = { pages: validated.pages };
    let deadline = performance.now() + 8;
    for (const [index, page] of compact.pages.entries()) {
      assertActive(request.signal);
      compact.pages[index] = compactPdfBookPage(page);
      if ([index % 16 === 15, performance.now() >= deadline].every(Boolean)) {
        await pause();
        deadline = performance.now() + 8;
      }
    }
    // Compaction preserves the validated box arrays while dropping other layout data.
    book = /** @type {import('../../../../typings/reader-pdf-worker-strict').CompactBook} */ (compact);
    self.postMessage({ bookReady: true });
    return book;
  })().finally(() => {
    clearTimeout(timer);
    pendingBook = null;
    controller = /** @type {AbortController | null} */ ([controller, null][Number(controller === request)]);
  });
  return pendingBook;
}

/** @param {PartitionReference} part @param {() => boolean} current
 * @param {Set<AbortController> | null} [owners] @param {Uint8Array<ArrayBuffer> | null} [prefetched] */
async function loadSearchPartition(part, current, owners = null, prefetched) {
  return partitionRequests.run(current, owners, async signal => {
    /** @type {Uint8Array<ArrayBuffer> | null} */
    let packed = prefetched || await fetchSearchBytes(part, signal);
    const decoding = readVerifiedPdfSearchText(packed, part.sha256, signal, limit);
    packed = null;
    const value = JSON.parse(await decoding);
    assertCurrent(current);
    assertActive(signal);
    return validatePdfSearchPartition(value, part, /** @type {Configuration & {sourceSha: string, generation: string}} */ (configuration));
  });
}

/** @param {string} query @param {() => boolean} current
 * @param {import('../../../../typings/reader-pdf-worker-strict').Progress} progress */
async function searchPartitions(query, current, progress) {
  validatePdfPartitionConfiguration(configuration, self.location.href, limit);
  const partitions = /** @type {PartitionReference[]} */ (configuration.partitions);
  /** @type {number[]} */ const counts = [];
  /** @type {FirstHits} */ const first = [];
  let total = 0, complete = false;
  /** @type {import('../../../../typings/reader-pdf-worker-strict').Retained | null} */ let retained = null;
  /** @param {number} number @param {SearchPartition} part @param {SearchIndex} local */
  const remember = (number, part, local) => {
    retained = null;
    // Preserve the per-query owner and avoid retaining oversized verified text.
    if (!canRetainPdfPartition(part)) return;
    // The index owns this SHA-256-verified immutable snapshot and checkpoints.
    // Reuse is scoped to this query; no unverified or oversized body is kept.
    retained = {number, part, local};
  };
  /** @param {FirstHits} results @param {SearchPartition} part @param {SearchIndex} local @param {number} relativeOffset */
  function appendPartitionHits(results, part, local, relativeOffset) {
    assertCurrent(current);
    let position = Math.max(0, relativeOffset);
    while ([position < local.total, results.length < 50].every(Boolean)) {
      const page = local.page(position);
      const hits = page.results.slice(position - page.offset, position - page.offset + 50 - results.length);
      results.push(...decoratePdfPartitionHits(hits, part.pages));
      position += hits.length;
    }
  }
  const index = {async page(requested = 0) {
    const offset = pdfPartitionPageOffset(requested, total);
    if (!offset) return {total, offset, pageSize: 50, results: first.slice(), complete};
    /** @type {FirstHits} */ const results = [];
    let skipped = 0;
    for (const [i, count] of counts.entries()) {
      if (results.length >= 50) break;
      assertCurrent(current);
      if (skipped + count <= offset) {skipped += count; continue;}
      let part, local;
      if (retained?.number === i) ({part, local} = retained);
      else {
        retained = null;
        const reference = partitions[i];
        if (!reference) throw new Error("PDF_V3_GENERATION_CHANGED");
        part = await loadSearchPartition(reference, current);
        local = await searchBookText(part, query, {current, yieldTask: pause});
        assertCurrent(current);
        if (local.total !== count) throw new Error("PDF_V3_GENERATION_CHANGED");
        remember(i, part, local);
      }
      appendPartitionHits(results, part, local, offset - skipped);
      skipped += count;
    }
    return {total, offset, pageSize: 50, results, complete};
  }};
  const owners = new Set();
  const connection = (/** @type {typeof self.navigator & {connection?: {saveData?: unknown, effectiveType?: unknown}}} */ (self.navigator))?.connection;
  /** @param {PartitionReference | undefined} next */
  function prefetchPartition(next) {
    if (!next || !canPrefetchPdfPartition(connection, next.bytes)) return null;
    // Only compressed future bytes are retained. Each of the (at most
    // two) overlapping future transfers is capped independently.
    return partitionRequests.run(current, owners, signal => fetchSearchBytes(next, signal))
      .then(packed => ({packed}), error => ({error}));
  }
  /** @type {Promise<import('../../../../typings/reader-pdf-worker-strict').PrefetchOutcome> | null} */ let pending = null;
  try {
    for (const [position, part] of partitions.entries()) {
      assertCurrent(current);
      const ahead = pending;
      pending = null;
      const valuePromise = ahead ? ahead.then(outcome => {
        if ("error" in outcome) throw outcome.error;
        return loadSearchPartition(part, current, owners, outcome.packed);
      }) : loadSearchPartition(part, current, owners);
      // Own failures immediately, including if starting lookahead throws.
      const valueOutcome = valuePromise.then(value => ({value}), error => ({error}));
      pending = prefetchPartition(partitions[position + 1]);
      const outcome = await valueOutcome;
      if ("error" in outcome) throw outcome.error;
      const value = outcome.value;
      assertCurrent(current);
      // Commit counts and progress strictly in manifest order; never publish a
      // later successful partition past a failed or unverified predecessor.
      const local = await searchBookText(value, query, {current, yieldTask: pause});
      assertCurrent(current);
      counts.push(local.total);
      total += local.total;
      if (first.length < 50) first.push(...decoratePdfPartitionHits(local.page(0).results.slice(0, 50 - first.length), value.pages));
      await progress(index, part.end, configuration.pageCount);
      await pause();
    }
    complete = true;
    return index;
  } catch (error) {
    // A replacement search can start before this catch resumes; abort only
    // this search's lookahead, never another search or a result-page request.
    for (const request of owners) request.abort();
    throw error;
  }
}

/** @param {SearchRequest} data @param {() => boolean} current @param {unknown} error */
function reportRequestFailure(data, current, error) {
  if ([current(), data.type === "search"].every(Boolean)) session = null;
  // Preserve property access for thrown values, including non-Error rejections.
  const detail = /** @type {{name?: string, message?: string}} */ (error);
  if (current()) self.postMessage({ id: data.id, error:
    /** @type {() => string | undefined} */ ([() => detail.message, () => "全文搜索已取消或加载超时，请重试"][Number(detail.name === "AbortError")])() });
}

/** @param {Extract<SearchRequest, {type: 'search'}>} data @param {() => boolean} current */
async function handleSearchRequest(data, current) {
  try {
    partitionRequests.abort();
    session = null;
    // Drain both search and result-page requests from the old session before
    // starting another load, including a switch to the legacy book path.
    await partitionRequests.wait();
    if (!current()) return;
    const queryValue = data.query;
    const query = String(["", queryValue][Number(!!queryValue)]).trim();
    if ([!query, query.length > 2048].some(Boolean)) throw new Error("请输入 1–2048 个字符");
    const pending = [pendingBook, null][Number(!!pendingBook)];
    if ([controller?.signal.aborted, !!pending].every(Boolean)) await /** @type {Promise<unknown>} */ (pending).catch(() => {});
    /** @param {Index} partial @param {number} scanned @param {number} pages */
    const progress = async (partial, scanned, pages) => {
      const page = await partial.page(0);
      if (!current()) return;
      session = { id: data.id, index: partial };
      self.postMessage({ id: data.id, session: session.id, progress: true,
        scanned, pages, ...page });
    };
    const index = configuration.partitions
      ? await searchPartitions(query, current, progress)
      : await searchBookText(await loadBook(), query, {current, yieldTask: pause, progress});
    if (!current()) return;
    session = { id: data.id, index };
    self.postMessage({ id: data.id, session: session.id, ...await index.page(0) });
  } catch (error) {
    reportRequestFailure(data, current, error);
  }
}

/** @param {Exclude<SearchRequest, {type: 'search'}>} data @param {() => boolean} current */
async function handleSessionRequest(data, current) {
  try {
    if (data.type === "prefetch") {
      if (configuration.partitions) validatePdfPartitionConfiguration(configuration, self.location.href, limit);
      else await loadBook();
      // Keep the search index (and its methods) inside the Worker. Only its
      // cloneable identity is needed to preserve pagination after prefetch.
      if (current()) self.postMessage({ id: data.id, session: session ? session.id : null, ready: true });
    } else {
      if (!session || data.session !== session.id) throw aborted();
      const owner = session, page = await owner.index.page(data.offset);
      if ([current(), session === owner].every(Boolean)) self.postMessage({ id: data.id, session: owner.id, ...page });
    }
  } catch (error) {
    reportRequestFailure(data, current, error);
  }
}

self.onmessage = async event => {
  // Messages come from the paired PDF search client; keep the existing protocol behavior.
  /** @type {Message} */
  const data = event.data;
  if (data.type === "init") { configuration = data.configuration; return; }
  if (data.type === "cancel") {
    active++;
    session = null;
    controller?.abort();
    partitionRequests.abort();
    return;
  }
  if (!isSearchRequest(data)) return;
  const isSearch = data.type === "search";
  const token = /** @type {() => number} */ ([() => active, () => ++active][Number(isSearch)])();
  const current = () => token === active;
  if (data.type === "search") await handleSearchRequest(data, current);
  else await handleSessionRequest(data, current);
};
