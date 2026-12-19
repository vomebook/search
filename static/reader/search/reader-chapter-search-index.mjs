const MAX_BIGRAM_FILTER_BYTES = 32 * 1024;
const SUPPORTED_TEXT_PROFILES = new Set([undefined, "dom-text-v1"]);
const RAW_CHAPTER_FIELDS = { index: "number", path: "string", text: "string" };
/** @type {Record<string, (value: unknown) => boolean>} */
const INDEX_CHECKS = {
  version: value => value === 1 || value === 2,
  kind: value => value === "epub-search-index",
  chapters: value => Array.isArray(value)
};
/** @typedef {{index: number, path: string, title?: unknown}} ExpectedChapter */
/** @typedef {{index: number, path: string, title?: unknown, text: string, bigramFilter?: unknown}} IndexedChapter */
/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return [value !== null, ["object", "function"].includes(typeof value)].every(Boolean);
}
/** @param {unknown} value @param {Record<string, unknown>} fields */
function matchesFieldTypes(value, fields) {
  if (!isRecord(value)) return false;
  return Object.entries(fields).every(([key, type]) => typeof value[key] === type);
}
/** @param {unknown} value @param {Record<string, (field: unknown) => boolean>} checks */
function matchesRecord(value, checks) {
  if (!isRecord(value)) return false;
  return Object.entries(checks).every(([key, check]) => check(value[key]));
}
/** @typedef {{index: number, path: string, text: string, bf?: unknown, bigramFilter?: unknown, title?: unknown}} RawChapter */
/** @param {unknown} value @returns {value is RawChapter} */
function isRawChapter(value) {
  return matchesFieldTypes(value, RAW_CHAPTER_FIELDS);
}
/** @param {unknown} value @returns {value is {version: 1 | 2, kind: string, chapters: unknown[], text_profile?: unknown}} */
function isIndex(value) {
  return matchesRecord(value, INDEX_CHECKS);
}
/** @param {number} length */
function validFilterLength(length) {
  return [length >= 32, length <= MAX_BIGRAM_FILTER_BYTES, (length & (length - 1)) === 0].every(Boolean);
}
/** @param {string} encoded @returns {Uint8Array} */
function decodeFilter(encoded) {
  let binary;
  try { binary = atob(encoded); }
  catch (_) { throw new Error("全文搜索过滤索引无效"); }
  if (!validFilterLength(binary.length)) throw new Error("全文搜索过滤索引无效");
  const filter=new Uint8Array(binary.length);
  for (let j=0;j<binary.length;j++) filter[j]=binary.charCodeAt(j);
  return filter;
}
/** @param {unknown} value @param {ExpectedChapter | undefined} expected @param {1 | 2} version */
function validateChapter(value,expected,version) {
  if ([!expected, !isRawChapter(value)].some(Boolean))
    throw new Error("全文搜索索引与章节不一致");
  const chapter = /** @type {RawChapter} */ (value);
  const reference = /** @type {ExpectedChapter} */ (expected);
  if ([chapter.index !== reference.index, chapter.path !== reference.path].some(Boolean))
    throw new Error("全文搜索索引与章节不一致");
  if ([version === 2, chapter.bf !== undefined].every(Boolean)) {
    chapter.bigramFilter=decodeFilter(String(chapter.bf));delete chapter.bf;
  }
  chapter.title=reference.title || `章节 ${reference.index}`;
}
/** @param {unknown} data @param {ExpectedChapter[]} chapters @param {string | undefined} [textProfile] @returns {IndexedChapter[]} */
export function validateIndex(data,chapters,textProfile) {
  if (!isIndex(data) || data.chapters.length !== chapters.length) throw new Error("全文搜索索引不完整，请重试");
  if (![SUPPORTED_TEXT_PROFILES.has(textProfile), data.text_profile === textProfile].every(Boolean))
    throw new Error("全文搜索索引文本格式不一致，请重试");
  for (let i=0;i<chapters.length;i++) validateChapter(data.chapters[i],chapters[i],data.version);
  // The loop checks every entry (including holes) and normalizes it in place.
  return /** @type {IndexedChapter[]} */ (data.chapters);
}
