#!/usr/bin/env node
/**
 * Optional offline Pages search compute benchmark. No files are downloaded or
 * written. Supply a materialized generation and pin its expected identity:
 *
 * node scripts/benchmarks/benchmark_local_search.mjs --data-dir /path/to/data \
 *   --generation <64-hex-generation> [--iterations 7] [--warmup 1]
 *
 * For fuzzy miss workloads and index build metrics, pass --workload fuzzy
 * and run Node with --expose-gc (before the script path). Compare reports
 * on the same pinned corpus, checking every query's total and full ID hash.
 *
 * O_NONBLOCK and O_NOFOLLOW are required; platforms without them fail closed.
 * Directory path components (including --data-dir) may be symlinks; the two
 * input files themselves must not be. This is not a parent-directory sandbox.
 * The benchmark accepts only a single gzip member with FLG=0, the subset emitted
 * by the generation's gzip.compress. It can reject historical inputs accepted
 * by the production selector; it does not change that selector's policy.
 *
 * Timings are direct searchLocal calls in one Node VM, not Worker message
 * dispatch, cooperative preparation, a browser, or end-to-end latency. The
 * first observation is separately reported; later calls reuse process state.
 * VM-only hit and miss counters verify the measured paths, adding a small
 * overhead to both. Full-order checks detect instability, not a consistently
 * incorrect order.
 */
import {createHash} from "node:crypto";
import {constants, fstatSync, openSync, closeSync, readFileSync, readSync} from "node:fs";
import os from "node:os";
import path from "node:path";
import {performance} from "node:perf_hooks";
import {fileURLToPath} from "node:url";
import vm from "node:vm";
import * as zlib from "node:zlib";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const workerPath = path.join(root, "static/search/index-worker.js");
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const HEX = /^[a-f0-9]{64}$/;
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_COMPRESSED_BYTES = 32 * 1024 * 1024;
const MAX_EXPANDED_BYTES = 256 * 1024 * 1024;
const PAGE_SIZE = 500;
const queries = [
  {q: "手机", exact: true}, {q: "手机", exact: true, sort: "name"},
  {q: "手"}, {q: "手机"}, {q: "文化革命", exact: true},
  {q: "社会主义"}, {q: "马克思 资本论"}, {q: "手机.txt", exact: true},
  {q: "马克思*.pdf", exact: true}, {q: "?*.pdf", exact: true},
  {q: "*.pdf", exact: true}, {q: "不存在", exact: true},
];
const fuzzyQueries = [
  {q: "marxim"}, {q: "marxim", searchFolders: false}, {q: "socialsim"},
  {q: "revolutionarry"}, {q: "xqz"}, {q: "中机"}, {q: "中机", searchFolders: false},
  {q: "marxim socialsim", repos: ["VoiceOfML/Marxists-Library"]},
  {q: "手机"}, {q: "手机", exact: true}, {q: "马克思*.pdf", exact: true},
];
const usage = "usage: node scripts/benchmarks/benchmark_local_search.mjs --data-dir DIR --generation SHA256 [--iterations 1..100] [--warmup 0..10] [--workload mixed|fuzzy (fuzzy requires node --expose-gc)]";
const pathPolicy = "Directory components, including --data-dir, may be symlinks; the manifest and corpus files must not be symlinks. O_NONBLOCK and O_NOFOLLOW are required; this is not a parent-directory sandbox.";
const gzipPolicy = "Benchmark-only gzip subset: exactly one DEFLATE gzip member with FLG=0 (as emitted by gzip.compress), no trailing bytes or padding, valid CRC32 and ISIZE; compressed <= 32 MiB and expanded <= 256 MiB. This conservative subset may reject historical inputs accepted by the production selector; it does not change production. Requires Node zlib inflateRawSync info/bytesWritten and crc32 (Node 22.15+ or 23.6+).";

function parseOption(args, index, options, names) {
  const name = args[index];
  if (!names.has(name) || Object.hasOwn(options, name) || !args[index + 1] || args[index + 1].startsWith("--"))
    throw new Error(usage);
  options[name] = args[index + 1];
  return index + 2;
}

