import fs from "fs";
import path from "path";
import urlModule from "url";
import zlib from "zlib";
import crypto from "node:crypto";

const { mkdir, rename, unlink, writeFile } = fs.promises;
const { dirname, join } = path;
const { fileURLToPath } = urlModule;
const { gunzipSync, gzipSync } = zlib;

export const DEFAULT_READER_ASSETS_URL = "https://huggingface.co/buckets/vomebook/reader-assets-v2/resolve/reader-index/reader_assets.json.gz";
const V3_BASE = "https://huggingface.co/buckets/vomebook/reader-assets-v2/resolve/";
const sha = value => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const digest = bytes => crypto.createHash("sha256").update(bytes).digest("hex");
const MAX_V3_BYTES = 8 * 1024 * 1024;
const catalogPath = generation => `reader-index/v3/generations/${generation}/catalog.json`;
const PROP = (object, key) => Object(object) === object ? object[key] : undefined;
const requireThat = (condition, message) => { if (!condition) throw Error(message); };

function hasValidPointerHeader(pointer, generation) {
  return [PROP(pointer, "version") === 1, PROP(pointer, "kind") === "reader-reading-pointer",
    sha(generation)].every(Boolean);
}

function hasValidCatalogRef(ref, generation) {
  return [PROP(ref, "bucket") === "vomebook/reader-assets-v2", PROP(ref, "role") === "runtime",
    PROP(ref, "path") === catalogPath(generation), Number.isSafeInteger(PROP(ref, "bytes")),
    PROP(ref, "bytes") >= 1, PROP(ref, "bytes") <= MAX_V3_BYTES, sha(PROP(ref, "sha256"))].every(Boolean);
}

function validatePointer(pointer) {
  const ref = PROP(pointer, "catalog"), generation = PROP(pointer, "generation");
  requireThat([hasValidPointerHeader(pointer, generation), hasValidCatalogRef(ref, generation)].every(Boolean),
    "invalid v3 pointer/catalog reference");
  return ref;
}

function validateCatalog(pointer, bytes) {
  const ref = validatePointer(pointer);
  requireThat([ref.bytes === bytes.length, digest(bytes) === ref.sha256].every(Boolean),
    "invalid v3 pointer/catalog digest");
  const catalog = JSON.parse(bytes.toString("utf8"));
  const files = PROP(catalog, "files");
  requireThat([PROP(catalog, "version") === 3, PROP(catalog, "kind") === "reader-reading-catalog",
    PROP(catalog, "generation") === PROP(pointer, "generation"), Boolean(files), typeof files === "object",
    !Array.isArray(files)].every(Boolean), "invalid v3 catalog");
  return catalog;
}

function hasInvalidReadingEntry(key, entry, resource, source) {
  const text = String(source);
  const valid = [Boolean(key), sha(source), sha(PROP(entry, "reading_generation")),
    PROP(resource, "bucket") === "vomebook/pdf-pages-v2", PROP(resource, "role") === "runtime",
    sha(PROP(resource, "sha256")), Number.isSafeInteger(PROP(resource, "bytes")), PROP(resource, "bytes") >= 1,
    new RegExp(`^objects/${text.slice(0, 2)}/${text}/[0-9a-f]{16}/reading-manifest\\.json$`)
      .test(String(PROP(resource, "path")))].every(Boolean);
  return !valid;
}

export function projectV3(base, pointer, bytes, packedBase) {
  const catalog = validateCatalog(pointer, bytes);
  const { generation, catalog: ref } = pointer;
  const baseSidecar = PROP(catalog, "base_sidecar");
  if (baseSidecar) {
    const snapshot = validateBaseRef(baseSidecar);
    requireThat(Boolean(packedBase), "unified sidecar checksum mismatch");
    requireThat([packedBase.length === snapshot.bytes, digest(packedBase) === snapshot.sha256].every(Boolean),
      "unified sidecar checksum mismatch");
    base = validateReaderAssets(packedBase);
  }
  requireThat(base, "pinned v3 catalog requires an immutable base_sidecar");
  const files = { ...base.f };
  for (const [key, entry] of Object.entries(catalog.files)) {
    const resource = PROP(entry, "resource"), source = PROP(entry, "source_sha256");
    requireThat(!hasInvalidReadingEntry(key, entry, resource, source), "invalid v3 reading entry");
    files[key] = { s: 2, m: "p", p: resource.path, b: resource.bucket };
  }
  return { ...base, f: files, v3: { generation, catalog_sha256: ref.sha256, files: Object.keys(catalog.files).length } };
}

