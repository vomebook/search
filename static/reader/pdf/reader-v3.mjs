// Transport is supplied by the Reader's cancellation/deadline-owned request manager.
/** @typedef {import('../../../typings/reader-v3-strict').Resource} Resource */
/** @typedef {import('../../../typings/reader-v3-strict').DatasetPrimary} DatasetPrimary */
/** @typedef {import('../../../typings/reader-v3-strict').Partition} Partition */
/** @typedef {import('../../../typings/reader-v3-strict').TextEntry} TextEntry */
/** @typedef {import('../../../typings/reader-v3-strict').TextLayer} TextLayer */
/** @typedef {import('../../../typings/reader-v3-strict').TextIndex} TextIndex */
/** @typedef {import('../../../typings/reader-v3-strict').TextPartition} TextPartition */
/** @typedef {import('../../../typings/reader-v3-strict').ReadingManifest} ReadingManifest */
/** @typedef {import('../../../typings/reader-v3-strict').PageMap} PageMap */
/** @param {unknown} value @returns {string} */
const asString = value => /** @type {string} */ ([value, ""].find(item => typeof item === "string"));
/** @param {unknown[]} checks @returns {boolean} */
const all = checks => checks.every(Boolean);
/** @param {unknown[]} checks @returns {boolean} */
const any = checks => checks.some(Boolean);
/** @param {unknown} value */
const sha = value => all([typeof value === "string", /^[0-9a-f]{64}$/.test(asString(value))]);
/** @param {number} value */
const positive = value => all([Number.isFinite(value), value > 0]);
/** @param {number} value */
const integer = value => all([Number.isSafeInteger(value), value > 0]);
/** @returns {never} */
function invalid() { throw new Error("PDF_V3_INVALID"); }
const modes = new Set(["auto", "horizontal-ltr", "horizontal-rtl", "vertical-rl", "vertical-lr"]);
const pathPattern = /^objects\/[0-9a-f]{2}\/[0-9a-f]{64}\/[0-9a-f]{16}\/(?:reading-manifest\.json|page-map\.json\.gz|text-layer-manifest\.json|text-review-manifest\.json|text\/(?:page-[0-9]{6}\.json\.gz|book-text\.json\.gz|search-[0-9]{6}-[0-9]{6}\.json\.gz|partition-[0-9]{6}-[0-9]{6}-manifest\.json)|preview\/(?:page-[0-9]{6}\.(?:png|webp|jpeg|svg|jxl)|partition-[0-9]{6}-[0-9]{6}-manifest\.json))$/;
const sharedPagePattern = /^objects\/[0-9a-f]{2}\/[0-9a-f]{64}\/[0-9a-f]{16}\/pages\/page-[0-9]{6}\.(?:jxl|png)$/;
/** @param {unknown} path */
export const isV3Path = path => {
  const value = asString(path);
  return all([
    typeof path === "string",
    any([pathPattern.test(value), sharedPagePattern.test(value)])
  ]);
};
/** @param {Resource} ref @param {string} [source] */
export function validateResource(ref, source) {
  if (!ref || typeof ref.path !== "string" || !["vomebook/pdf-pages-v2", "vomebook/reader-assets-v2"].includes(ref.bucket) ||
      !all([
        ref.role === "runtime",
        sha(ref.sha256),
        integer(ref.bytes),
        (/** @type {typeof globalThis & {VoiceOfMLReader: {isBucketPath(path: string, runtime: boolean, bucket: string): boolean}}} */ (globalThis))
          .VoiceOfMLReader.isBucketPath(ref.path, true, ref.bucket)
      ])) invalid();
  validateV3ResourcePath(ref, source);
  return ref;
}
/** @param {Resource} ref @param {string | undefined} source */
function validateV3ResourcePath(ref, source) {
  if (all([
    isV3Path(ref.path),
    any([
      ref.bucket !== "vomebook/pdf-pages-v2",
      source && !ref.path.startsWith(`objects/${source.slice(0, 2)}/${source}/`)
    ])
  ])) invalid();
}
/** @param {DatasetPrimary} ref */
function validDatasetPrimaryShape(ref) {
  const keys = ["kind", "repo", "path", "revision", "sha256", "bytes", "role"];
  if (any([!ref, typeof ref !== "object", Array.isArray(ref)])) return false;
  const repo = asString(ref.repo);
  return all([
    Object.keys(ref).length === keys.length,
    keys.every(key => Object.hasOwn(ref, key)),
    ref.kind === "dataset-source",
    ref.role === "runtime",
    typeof ref.repo === "string",
    /^VoiceOfML\/[A-Za-z0-9._-]+$/.test(repo),
    ![".", ".."].includes(repo.slice("VoiceOfML/".length))
  ]);
}
/** @param {DatasetPrimary} ref */
function validDatasetPrimaryPath(ref) {
  const value = /** @type {DatasetPrimary} */ (/** @type {unknown} */ ([ref, {}].find(Boolean)));
  if (typeof value.path !== "string") return false;
  const path = value.path;
  return all([
    Boolean(path),
    !path.startsWith("/"),
    path.split("/").every(part => all([Boolean(part), part !== ".", part !== ".."])),
    !/[\\%?#\x00-\x1f\x7f\p{Cs}]/u.test(path),
    /\.(?:pdf|djvu)$/i.test(path)
  ]);
}
/** @param {DatasetPrimary} ref */
function validDatasetPrimaryPins(ref) {
  const value = /** @type {DatasetPrimary} */ (/** @type {unknown} */ ([ref, {}].find(Boolean)));
  const maxBytes = /** @type {number} */ ([512 * 1024 * 1024, 2 * 1024 * 1024 * 1024][
    Number(/\.pdf$/i.test(asString(value.path)))
  ]);
  return all([
    typeof value.revision === "string",
    /^[0-9a-f]{40}$/.test(asString(value.revision)),
    sha(value.sha256),
    integer(value.bytes),
    value.bytes <= maxBytes
  ]);
}
/** @param {DatasetPrimary} ref @param {string | undefined} sourceKey @param {string | undefined} sourceSha @param {string | undefined} expectedKind */
function matchesDatasetPrimary(ref, sourceKey, sourceSha, expectedKind) {
  const value = /** @type {DatasetPrimary} */ (/** @type {unknown} */ ([ref, {}].find(Boolean)));
  return all([
    any([sourceKey === undefined, sourceKey === value.repo + "\0" + value.path]),
    any([sourceSha === undefined, sourceSha === value.sha256]),
    any([expectedKind === undefined, asString(value.path).toLowerCase().endsWith("." + expectedKind)])
  ]);
}
/** @param {DatasetPrimary} ref @param {string} [sourceKey] @param {string} [sourceSha] @param {string} [expectedKind] */
function validateDatasetPrimary(ref, sourceKey, sourceSha, expectedKind) {
  if (all([
    validDatasetPrimaryShape(ref),
    validDatasetPrimaryPath(ref),
    validDatasetPrimaryPins(ref),
    matchesDatasetPrimary(ref, sourceKey, sourceSha, expectedKind)
  ])) return;
  invalid();
}
/** @param {DatasetPrimary} ref */
export function datasetPrimaryUrl(ref) {
  validateDatasetPrimary(ref);
  return `https://huggingface.co/datasets/${ref.repo}/resolve/${ref.revision}/` +
    ref.path.split("/").map(encodeURIComponent).join("/");
}
/** @param {unknown} b */
function validBox(b) {
  const box = /** @type {[number, number, number, number]} */ (/** @type {unknown} */ ([b, []].find(Array.isArray)));
  return all([
    Array.isArray(b),
    box.length === 4,
    box.every(v => all([Number.isFinite(v), v >= 0, v <= 1])),
    box[0] < box[2],
    box[1] < box[3]
  ]);
}
/** @param {unknown} point */
function validPoint(point) {
  const value = /** @type {number[]} */ (/** @type {unknown} */ ([point, []].find(Array.isArray)));
  return all([
    Array.isArray(point),
    value.length === 2,
    value.every(item => all([Number.isFinite(item), item >= 0, item <= 1]))
  ]);
}
/** @param {unknown} quad */
function validQuad(quad) {
  const points = /** @type {number[][]} */ (/** @type {unknown} */ ([quad, []].find(Array.isArray)));
  if (!all([points.length === 4, points.every(validPoint)])) return false;
  const area = [0, 1, 2, 3].reduce((sum, index) => {
    const current = /** @type {[number, number]} */ (/** @type {unknown} */ (points[index]));
    const next = /** @type {[number, number]} */ (/** @type {unknown} */ (points[(index + 1) % 4]));
    return sum + current[0] * next[1] - next[0] * current[1];
  }, 0);
  return Math.abs(area) > 2e-9;
}
/** @param {TextLayer} layer @param {TextEntry} entry @param {string} source */
function validateTextLayerIdentity(layer, entry, source) {
  if (!entry || !layer || layer.version !== 1 ||
      any([
        layer.kind !== "pdf-text-layer",
        layer.source_sha256 !== source,
        layer.page !== entry.page,
        !sha(layer.generation),
        layer.generation !== entry.generation,
        !sha(layer.raw_sha256),
        !sha(layer.page_identity),
        layer.page_identity !== entry.page_identity
      ])) invalid();
}
/** @param {TextLayer} layer @param {TextEntry} entry */
function validTextLayerMetadata(layer, entry) {
  const geometry = /** @type {NonNullable<TextLayer['geometry']>} */ (
    /** @type {unknown} */ ([layer.geometry, {}].find(Boolean))
  );
  const regions = /** @type {unknown[]} */ (/** @type {unknown} */ ([layer.regions, []].find(Array.isArray)));
  return all([
    ["raw", "accepted"].includes(layer.revision),
    ["unreviewed", "partially-reviewed"].includes(layer.quality),
    ["processed", "processed-empty"].includes(layer.processing),
    layer.quality === entry.quality,
    layer.processing === entry.processing,
    positive(geometry.width),
    positive(geometry.height),
    geometry.coordinate_space === "normalized-page",
    Array.isArray(layer.regions),
    regions.length <= 10000
  ]);
}
/** @param {TextLayer} layer */
function validTextLayerRevision(layer) {
  const acceptances = /** @type {unknown[]} */ (
    /** @type {unknown} */ ([layer.acceptances, []].find(Array.isArray))
  );
  return all([
    any([layer.revision !== "raw", layer.quality === "unreviewed"]),
    any([
      layer.revision !== "accepted",
      all([
        layer.quality === "partially-reviewed",
        sha(layer.parent_generation),
        Array.isArray(layer.acceptances),
        acceptances.length > 0
      ])
    ])
  ]);
}
/** @param {TextLayer['regions'][number]} region @param {number} order @param {number} end @param {Set<string>} ids */
function validTextRegionIdentity(region, order, end, ids) {
  const value = /** @type {TextLayer['regions'][number]} */ (
    /** @type {unknown} */ ([region, {}].find(Boolean))
  );
  return all([
    Boolean(region),
    typeof value.id === "string",
    !ids.has(value.id),
    value.order === order,
    Number.isSafeInteger(value.start),
    Number.isSafeInteger(value.end),
    value.start >= end,
    value.end > value.start,
    typeof value.text === "string"
  ]);
}
/** @param {TextLayer['regions'][number]} region */
function validTextRegionGeometry(region) {
  const value = /** @type {TextLayer['regions'][number]} */ (
    /** @type {unknown} */ ([region, {}].find(Boolean))
  );
  return all([
    validBox(value.box),
    validQuad(value.quad),
    modes.has(value.writing_mode),
    ["ltr", "rtl", "mixed", "neutral"].includes(value.direction)
  ]);
}
/** @param {TextLayer} layer @param {TextEntry} entry @param {string} source */
export function validateTextLayer(layer, entry, source) {
  validateTextLayerIdentity(layer, entry, source);
  if (any([
    layer.offset_unit !== "unicode-codepoint",
    typeof layer.text !== "string",
    !validTextLayerMetadata(layer, entry),
    !validTextLayerRevision(layer)
  ])) invalid();
  const ids = new Set(), text = layer.text;
  // Regions are ordered and non-overlapping in code points. Keep one forward
  // UTF-16 cursor instead of allocating an array for every point on the page.
  let end = 0, unit = 0;
  /** @param {number} target */
  const advance = target => {
    while (all([end < target, unit < text.length])) {
      const high = text.charCodeAt(unit++);
      if (all([high >= 0xd800, high <= 0xdbff, unit < text.length])) {
        const low = text.charCodeAt(unit);
        unit += Number(all([low >= 0xdc00, low <= 0xdfff]));
      }
      end++;
    }
    return end === target;
  };
  for (const [order, region] of layer.regions.entries()) {
    if (any([!validTextRegionIdentity(region, order, end, ids), !validTextRegionGeometry(region)])) invalid();
    if (!advance(region.start)) invalid();
    const begin = unit;
    if (any([!advance(region.end), text.slice(begin, unit) !== region.text])) invalid();
    ids.add(region.id);
  }
  return layer;
}
/** @param {Partition[]} partitions @param {number} page */
export function partitionFor(partitions, page) {
  let low = 0, high = partitions.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    const part = /** @type {Partition} */ (/** @type {unknown} */ ([partitions[mid], { start: NaN }].find(Boolean)));
    if (part.start <= page) low = mid + 1;
    else high = mid;
  }
  const part = partitions[low - 1];
  const candidate = /** @type {Partition} */ (/** @type {unknown} */ ([part, { end: NaN }].find(Boolean)));
  return page <= candidate.end ? part : null;
}
/** @param {Partition} part @param {number} end @param {number} count @param {boolean} complete */
function validatePartitionRange(part, end, count, complete) {
  if (!part || !integer(part.start) || any([
    !integer(part.end),
    part.start <= end,
    part.end < part.start,
    part.end > count,
    all([complete, part.start !== end + 1])
  ])) invalid();
}
/** @param {Partition[]} values @param {number} count @param {boolean} complete @param {string} source */
function partitions(values, count, complete, source) {
  if (!Array.isArray(values)) invalid();
  let end = 0;
  for (const part of values) {
    validatePartitionRange(part, end, count, complete);
    validateResource(part.resource, source);
    end = part.end;
  }
  if (all([complete, end !== count])) invalid();
}
/** @param {Partition[]} values @param {number} pageCount @param {string} sourceSha */
function validateSearchPartitions(values, pageCount, sourceSha) {
  partitions(values, pageCount, true, sourceSha);
  for (const part of values) {
    if (any([
      part.end - part.start >= 32,
      !part.resource.path.endsWith(
        `/text/search-${String(part.start).padStart(6, "0")}-${String(part.end).padStart(6, "0")}.json.gz`
      )
    ])) invalid();
  }
}
/** @param {TextIndex} value @param {number} pageCount @param {string} sourceSha */
function validateTextIndex(value, pageCount, sourceSha) {
  if (!value || value.version !== 1 || value.kind !== "pdf-text-layer-index" ||
      any([
        value.complete !== true,
        value.source_sha256 !== sourceSha,
        value.page_count !== pageCount,
        !sha(value.generation),
        !["raw", "effective"].includes(value.revision),
        value.offset_unit !== "unicode-codepoint"
      ])) invalid();
  partitions(value.partitions, pageCount, true, sourceSha);
  validateResource(value.book_text, sourceSha);
  if (!value.book_text.path.endsWith("/text/book-text.json.gz")) invalid();
  const searchValidators = [
    () => {},
    () => validateSearchPartitions(/** @type {Partition[]} */ (value.search_partitions), pageCount, sourceSha)
  ];
  /** @type {() => void} */ (searchValidators[Number(value.search_partitions !== undefined)])();
}
/** @param {TextPartition} value @param {Partition} part @param {TextIndex} root @param {string} sourceSha */
function validateTextPartition(value, part, root, sourceSha) {
  if (!value || value.version !== 1 || value.kind !== "pdf-text-partition" ||
      any([
        value.source_sha256 !== sourceSha,
        value.generation !== root.generation,
        value.start !== part.start,
        value.end !== part.end,
        !Array.isArray(value.pages)
      ]) ||
      any([
        value.pages.length !== part.end - part.start + 1,
        value.pages.some((p, i) => !p || p.page !== part.start + i)
      ])) invalid();
}
/** @param {import('../../../typings/reader-v3-strict').RepositoryOptions} options */
export function createV3Repository({ readJson, resourceUrl, signal, pageCount, sourceSha }) {
  /** @type {Map<string, {value: unknown, size: number}>} */
  const cache = new Map();
  /** @type {Map<string, Promise<unknown>>} */
  const pending = new Map();
  /** @type {TextIndex | null} */
  let index = null;
  /** @type {Promise<TextIndex> | null} */
  let textPending = null;
  let bytes = 0, disposed = false, indexKey = "";
  const active = () => {
    const signalState = /** @type {{aborted?: unknown}} */ (
      /** @type {unknown} */ ([signal, {}].find(Boolean))
    );
    if (any([disposed, signalState.aborted])) throw new DOMException("Reader closed", "AbortError");
  };
  /** @param {Resource} ref @param {string} [source] */
  async function read(ref, source) {
    active();
    validateResource(ref, [source, sourceSha].find(value => value !== undefined));
    const key = ref.bucket + ":" + ref.path + ":" + ref.sha256;
    const cached = cache.get(key);
    if (cached) { cache.delete(key); cache.set(key, cached); return cached.value; }
    const existing = pending.get(key);
    if (existing) return existing;
    if (pending.size >= 8) throw new Error("PDF_V3_BUSY");
    const task = Promise.resolve().then(() => readJson(resourceUrl(ref), ref)).then(value => {
      active();
      const size = JSON.stringify(value).length * 2;
      if (size <= 2 * 1024 * 1024) {
        cache.set(key, { value, size }); bytes += size;
        while (any([cache.size > 4, bytes > 2 * 1024 * 1024])) {
          const oldest = cache.keys().next().value;
          if (oldest === undefined) break;
          const evicted = cache.get(oldest);
          if (evicted) bytes -= evicted.size;
          cache.delete(oldest);
        }
      }
      return value;
    }).finally(() => pending.delete(key));
    pending.set(key, task);
    return task;
  }
  /** @param {Resource} ref */
  async function textIndex(ref) {
    active(); validateResource(ref, sourceSha);
    const key = ref.bucket + ":" + ref.path + ":" + ref.sha256;
    if (all([indexKey, indexKey !== key])) throw new Error("PDF_V3_GENERATION_CHANGED");
    indexKey = key;
    if (index) return index;
    if (!textPending) textPending = read(ref).then(payload => {
      const value = /** @type {TextIndex} */ (payload);
      validateTextIndex(value, pageCount, sourceSha);
      active(); index = value; return value;
    }).catch(error => { textPending = null; throw error; });
    return textPending;
  }
  return {
    read,
    textIndex,
    /** @param {Resource} ref @param {number} page */
    async textPage(ref, page) {
      if (any([!integer(page), page > pageCount])) invalid();
      const root = await textIndex(ref), part = partitionFor(root.partitions, page);
      if (!part) invalid();
      const value = /** @type {TextPartition} */ (await read(part.resource));
      validateTextPartition(value, part, root, sourceSha);
      const entry = value.pages[page - part.start];
      if (!entry) invalid();
      validateResource(entry.resource, sourceSha);
      if (!entry.resource.path.endsWith(`/text/page-${String(page).padStart(6, "0")}.json.gz`)) invalid();
      return validateTextLayer(/** @type {TextLayer} */ (await read(entry.resource)), entry, sourceSha);
    },
    dispose() { disposed = true; cache.clear(); bytes = 0; index = null; }
  };
}
/** @param {ReadingManifest} manifest */
function validManifestSectionHeaders(manifest) {
  const primary = /** @type {ReadingManifest['primary']} */ (
    /** @type {unknown} */ ([manifest.primary, {}].find(Boolean))
  );
  const preview = /** @type {ReadingManifest['preview']} */ (
    /** @type {unknown} */ ([manifest.preview, {}].find(Boolean))
  );
  return all([
    ["pdf", "djvu"].includes(primary.kind),
    primary.status === "ready",
    typeof preview.complete === "boolean",
    preview.page_count === manifest.page_count
  ]);
}
/** @param {ReadingManifest} manifest @param {number} maxPages */
function validateManifestHeader(manifest, maxPages) {
  if (!manifest || any([
    manifest.version !== 3,
    manifest.kind !== "pdf-reading",
    !sha(manifest.source_sha256),
    !sha(manifest.generation),
    !integer(manifest.page_count),
    manifest.page_count > maxPages,
    typeof manifest.source_key !== "string",
    !validManifestSectionHeaders(manifest)
  ])) invalid();
}
/** @param {Resource} primary @param {ReadingManifest} manifest */
function validateBucketDjvu(primary, manifest) {
  if (any([
    primary.bucket !== "vomebook/pdf-pages-v2",
    primary.sha256 !== manifest.source_sha256,
    primary.bytes > 512 * 1024 * 1024,
    !primary.path.startsWith(`objects/${manifest.source_sha256.slice(0, 2)}/${manifest.source_sha256}/`),
    !primary.path.endsWith("/document.djvu")
  ])) invalid();
}
/** @param {ReadingManifest} manifest */
function validatePrimaryResource(manifest) {
  const primary = manifest.primary.resource;
  const kind = /** @type {{kind?: unknown}} */ (
    /** @type {unknown} */ ([primary, {}].find(Boolean))
  ).kind;
  const dataset = kind === "dataset-source";
  const primaryValidators = [
    () => validateResource(/** @type {Resource} */ (primary)),
    () => validateDatasetPrimary(/** @type {DatasetPrimary} */ (primary), manifest.source_key, manifest.source_sha256, manifest.primary.kind)
  ];
  /** @type {() => void} */ (primaryValidators[Number(dataset)])();
  if (any([
    all([manifest.primary.kind === "djvu", manifest.page_count > 10000]),
    all([manifest.primary.kind === "pdf", !dataset, !/** @type {Resource} */ (primary).path.endsWith(".pdf")])
  ])) invalid();
  const bucketValidators = [
    () => {},
    () => validateBucketDjvu(/** @type {Resource} */ (primary), manifest)
  ];
  /** @type {() => void} */ (bucketValidators[Number(all([manifest.primary.kind === "djvu", !dataset]))])();
}
/** @param {ReadingManifest} manifest */
function validateManifestPreview(manifest) {
  partitions(manifest.preview.partitions, manifest.page_count, manifest.preview.complete, manifest.source_sha256);
  if (any([
    !Number.isSafeInteger(manifest.preview.ready_pages),
    manifest.preview.ready_pages < 0,
    manifest.preview.ready_pages > manifest.page_count,
    all([manifest.preview.complete, manifest.preview.ready_pages !== manifest.page_count])
  ])) invalid();
  if (all([
    manifest.preview.complete,
    manifest.preview.partitions.some(p => p.complete !== true)
  ])) invalid();
}
/** @param {ReadingManifest} manifest */
function validatePreviewStatus(manifest) {
  const skipped = manifest.preview.status === "skipped";
  if (all([manifest.preview.status !== undefined, !skipped])) invalid();
  if (all([
    skipped,
    any([
      manifest.preview.complete,
      manifest.preview.ready_pages !== 0,
      manifest.preview.partitions.length !== 0
    ])
  ])) invalid();
  return skipped;
}
/** @param {ReadingManifest} manifest */
function validateManifestStatus(manifest) {
  const skipped = validatePreviewStatus(manifest);
  if (all([manifest.primary.kind === "djvu", !skipped])) throw new Error("DJVU_LEGACY_READING_UNSUPPORTED");
  const components = /** @type {ReadingManifest['components']} */ (
    /** @type {unknown} */ ([manifest.components, {}].find(Boolean))
  );
  const preview = /** @type {ReadingManifest['preview']} */ (
    /** @type {unknown} */ ([manifest.preview, {}].find(Boolean))
  );
  const expectedPreview = [
    ["pending", "ready"][Number(Boolean(preview.complete))],
    "skipped"
  ][Number(skipped)];
  const expectedText = ["pending", "ready"][Number(Boolean(manifest.text_layer))];
  if (any([
    components.document !== "ready",
    components.preview !== expectedPreview,
    components.text !== expectedText
  ])) invalid();
}
/** @param {ReadingManifest} manifest @param {number} maxPages */
export function validateReadingManifest(manifest, maxPages) {
  validateManifestHeader(manifest, maxPages);
  validatePrimaryResource(manifest);
  validateResource(manifest.page_map, manifest.source_sha256);
  if (!manifest.page_map.path.endsWith("/page-map.json.gz")) invalid();
  validateManifestPreview(manifest);
  const layer = /** @type {Resource | null | undefined} */ (manifest.text_layer);
  const layerValidators = [
    () => {},
    () => {
      validateResource(/** @type {Resource} */ (layer), manifest.source_sha256);
      if (!/** @type {Resource} */ (layer).path.endsWith("/text-layer-manifest.json")) invalid();
    }
  ];
  /** @type {() => void} */ (layerValidators[Number(Boolean(layer))])();
  validateManifestStatus(manifest);
  return manifest;
}
/** @param {PageMap['pages'][number]} p */
function validPageEntry(p) {
  const crop = /** @type {unknown[]} */ (/** @type {unknown} */ ([p.crop_box, []].find(Array.isArray)));
  const media = /** @type {unknown[]} */ (/** @type {unknown} */ ([p.media_box, []].find(Array.isArray)));
  return all([
    sha(p.identity),
    positive(p.width),
    positive(p.height),
    [0, 90, 180, 270].includes(p.rotation),
    Array.isArray(p.crop_box),
    crop.length === 4,
    Array.isArray(p.media_box),
    media.length === 4,
    [...crop, ...media].every(v => Number.isFinite(v))
  ]);
}
/** @param {PageMap} map @param {ReadingManifest} manifest */
export function validatePageMap(map, manifest) {
  if (!map || any([
    map.version !== 1,
    map.kind !== "pdf-page-map",
    map.source_sha256 !== manifest.source_sha256,
    !Array.isArray(map.pages)
  ]) || map.pages.length !== manifest.page_count ||
      map.pages.some((p, i) => !p || p.page !== i + 1 || !validPageEntry(p))) invalid();
  return map;
}