function integerOption(options, name, fallback, min, max) {
  const raw = options[name] ?? String(fallback);
  if (!/^(0|[1-9][0-9]*)$/.test(raw)) throw new Error(`${name} must be an integer from ${min} to ${max}`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max)
    throw new Error(`${name} must be an integer from ${min} to ${max}`);
  return value;
}

function parseWorkload(options) {
  const workload = options["--workload"] ?? "mixed";
  if (workload !== "mixed" && workload !== "fuzzy") throw new Error(usage);
  if (workload === "fuzzy" && typeof globalThis.gc !== "function")
    throw new Error("fuzzy workload requires node --expose-gc");
  return workload;
}

function parseArgs(args) {
  const options = {};
  const names = new Set(["--data-dir", "--generation", "--iterations", "--warmup", "--workload"]);
  for (let i = 0; i < args.length;) i = parseOption(args, i, options, names);
  if (!options["--data-dir"]?.trim() || !HEX.test(options["--generation"] || "")) throw new Error(usage);
  const workload = parseWorkload(options);
  return {dataDir: path.resolve(options["--data-dir"]), generation: options["--generation"], workload,
    iterations: integerOption(options, "--iterations", 7, 1, 100),
    warmup: integerOption(options, "--warmup", 1, 0, 10)};
}

// Same identity canonicalization and excluded publication fields as the
// generation materializer. The caller's pin, not the manifest alone, selects
// the generation; this does not authenticate a production pointer.
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object")
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  return JSON.stringify(value);
}

function readBounded(file, max) {
  // A blocking open can hang on a FIFO before fstat can reject it. Do not
  // silently fall back to unsafe flags if this platform lacks either one.
  if (!constants.O_NONBLOCK || !constants.O_NOFOLLOW)
    throw new Error("safe snapshot open requires O_NONBLOCK and O_NOFOLLOW support");
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size < 1 || stat.size > max) throw new Error(`invalid file size or type: ${file}`);
    const bytes = Buffer.allocUnsafe(stat.size + 1);
    let size = 0, count;
    while (size < bytes.length && (count = readSync(fd, bytes, size, bytes.length - size, null)) > 0) size += count;
    if (size !== stat.size) throw new Error(`file changed while reading: ${file}`);
    return bytes.subarray(0, size);
  } finally { closeSync(fd); }
}

function validMember(item, limit) {
  return item && typeof item === "object" && !Array.isArray(item) && typeof item.sha256 === "string" && HEX.test(item.sha256) &&
    Number.isSafeInteger(item.bytes) && item.bytes > 0 && item.bytes <= limit;
}

function inflateOptions() {
  if (typeof zlib.crc32 !== "function") throw new Error("Node zlib crc32 support is required");
  const options = {info: true, finishFlush: zlib.constants.Z_FINISH};
  const probe = zlib.inflateRawSync(Buffer.from([0x03, 0x00, 0x1f, 0x8b]), {...options, maxOutputLength: 1});
  let rejectsTruncated = false, enforcesOutputLimit = false;
  try { zlib.inflateRawSync(Buffer.from([0x03]), {...options, maxOutputLength: 1}); }
  catch (error) { rejectsTruncated = error.code === "Z_BUF_ERROR"; }
  // Raw DEFLATE for "AA" cannot fit in a one-byte output bound.
  try { zlib.inflateRawSync(Buffer.from([0x73, 0x74, 0x04, 0x00]), {...options, maxOutputLength: 1}); }
  catch (error) { enforcesOutputLimit = error.code === "ERR_BUFFER_TOO_LARGE"; }
  if (!rejectsTruncated || !enforcesOutputLimit || probe.buffer?.length !== 0 || probe.engine?.bytesWritten !== 2)
    throw new Error("Node zlib cannot reliably identify the end of a DEFLATE stream or enforce its output bound");
  return options;
}

function checkedGzipHeader(compressed) {
  if (compressed.length < 20 || compressed[0] !== 0x1f || compressed[1] !== 0x8b ||
      compressed[2] !== 8 || compressed[3] !== 0)
    throw new Error("unsupported or truncated gzip header (single member, FLG=0 required)");
}