function validateBaseRef(ref) {
  const sha256 = PROP(ref, "sha256");
  requireThat([PROP(ref, "bucket") === "vomebook/reader-assets-v2", PROP(ref, "role") === "runtime", sha(sha256),
    PROP(ref, "path") === `reader-index/snapshots/${sha256}/reader_assets.json.gz`,
    Number.isSafeInteger(PROP(ref, "bytes")), PROP(ref, "bytes") >= 1, PROP(ref, "bytes") <= MAX_V3_BYTES].every(Boolean),
    "invalid unified sidecar reference");
  return ref;
}

async function readV3Body(body, limit) {
  const reader = body.getReader(), chunks = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      requireThat(size <= limit, "v3 metadata too large");
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks, size);
  } catch (error) { await reader.cancel().catch(() => {}); throw error; }
  finally { reader.releaseLock(); }
}

async function readV3(relativePath, signal, { limit = MAX_V3_BYTES, missing = false } = {}) {
  const response = await fetch(V3_BASE + relativePath, { signal, cache: "no-store" });
  if ([Boolean(missing), response.status === 404].every(Boolean)) { await response.body?.cancel(); return null; }
  requireThat([response.ok, Boolean(response.body)].every(Boolean), `v3 metadata HTTP ${response.status}`);
  return readV3Body(response.body, limit);
}

function validateExpected({ generation, catalog_sha256 }) {
  requireThat([sha(generation), sha(catalog_sha256), !/^0+$/.test(generation || ""), !/^0+$/.test(catalog_sha256 || "")]
    .every(Boolean), "expected both Reader generation and catalog SHA-256");
}

function requireCurrent(pointer, expected) {
  requireThat([PROP(pointer, "generation") === expected.generation,
    PROP(PROP(pointer, "catalog"), "sha256") === expected.catalog_sha256].every(Boolean),
    "current HF Reader generation/catalog differs from the candidate");
}

async function readCurrent(signal, fresh) {
  const suffix = fresh ? `?pages_check=${crypto.randomUUID()}` : "";
  const raw = await readV3("reader-index/v3/current.json" + suffix, signal, { limit: 64 * 1024, missing: true });
  if (!raw) return null;
  const pointer = JSON.parse(raw.toString("utf8"));
  validatePointer(pointer);
  return pointer;
}

async function loadV3(signal, { expected, fresh = false, pinned = false } = {}) {
  let pointer, bytes;
  if ([Boolean(expected), !fresh].every(Boolean)) {
    // The pure Reader build never consults current.json or the legacy alias.
    const { generation, catalog_sha256 } = expected;
    const path = catalogPath(generation);
    bytes = await readV3(path, signal);
    pointer = { version: 1, kind: "reader-reading-pointer", generation,
      catalog: { bucket: "vomebook/reader-assets-v2", role: "runtime", path, bytes: bytes.length, sha256: catalog_sha256 } };
  } else {
    pointer = await readCurrent(signal, fresh);
    if (expected) requireCurrent(pointer, expected);
    if (!pointer) return null;
    bytes = await readV3(pointer.catalog.path, signal, { limit: pointer.catalog.bytes });
  }
  const catalog = validateCatalog(pointer, bytes);
  const baseSidecar = PROP(catalog, "base_sidecar");
  requireThat([!pinned, Boolean(baseSidecar)].some(Boolean), "pinned v3 catalog requires an immutable base_sidecar");
  let packedBase = null;
  if (baseSidecar) {
    const snapshot = validateBaseRef(baseSidecar);
    packedBase = await readV3(snapshot.path, signal, { limit: snapshot.bytes });
  }
  return { pointer, bytes, packedBase };
}

export function validateReaderAssets(bytes) {
  const data = JSON.parse(gunzipSync(bytes).toString("utf8"));
  requireThat(data, "invalid Reader Assets sidecar");
  requireThat([data.v === 1, Boolean(data.f), typeof data.f === "object", !Array.isArray(data.f)].every(Boolean),
    "invalid Reader Assets sidecar");
  return data;
}

