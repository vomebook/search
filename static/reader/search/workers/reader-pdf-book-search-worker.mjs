// @ts-check
import { aborted } from "../reader-search-abort.mjs";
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
/** @typedef {import('../../../../typings/reader-pdf-worker-strict').Session} Session */
/** @typedef {import('../reader-pdf-partition-config.mjs').PartitionReference} PartitionReference */
const limit = (/** @type {typeof self & {VoiceOfMLReaderSecurity: {LIMITS: {chapterTotalBytes: number}}}} */ (self)).VoiceOfMLReaderSecurity.LIMITS.chapterTotalBytes;
const pause = () => new Promise(resolve => setTimeout(resolve, 0));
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
  if (book) return book;
  if (pendingBook) return pendingBook;
  if (!validPdfBookUrl(configuration.url, self.location.href) ||
      !Number.isSafeInteger(configuration.bytes) || configuration.bytes < 1 || configuration.bytes > limit ||
      !/^[0-9a-f]{64}$/.test(configuration.sha256)) throw new Error("PDF_OCR_SOURCE_INVALID");
  const request = new AbortController();
  controller = request;
  const timer = setTimeout(() => request.abort(), 120000);
  pendingBook = (async () => {
    /** @type {Uint8Array<ArrayBuffer> | null} */
    let packed = await fetchSearchBytes(configuration, request.signal);
    const decoding = readVerifiedPdfSearchText(packed, configuration.sha256, request.signal, limit);
    packed = null;
    const decoded = JSON.parse(await decoding);
    if (request.signal.aborted) throw aborted();
    const validated = validatePdfBookText(decoded, configuration.pageCount, configuration.sourceSha);
    // Search needs offsets and hit boxes, not the duplicate full page layout.
    // The validated array is deliberately updated in place during compaction.
    /** @type {{pages: import('../reader-pdf-book-compact.mjs').SearchPage[]}} */
    const compact = { pages: validated.pages };
    let deadline = performance.now() + 8;
    for (const [index, page] of compact.pages.entries()) {
      if (request.signal.aborted) throw aborted();
      compact.pages[index] = compactPdfBookPage(page);
      if (index % 16 === 15 && performance.now() >= deadline) {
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
    if (controller === request) controller = null;
  });
  return pendingBook;
}

/** @param {PartitionReference} part @param {() => boolean} current
 * @param {Set<AbortController> | null} [owners] @param {Uint8Array<ArrayBuffer> | null} [prefetched] */
async function loadSearchPartition(part, current, owners = null, prefetched = null) {
  return partitionRequests.run(current, owners, async signal => {
    /** @type {Uint8Array<ArrayBuffer> | null} */
    let packed = prefetched || await fetchSearchBytes(part, signal);
    const decoding = readVerifiedPdfSearchText(packed, part.sha256, signal, limit);
    packed = null;
    const value = JSON.parse(await decoding);
    if (!current() || signal.aborted) throw aborted();
    return validatePdfSearchPartition(value, part, /** @type {Configuration & {sourceSha: string, generation: string}} */ (configuration));
  });
}

/** @param {string} query @param {() => boolean} current
 * @param {import('../../../../typings/reader-pdf-worker-strict').Progress} progress */
async function searchPartitions(query, current, progress) {
  validatePdfPartitionConfiguration(configuration, self.location.href, limit);
  const partitions = /** @type {PartitionReference[]} */ (configuration.partitions);
  /** @type {number[]} */ const counts = [];
  /** @type {import('../../../../typings/reader-pdf-worker-strict').FirstHits} */ const first = [];
  let total = 0, complete = false;
  /** @type {import('../../../../typings/reader-pdf-worker-strict').Retained | null} */ let retained = null;
  /** @param {number} number @param {import('../reader-pdf-partition-shape.mjs').SearchPartition} part
   * @param {import('../../../../typings/reader-book-text-strict').SearchIndex} local @param {number} count */
  const remember = (number, part, local, count) => {
    if (!current()) throw aborted();
    if (local.total !== count) throw new Error("PDF_V3_GENERATION_CHANGED");
    retained = null;
    // Preserve the per-query owner and avoid retaining oversized verified text.
    if (!canRetainPdfPartition(part)) return;
    // The index owns this SHA-256-verified immutable snapshot and checkpoints.
    // Reuse is scoped to this query; no unverified or oversized body is kept.
    retained = {number, part, local};
  };
  /** @param {import('../../../../typings/reader-book-text-strict').SearchIndex} local
   * @param {import('../reader-pdf-partition-shape.mjs').SearchPartition} part
   * @param {number} position @param {import('../../../../typings/reader-pdf-worker-strict').FirstHits} results
   * @param {typeof decoratePdfPartitionHits} decorate */
  function appendPartitionPageHits(local, part, position, results, decorate) {
    while (position < local.total && results.length < 50) {
      const page = local.page(position);
      /** @type {import('../../../../typings/reader-book-text-strict').Hit[]} */
      const hits = page.results.slice(position - page.offset, position - page.offset + 50 - results.length);
      results.push(...decorate(hits, part.pages));
      position += hits.length;
    }
  }
  const index = {async page(requested = 0) {
    const offset = pdfPartitionPageOffset(requested, total);
    if (!offset) return {total, offset, pageSize: 50, results: first.slice(), complete};
    /** @type {import('../../../../typings/reader-pdf-worker-strict').FirstHits} */ const results = [];
    let skipped = 0;
    for (const [i, count] of counts.entries()) {
      if (results.length >= 50) break;
      if (!current()) throw aborted();
      if (skipped + count <= offset) {skipped += count; continue;}
      let part, local;
      if (retained?.number === i) ({part, local} = retained);
      else {
        retained = null;
        const reference = partitions[i];
        if (!reference) throw new Error("PDF_V3_GENERATION_CHANGED");
        part = await loadSearchPartition(reference, current);
        local = await searchBookText(part, query, {current, yieldTask: pause});
        remember(i, part, local, count);
      }
      if (!current()) throw aborted();
      appendPartitionPageHits(local, part, Math.max(0, offset - skipped), results, decoratePdfPartitionHits);
      skipped += count;
    }
    return {total, offset, pageSize: 50, results, complete};
  }};
  const owners = new Set();
  const connection = (/** @type {typeof self.navigator & {connection?: {saveData?: unknown, effectiveType?: unknown}}} */ (self.navigator))?.connection;
  /** @type {Promise<import('../../../../typings/reader-pdf-worker-strict').PrefetchOutcome> | null} */ let pending = null;
  /** @param {PartitionReference | undefined} next @param {typeof canPrefetchPdfPartition} canPrefetch
   * @param {typeof partitionRequests.run} run @param {typeof fetchSearchBytes} fetchBytes
   * @param {typeof current} isCurrent @param {Set<AbortController>} requestOwners
   * @param {Parameters<typeof canPrefetchPdfPartition>[0]} network */
  function prefetchNextPartition(next, canPrefetch, run, fetchBytes, isCurrent, requestOwners, network) {
    if (next && canPrefetch(network, next.bytes)) {
      // Only compressed future bytes are retained. Each of the (at most
      // two) overlapping future transfers is capped independently.
      return run(isCurrent, requestOwners, signal => fetchBytes(next, signal))
        .then(packed => ({packed}), error => ({error}));
    }
    return null;
  }
  try {
    for (const [position, part] of partitions.entries()) {
      if (!current()) throw aborted();
      const ahead = pending;
      pending = null;
      const valuePromise = ahead ? ahead.then(outcome => {
        if ("error" in outcome) throw outcome.error;
        return loadSearchPartition(part, current, owners, outcome.packed);
      }) : loadSearchPartition(part, current, owners);
      // Own failures immediately, including if starting lookahead throws.
      const valueOutcome = valuePromise.then(value => ({value}), error => ({error}));
      pending = prefetchNextPartition(partitions[position + 1], canPrefetchPdfPartition,
        partitionRequests.run, fetchSearchBytes, current, owners, connection);
      const outcome = await valueOutcome;
      if ("error" in outcome) throw outcome.error;
      const value = outcome.value;
      if (!current()) throw aborted();
      // Commit counts and progress strictly in manifest order; never publish a
      // later successful partition past a failed or unverified predecessor.
      const local = await searchBookText(value, query, {current, yieldTask: pause});
      if (!current()) throw aborted();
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

/** @param {Extract<Message, {type: 'search'}>} data @param {() => boolean} current
 * @param {{abortRequests: () => void, waitRequests: () => Promise<void>,
 * getController: () => AbortController | null,
 * getPendingBook: () => Promise<import('../../../../typings/reader-pdf-worker-strict').CompactBook> | null,
 * getConfiguration: () => Configuration,
 * loadBook: typeof loadBook, searchBookText: typeof searchBookText,
 * searchPartitions: typeof searchPartitions, pause: typeof pause,
 * setSession: (value: Session | null) => void, postMessage: typeof self.postMessage}} runtime */
async function handleSearchMessage(data, current, runtime) {
  runtime.abortRequests();
  runtime.setSession(null);
  // Drain both search and result-page requests from the old session before
  // starting another load, including a switch to the legacy book path.
  await runtime.waitRequests();
  if (!current()) return;
  const query = String(data.query || "").trim();
  if (!query || query.length > 2048) throw new Error("请输入 1–2048 个字符");
  const request = runtime.getController(), pending = runtime.getPendingBook();
  if (request?.signal.aborted && pending) await pending.catch(() => {});
  /** @param {Index} partial @param {number} scanned @param {number} pages */
  const progress = async (partial, scanned, pages) => {
    const page = await partial.page(0);
    if (!current()) return;
    runtime.setSession({ id: data.id, index: partial });
    runtime.postMessage({ id: data.id, session: data.id, progress: true,
      scanned, pages, ...page });
  };
  const configuration = runtime.getConfiguration();
  const index = configuration.partitions
    ? await runtime.searchPartitions(query, current, progress)
    : await runtime.searchBookText(await runtime.loadBook(), query, {current, yieldTask: runtime.pause, progress});
  if (!current()) return;
  runtime.setSession({ id: data.id, index });
  runtime.postMessage({ id: data.id, session: data.id, ...await index.page(0) });
}

/** @param {Extract<Message, {type: 'prefetch'}>} data @param {() => boolean} current
 * @param {{configuration: Configuration, location: string, limit: number,
 * validate: typeof validatePdfPartitionConfiguration, loadBook: typeof loadBook,
 * sessionId: () => number | null, postMessage: typeof self.postMessage}} runtime */
async function handlePrefetchMessage(data, current, runtime) {
  if (runtime.configuration.partitions)
    runtime.validate(runtime.configuration, runtime.location, runtime.limit);
  else await runtime.loadBook();
  // Keep the search index (and its methods) inside the Worker. Only its
  // cloneable identity is needed to preserve pagination after prefetch.
  if (current()) runtime.postMessage({ id: data.id, session: runtime.sessionId(), ready: true });
}

/** @param {Extract<Message, {type: 'page'}>} data @param {() => boolean} current
 * @param {{getSession: () => Session | null, aborted: typeof aborted,
 * postMessage: typeof self.postMessage}} runtime */
async function handlePageMessage(data, current, runtime) {
  const owner = runtime.getSession();
  if (!owner || data.session !== owner.id) throw runtime.aborted();
  const page = await owner.index.page(data.offset);
  if (current() && runtime.getSession() === owner)
    runtime.postMessage({ id: data.id, session: owner.id, ...page });
}

/** @param {Extract<Message, {id: number}>} data @param {() => boolean} current @param {unknown} error
 * @param {{clearSession: () => void, postMessage: typeof self.postMessage}} runtime */
function reportSearchMessageError(data, current, error, runtime) {
  if (current() && data.type === "search") runtime.clearSession();
  // Preserve property access for thrown values, including non-Error rejections.
  const detail = /** @type {{name?: string, message?: string}} */ (error);
  if (current()) runtime.postMessage({ id: data.id, error: detail.name === "AbortError"
    ? "全文搜索已取消或加载超时，请重试" : detail.message });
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
  if (data.type !== "search" && data.type !== "page" && data.type !== "prefetch") return;
  const token = data.type === "search" ? ++active : active;
  const current = () => token === active;
  try {
    if (data.type === "search") await handleSearchMessage(data, current, {
      abortRequests: () => partitionRequests.abort(),
      waitRequests: () => partitionRequests.wait(),
      getController: () => controller,
      getPendingBook: () => pendingBook,
      getConfiguration: () => configuration, loadBook, searchBookText, searchPartitions, pause,
      setSession: value => { session = value; },
      postMessage: message => self.postMessage(message),
    });
    else if (data.type === "prefetch") await handlePrefetchMessage(data, current, {
      configuration, location: self.location.href, limit,
      validate: validatePdfPartitionConfiguration, loadBook,
      sessionId: () => session?.id ?? null,
      postMessage: message => self.postMessage(message),
    });
    else await handlePageMessage(data, current, {
      getSession: () => session, aborted,
      postMessage: message => self.postMessage(message),
    });
  } catch (error) {
    reportSearchMessageError(data, current, error, {
      clearSession: () => { session = null; },
      postMessage: message => self.postMessage(message),
    });
  }
};