function inflateSingleMember(compressed) {
  // RFC 1952 fixed header. No optional fields: gzip.compress emits FLG=0.
  checkedGzipHeader(compressed);
  const options = inflateOptions();
  // Raw inflate stops after one DEFLATE stream even when followed by another
  // gzip member. Its output bound is independent of the untrusted ISIZE.
  const result = zlib.inflateRawSync(compressed.subarray(10), {...options, maxOutputLength: MAX_EXPANDED_BYTES});
  const consumed = result.engine?.bytesWritten;
  if (!Number.isSafeInteger(consumed) || consumed < 1 || 10 + consumed + 8 !== compressed.length)
    throw new Error("gzip must contain exactly one member with no trailing bytes");
  const raw = result.buffer;
  const trailer = 10 + consumed;
  if (compressed.readUInt32LE(trailer) !== zlib.crc32(raw)) throw new Error("gzip CRC32 mismatch");
  if (compressed.readUInt32LE(trailer + 4) !== raw.length) throw new Error("gzip ISIZE mismatch");
  return raw;
}

function readGenerationManifest(dataDir) {
  const bytes = readBounded(path.join(dataDir, "generation-manifest.json"), MAX_MANIFEST_BYTES);
  const manifest = JSON.parse(new TextDecoder("utf-8", {fatal: true}).decode(bytes));
  return {bytes, manifest};
}

function validateGenerationIdentity(manifest, generation) {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest) || manifest.version !== 1 ||
      manifest.kind !== "search-snapshot-local" || manifest.generation !== generation ||
      manifest.object_layout !== "objects/sha256/<first-two>/<sha256>")
    throw new Error("invalid or unexpected generation manifest");
  const {generation: _generation, remote_writes: _writes, publication_ready: _ready,
    object_layout: _layout, objects: _objects, additional_checks: _checks, ...identity} = manifest;
  if (hash(Buffer.from(canonical(identity) + "\n")) !== generation) throw new Error("generation identity mismatch");
}

function validateGenerationMemberPair(member, object) {
  if (!validMember(member, MAX_COMPRESSED_BYTES) || !validMember(object, MAX_COMPRESSED_BYTES) ||
      member.sha256 !== object.sha256 || member.bytes !== object.bytes ||
      object.object !== `objects/sha256/${member.sha256.slice(0, 2)}/${member.sha256}`)
    throw new Error("invalid Pages corpus manifest member");
}

function generationMember(manifest) {
  const member = manifest.files?.pages?.["search_data.json.gz"];
  const object = manifest.objects?.pages?.["search_data.json.gz"];
  validateGenerationMemberPair(member, object);
  if (!validMember(manifest.source_payload, Number.MAX_SAFE_INTEGER) ||
      !Number.isSafeInteger(manifest.record_count) || manifest.record_count < 1)
    throw new Error("invalid corpus identity or record count");
  return member;
}

function readGenerationCorpus(dataDir, member) {
  const compressed = readBounded(path.join(dataDir, "search_data.json.gz"), MAX_COMPRESSED_BYTES);
  if (compressed.length !== member.bytes || hash(compressed) !== member.sha256)
    throw new Error("Pages corpus gzip size or SHA-256 mismatch");
  return {compressed, raw: inflateSingleMember(compressed)};
}

function decodeGenerationCorpus(raw, recordCount) {
  // The generation pins source metadata and the Pages gzip separately; JSON serialization can change.
  const parseStart = performance.now();
  const data = JSON.parse(new TextDecoder("utf-8", {fatal: true}).decode(raw));
  const parseMs = performance.now() - parseStart;
  if (!data || data.v !== 2 || !Array.isArray(data.rp) || !Array.isArray(data.fd) || !Array.isArray(data.rc) ||
      data.rc.length !== recordCount) throw new Error("compact-v2 corpus or record count mismatch");
  return {data, parseMs};
}