async function legacySidecar(url, signal) {
  const response = await fetch(url, { signal, cache: "no-store" });
  requireThat(response.ok, `Reader Assets request failed: HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

function receiptFor(bytes, active) {
  return { version: 1, surface: "pages", active: active !== null,
    ...active, sidecar_sha256: digest(bytes), reader_contract: "pdf-reading-v3-v1" };
}

async function materialize(url, signal, { expected, fresh = false, pinned = false } = {}) {
  // Preserve the ordinary fetch's legacy behavior. A pinned refresh uses only
  // the validated catalog and its digest-addressed base sidecar.
  const legacyUrl = fresh ? `${url}?pages_check=${crypto.randomUUID()}` : url;
  let bytes = null;
  if (!pinned) bytes = await legacySidecar(legacyUrl, signal);
  const base = bytes && validateReaderAssets(bytes);
  let active = null;
  if (url === DEFAULT_READER_ASSETS_URL) {
    const catalog = await loadV3(signal, { expected, fresh, pinned });
    requireThat([Boolean(catalog), !PROP(base, "v3")].some(Boolean), "previous v3 pointer disappeared");
    if (catalog) {
      const projected = projectV3(base, catalog.pointer, catalog.bytes, catalog.packedBase);
      active = projected.v3;
      bytes = gzipSync(Buffer.from(JSON.stringify(projected)));
    }
  }
  return { bytes, receipt: receiptFor(bytes, active) };
}

export async function assertLiveReader(receipt, pinned) {
  const active = PROP(receipt, "active");
  if (active === true) validateExpected(receipt);
  else requireThat([!pinned, active === false].every(Boolean), "missing candidate Reader identity");
  const signal = AbortSignal.timeout(30000);
  const expected = active ? receipt : undefined;
  const live = await materialize(DEFAULT_READER_ASSETS_URL, signal, { expected, fresh: true, pinned });
  requireThat(Object.keys(live.receipt).length === Object.keys(receipt).length,
    "current Reader data differs from the candidate; rebuild before deploying");
  requireThat(Object.entries(live.receipt).every(([key, value]) => receipt[key] === value),
    "current Reader data differs from the candidate; rebuild before deploying");
  // Check the mutable pointer again after verifying the immutable objects.
  const current = await readCurrent(signal, true);
  if (expected) requireCurrent(current, expected);
  requireThat([Boolean(expected), !current].some(Boolean), "HF Reader pointer appeared after the candidate was built");
}

export async function fetchReaderAssets(output, url = DEFAULT_READER_ASSETS_URL, attempts = 3, expected) {
  if (expected) {
    validateExpected(expected);
    requireThat(url === DEFAULT_READER_ASSETS_URL, "pinned Reader requires the official immutable bucket");
  }
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30000);
    try {
      const { bytes, receipt } = await materialize(url, controller.signal, { expected, pinned: Boolean(expected) });
      await mkdir(dirname(output), { recursive: true });
      const temporary = `${output}.tmp`;
      await writeFile(temporary, bytes);
      await rename(temporary, output);
      if (url === DEFAULT_READER_ASSETS_URL) {
        await writeFile(join(dirname(output), "reader_v3_receipt.json"), JSON.stringify(receipt));
      }
      return;
    } catch (error) {
      lastError = error;
      await unlink(`${output}.tmp`).catch(() => {});
      if (attempt < attempts) await new Promise((resolve) => setTimeout(resolve, attempt * 500));
    } finally {
      clearTimeout(timeout);
    }
  }
  throw lastError;
}

async function main() {
  const [output, option, generation, catalog_sha256, ...extra] = process.argv.slice(2);
  if ([output === "--check-live", !option].every(Boolean)) {
    await assertLiveReader(JSON.parse(process.env.BUILT_READER_RECEIPT), process.env.READER_REFRESH === "true");
    return;
  }
  if ([Boolean(output), option === "--expected", !extra.length].every(Boolean)) {
    await fetchReaderAssets(output, DEFAULT_READER_ASSETS_URL, 3, { generation, catalog_sha256 });
    return;
  }
  if ([Boolean(output), !String(output).startsWith("--"), !generation, !String(option).startsWith("--")].every(Boolean)) {
    await fetchReaderAssets(output, option || DEFAULT_READER_ASSETS_URL);
    return;
  }
  throw new Error("usage: node scripts/data/fetch_reader_assets.mjs OUTPUT [URL | --expected GENERATION CATALOG_SHA256] | --check-live");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