function loadGeneration(dataDir, generation) {
  const {bytes: manifestBytes, manifest} = readGenerationManifest(dataDir);
  validateGenerationIdentity(manifest, generation);
  const member = generationMember(manifest);
  const {compressed, raw} = readGenerationCorpus(dataDir, member);
  const {data, parseMs} = decodeGenerationCorpus(raw, manifest.record_count);
  return {data, parseMs, manifestSha256: hash(manifestBytes), gzipSha256: member.sha256, gzipBytes: compressed.length,
    sourceSha256: manifest.source_payload.sha256, sourceBytes: manifest.source_payload.bytes,
    expandedSha256: hash(raw), expandedBytes: raw.length, count: data.rc.length};
}

function measure(fn) {
  const start = performance.now();
  const value = fn();
  return {value, ms: performance.now() - start};
}
function distribution(times) {
  const sorted = times.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return {median_ms: sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2,
    min_ms: sorted[0], max_ms: sorted[sorted.length - 1]};
}
function digest(ids) { return hash(Buffer.from(JSON.stringify(ids), "utf8")); }

function measureIndex(context) {
  // Measure on an installed corpus before any query, with no timers. Post-GC
  // process memory differences approximate retained index cost, not peak usage.
  function memory() {
    globalThis.gc();
    const {heapUsed, arrayBuffers} = process.memoryUsage();
    return {heap_bytes: heapUsed, array_buffer_bytes: arrayBuffers};
  }
  const before = memory();
  const build = measure(() => context.buildFulltext());
  const after = memory();
  const lengths = vm.runInContext(`(() => {
    if (!wordIndex || !wordIndexFilesOnly || fulltextBuild !== null) throw new Error("index not fully published");
    const histogram = index => {
      const counts = {};
      for (const word of Object.keys(index)) counts[word.length] = (counts[word.length] || 0) + 1;
      return counts;
    };
    return {all: histogram(wordIndex), files_only: histogram(wordIndexFilesOnly)};
  })()`, context);
  return {build_ms: build.ms, memory_before: before, memory_after: after, length_histograms: lengths};
}

function measureUncachedOrder(params, corpusCount, context, controls, indexedBefore) {
  const request = {...params, page: 1, pageSize: PAGE_SIZE};
  const misses = context.__benchmarkSearchCacheMisses, hits = context.__benchmarkSearchCacheHits;
  const uncached = measure(() => context.searchLocal(request));
  if (context.__benchmarkSearchCacheMisses !== misses + 1 || context.__benchmarkSearchCacheHits !== hits)
    throw new Error(`uncached order path not observed: ${JSON.stringify(params)}`);
  const indexedAfter = controls.indexed();
  const order = controls.order(request);
  if (!Array.isArray(order)) throw new Error("missing cached search order");
  const orderedIds = Array.from(controls.ids(order));
  if (orderedIds.length > corpusCount || orderedIds.some(id => typeof id !== "string") ||
      uncached.value.total !== orderedIds.length || uncached.value.page !== 1 || uncached.value.pageSize !== PAGE_SIZE ||
      JSON.stringify(uncached.value.ids) !== JSON.stringify(orderedIds.slice(0, PAGE_SIZE)))
    throw new Error(`uncached order/page mismatch: ${JSON.stringify(params)}`);
  return {request, order, orderedIds, uncached, uncachedHash: digest(orderedIds), indexedBefore, indexedAfter};
}

function assertCachedOrderHit(context, controls, request, order, misses, previousHits, params) {
  if (context.__benchmarkSearchCacheHits !== previousHits + 1 ||
            context.__benchmarkSearchCacheMisses !== misses || controls.order(request) !== order)
    throw new Error(`cached order not reused: ${JSON.stringify(params)}`);
}

function measureCachedOrder(params, context, controls, request, order, orderedIds, uncachedHash) {
  const misses = context.__benchmarkSearchCacheMisses;
  const hitsBefore = context.__benchmarkSearchCacheHits;
  const cached = measure(() => context.searchLocal(request));
  assertCachedOrderHit(context, controls, request, order, misses, hitsBefore, params);
  const pagedIds = [];
  const pages = Math.max(1, Math.ceil(orderedIds.length / PAGE_SIZE));
  for (let page = 1; page <= pages; page++) {
    let result = cached.value;
    if (page > 1) {
      const pageHits = context.__benchmarkSearchCacheHits;
      result = context.searchLocal({...request, page});
      assertCachedOrderHit(context, controls, request, order, misses, pageHits, params);
    }
    const size = Math.min(PAGE_SIZE, orderedIds.length - pagedIds.length);
    if (result.total !== orderedIds.length || result.page !== page || result.pageSize !== PAGE_SIZE ||
        !Array.isArray(result.ids) || result.ids.length !== size || result.ids.some(id => typeof id !== "string"))
      throw new Error(`cached pagination mismatch: ${JSON.stringify(params)}, page ${page}`);
    pagedIds.push(...result.ids);
  }
  const cachedHash = digest(pagedIds);
  if (cachedHash !== uncachedHash) throw new Error(`cached full-order mismatch: ${JSON.stringify(params)}`);
  return {cached, cachedHash};
}

function benchmark(options, corpus, source) {
  // Instrument the exact hit return and miss branch. Fail closed if the
  // Worker's dispatch changes rather than silently reporting unverified paths.
  const boundary = `  if (ordered) {
    searchOrderCache.delete(cacheKey);
    searchOrderCache.set(cacheKey, ordered);
    return pageResult(ordered, params);
  }
  let filtered;`;
  if (source.split(boundary).length !== 2) throw new Error("cannot instrument search order cache miss path");
  const instrumentedBoundary = boundary
    .replace("    return pageResult(ordered, params);",
      "    globalThis.__benchmarkSearchCacheHits++;\n    return pageResult(ordered, params);")
    .replace("  let filtered;", "  globalThis.__benchmarkSearchCacheMisses++;\n  let filtered;");
  const instrumented = source.replace(boundary, instrumentedBoundary);
  const context = {self: {addEventListener() {}, postMessage() {}},
    __benchmarkSearchCacheHits: 0, __benchmarkSearchCacheMisses: 0};
  vm.createContext(context);
  context.importScripts = url => {
    if (!["./worker/domain/text.js", "./worker/domain/intersection.js"].includes(url)) throw new Error("Unexpected worker import: " + url);
    vm.runInContext(readFileSync(path.join(root, "static/search", url.slice(2)), "utf8"), context, {filename: url});
  };
  vm.runInContext(instrumented, context, {filename: "static/search/index-worker.js"});
  context.payload = corpus.data;
  const install = measure(() => vm.runInContext("replaceCorpus(decodeSearchPayload(payload))", context));
  if (install.value.count !== corpus.count) throw new Error("installed record count mismatch");
  delete context.payload;
  const index = options.workload === "fuzzy" ? measureIndex(context) : null;
  // The order cache contains record indices. Capture it immediately after the
  // uncached call, before requesting cached pages, and hash every stable ID.
  const controls = vm.runInContext(`({
    clear: () => searchOrderCache.clear(),
    indexed: () => wordIndex !== null,
    order: params => searchOrderCache.get(searchOrderKey(params)),
    ids: order => order.map(index => recordIds[index]),
    countFuzzyChecks: run => {
      const original = couldBeFuzzy;
      let checks = 0;
      couldBeFuzzy = (token, word, budget) => {
        checks++;
        return original(token, word, budget);
      };
      try { run(); } finally { couldBeFuzzy = original; }
      return checks;
    }
  })`, context);
  const results = [];
  for (const params of index ? fuzzyQueries : queries) {
    let expected = null;
    const uncachedTimes = [], cachedTimes = [];
    const sample = () => {
      controls.clear();
      const indexedBefore = controls.indexed();
      const uncached = measureUncachedOrder(params, corpus.count, context, controls, indexedBefore);
      if (expected && (expected.total !== uncached.orderedIds.length || expected.hash !== uncached.uncachedHash))
        throw new Error(`unstable uncached order: ${JSON.stringify(params)}`);
      expected = {total: uncached.orderedIds.length, hash: uncached.uncachedHash};
      const {cached, cachedHash} = measureCachedOrder(params, context, controls, uncached.request,
        uncached.order, uncached.orderedIds, uncached.uncachedHash);
      return {uncached_ms: uncached.uncached.ms, cached_ms: cached.ms, uncached_sha256: uncached.uncachedHash,
        cached_sha256: cachedHash, index_before: uncached.indexedBefore, index_after: uncached.indexedAfter};
    };
    const first = sample();
    for (let i = 0; i < options.warmup; i++) sample();
    let last;
    for (let i = 0; i < options.iterations; i++) {
      last = sample();
      uncachedTimes.push(last.uncached_ms);
      cachedTimes.push(last.cached_ms);
    }
    results.push({params, total: expected.total, first, warmup_runs: options.warmup, measured_runs: options.iterations,
      measured_index_before: last.index_before, measured_index_after: last.index_after,
      uncached: {...distribution(uncachedTimes), ordered_ids_sha256: last.uncached_sha256},
      cached: {...distribution(cachedTimes), ordered_ids_sha256: last.cached_sha256}});
  }
  // Probe only after the timed workload so wrapping the hot predicate cannot
  // perturb the JIT or timings. Reconfirm the miss and full order in that pass.
  if (index) for (const result of results) {
    result.fuzzy_checks = controls.countFuzzyChecks(() => {
      controls.clear();
      const misses = context.__benchmarkSearchCacheMisses;
      context.searchLocal(result.params);
      const order = controls.order(result.params);
      if (context.__benchmarkSearchCacheMisses !== misses + 1 || !Array.isArray(order) ||
          digest(Array.from(controls.ids(order))) !== result.uncached.ordered_ids_sha256)
        throw new Error(`fuzzy check probe did not reproduce uncached order: ${JSON.stringify(result.params)}`);
    });
  }
  return {install_ms: install.ms, ...(index ? {index} : {}), queries: results};
}

function main() {
  if (process.argv.length === 3 && process.argv[2] === "--help") { console.log(`${usage}\n${pathPolicy}\n${gzipPolicy}`); return; }
  const options = parseArgs(process.argv.slice(2));
  const corpus = loadGeneration(options.dataDir, options.generation);
  const workerBytes = readFileSync(workerPath);
  const report = benchmark(options, corpus, workerBytes.toString("utf8"));
  console.log(JSON.stringify({
    scope: "Warm-process offline single Node VM direct searchLocal calls, not real Worker dispatch, browser or end-to-end latency. Worker timers and cooperative preparation are not run; the direct single-character path differs from Worker dispatch. First observations follow fixed query order; the fuzzy workload times a cold index build separately, before any search. First queries may build record search fields; measured samples reuse process state. Order cache cleared before each uncached call; cached timing is first-page only. VM-only hit and miss counter increments add overhead to both paths; cache reuse, full-order verification and pagination are checked outside timings. Index memory is process-wide post-GC, not peak. No independent correctness oracle.",
    ordering_hash: "SHA-256 of UTF-8 JSON.stringify(array of all ordered stable ID strings)",
    validation: "Caller-pinned manifest identity and Pages gzip size and SHA-256, expanded compact-v2 shape and record count; source payload metadata is manifest-declared and source bytes are unavailable. Other generation members, provenance and live production pointer not verified.",
    gzip_compatibility: gzipPolicy,
    node: process.version, versions: process.versions, platform: process.platform, arch: process.arch, cpu: os.cpus()[0]?.model || null,
    benchmark_source_sha256: hash(readFileSync(fileURLToPath(import.meta.url))), worker_source_sha256: hash(workerBytes),
    data_dir: options.dataDir, generation: options.generation, manifest_sha256: corpus.manifestSha256,
    corpus_gzip_sha256: corpus.gzipSha256, corpus_gzip_bytes: corpus.gzipBytes,
    manifest_source_payload_sha256: corpus.sourceSha256, manifest_source_payload_bytes: corpus.sourceBytes,
    corpus_expanded_sha256: corpus.expandedSha256, corpus_expanded_bytes: corpus.expandedBytes,
    records: corpus.count, workload: options.workload, corpus_utf8_json_parse_ms: corpus.parseMs,
    iterations: options.iterations, warmup: options.warmup, ...report,
  }, null, 2));
}

try { main(); }
catch (error) { console.error(`benchmark failed: ${error.message}`); process.exitCode = 1; }
