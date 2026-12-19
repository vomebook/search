// Bounded scheduling hints, not PDF parsing or page identities.
export const PDF_ADAPTIVE_CHUNK_BYTES = 16384;
export const PDF_DEFAULT_CHUNK_BYTES = 262144;
export const PDF_LARGE_FLAT_CHUNK_BYTES = 32768;
const PDF_LARGE_FLAT_HEADER_BYTES = 65536;
const PDF_LARGE_FLAT_DICTIONARY_BYTES = 15000;
const PDF_MIN_SPARSE_PAGES = 128;

/** @param {Uint8Array} bytes */
function decodeExtendedHeader(bytes) {
  return new TextDecoder("latin1").decode(bytes.subarray(0, Math.min(bytes.length, PDF_LARGE_FLAT_HEADER_BYTES)));
}

/** @param {string} head */
function isNonLinearizedPdfHead(head) {
  return [head.startsWith("%PDF-"), !/\/Linearized\b/.test(head.slice(0, 1024))].every(Boolean);
}

/** @param {Uint8Array} bytes @param {number} tailBegin @param {number} chunkSize */
export function adjacentXrefChunkStart(bytes, tailBegin, chunkSize) {
  // Only the final complete trailer can suggest reading the one missing
  // adjacent chunk. PDF.js still locates and parses the cross-reference table.
  if ([chunkSize !== PDF_DEFAULT_CHUNK_BYTES, tailBegin < 2 * chunkSize,
    !(bytes instanceof Uint8Array), bytes.length < 16].some(Boolean)) return 0;
  const eof = new TextDecoder("latin1").decode(bytes.subarray(-2048));
  const match = /(?:^|[\r\n])[\t ]*startxref[\t\r\n ]+(\d{1,15})[\t\r\n ]+%%EOF[\t\r\n ]*$/.exec(eof);
  if (!match) return 0;
  const at = Number(match[1]);
  const begin = tailBegin - chunkSize;
  return at >= begin && at < tailBegin ? begin : 0;
}

/** @param {Uint8Array} bytes @param {number} total @param {number} chunkSize */
export function firstPageSectionEnd(bytes, total, chunkSize) {
  // A bounded scheduling hint, not a PDF parser. Only a direct, internally
  // consistent first-object linearization dictionary can justify first-page
  // lookahead. PDF.js remains the authority for all content and rendering.
  // Keep this section disjoint from the already scheduled two-chunk tail.
  if (total <= chunkSize * 6) return 0;
  const header = new TextDecoder("latin1").decode(bytes.subarray(0, 4096));
  const object = /** @type {(RegExpExecArray & [string, string]) | null} */ (/\b\d+\s+\d+\s+obj\s*<<([^]*?)>>/.exec(header));
  if (!object) return 0;
  if ([object.index > 1024, !/\/Linearized\s+1(?:\.0+)?(?=[\s/>]|$)/.test(object[1])].some(Boolean)) return 0;
  /** @param {string} name */
  const integer = name => {
    const match = new RegExp("/" + name + "\\s+(\\d+)(?=[\\s/\\[\\]<>]|$)").exec(object[1]);
    if (!match) return NaN;
    if (/^\s+\d+\s+R\b/.test(object[1].slice(match.index + match[0].length))) return NaN;
    return Number(match[1]);
  };
  const length = integer("L"), end = integer("E"), firstPage = /\/P\s/.test(object[1]) ? integer("P") : 0;
  if ([length !== total, firstPage !== 0, !Number.isSafeInteger(end), end <= chunkSize,
    end >= total, end > chunkSize * 4].some(Boolean)) return 0;
  return Math.min(total, Math.ceil(end / chunkSize) * chunkSize);
}

// A separately downloaded, bounded tail hint can overlap PDF.js's normal
// two-chunk trailer read. It is only a transport hint: no PDF object, page
// count or identity is derived from these bytes. Restrict it to the rare
// large-parent, page-first layout recognized below and to fresh page-one opens.
/** @param {unknown} bytes @param {number} total @param {number} chunkSize */
export function firstPageTailHintStart(bytes, total, chunkSize) {
  if ([!(bytes instanceof Uint8Array), total <= chunkSize * 8,
    !isFirstPageCandidate(bytes,total,chunkSize)].some(Boolean)) return 0;
  const data = /** @type {Uint8Array} */ (bytes);
  const head = new TextDecoder("latin1").decode(data.subarray(0,4096));
  const first = /** @type {(RegExpExecArray & [string, string]) | null} */ (/(?:^|[\r\n])\s*\d+\s+\d+\s+obj\s*<<([^]*?)>>/.exec(head));
  if (!first) return 0;
  const parent = /\/Parent\s+(\d+)\s+\d+\s+R(?=[\s/>]|$)/.exec(first[1]);
  if ([!/\/Type\s*\/Page(?=[\s/>]|$)/.test(first[1]), !parent].some(Boolean)) return 0;
  const parentMatch = /** @type {RegExpExecArray} */ (parent);
  if ([!Number.isSafeInteger(Number(parentMatch[1])), Number(parentMatch[1]) < 2048].some(Boolean)) return 0;
  const tail = Math.floor((total - 1) / chunkSize) * chunkSize - chunkSize;
  return Math.max(chunkSize,tail - chunkSize * 3);
}

// A bounded read-ahead hint only: recognize the first direct image stream in
// the validated opening bytes. It must be complete as a dictionary before
// stream data begins, and its direct length must fit in three more bootstrap
// chunks. PDF.js still resolves the current catalog/page tree and consumes
// original bytes; this never supplies a page identity, total, or decoded image.
/** @param {unknown} bytes @param {number} total @param {number} chunkSize */
export function firstImageSectionEnd(bytes, total, chunkSize) {
  if ([!(bytes instanceof Uint8Array), total <= chunkSize * 6].some(Boolean)) return 0;
  const head = decodeExtendedHeader(/** @type {Uint8Array} */ (bytes));
  if (!isNonLinearizedPdfHead(head)) return 0;
  return scanFirstImageSection(head, total, chunkSize);
}

/** @param {string} head @param {number} total @param {number} chunkSize */
function scanFirstImageSection(head, total, chunkSize) {
  const header = /(?:^|[\r\n])\s*\d+\s+\d+\s+obj\s*<</g;
  let object, scanned = 0, firstPage = null;
  while ((object = header.exec(head)) && scanned++ < 64) {
    const endObject = head.indexOf("endobj", header.lastIndex), stream = /\bstream(?:\r\n|\r|\n)/g;
    stream.lastIndex = header.lastIndex;
    const match = stream.exec(head);
    if (!match || (endObject >= 0 && endObject < match.index)) {
      if (endObject < 0) return 0;
      const body = head.slice(object.index, endObject);
      if (!firstPage && /\/Type\s*\/Page(?=[\s/>]|$)/.test(body)) firstPage = body;
      header.lastIndex = endObject + 6;
      continue;
    }
    const dictionary = head.slice(object.index, match.index);
    const streamEnd = imageScanStreamEnd(dictionary, match);
    if (streamEnd < 0) return 0;
    // Only the first image is a candidate; do not advance past an unlinked one.
    if (isImageStream(dictionary)) return firstReferencedImageEnd(head, object, firstPage, streamEnd, total, chunkSize);
    const next = skipStreamBeforeImage(head, streamEnd);
    if (next < 0) return 0;
    header.lastIndex = next;
  }
  return 0;
}

/** @param {string} dictionary @param {RegExpExecArray} stream */
function imageScanStreamEnd(dictionary, stream) {
  if (!/>>\s*$/.test(dictionary)) return -1;
  const lengths = [...dictionary.matchAll(/\/Length\s+(\d+)(?!\s+\d+\s+R)(?=[\s/>]|$)/g)];
  if (lengths.length !== 1) return -1;
  const length = Number(/** @type {RegExpMatchArray} */ (lengths[0])[1]);
  const streamEnd = stream.index + stream[0].length + length;
  if ([!Number.isSafeInteger(length), length < 1, !Number.isSafeInteger(streamEnd)].some(Boolean)) return -1;
  return streamEnd;
}

/** @param {string} dictionary */
function isImageStream(dictionary) {
  return [/\/Type\s*\/XObject(?=[\s/>]|$)/.test(dictionary),
    /\/Subtype\s*\/Image(?=[\s/>]|$)/.test(dictionary)].every(Boolean);
}

/** @param {string} head @param {number} streamEnd */
function skipStreamBeforeImage(head, streamEnd) {
  // Only cross a previous stream when its direct length and terminators fit
  // completely in the bounded header; never scan binary data for objects.
  if ([streamEnd >= head.length, !/^\s*endstream\b/.test(head.slice(streamEnd))].some(Boolean)) return -1;
  const afterStream = head.indexOf("endobj", streamEnd);
  return afterStream < 0 ? -1 : afterStream + 6;
}

/** @typedef {RegExpExecArray & [string, string, string]} PdfRefMatch */

/** @param {PdfRefMatch | null} ref */
function boundedRef(ref) {
  if (!ref) return null;
  if ([ref[1].length > 15, ref[2].length > 15,
    !Number.isSafeInteger(Number(ref[1])), !Number.isSafeInteger(Number(ref[2]))].some(Boolean)) return null;
  return ref;
}

/** @param {string} head @param {RegExpExecArray} object @param {string | null} firstPage
 * @param {number} streamEnd @param {number} total @param {number} chunkSize */
function firstReferencedImageEnd(head, object, firstPage, streamEnd, total, chunkSize) {
  if ([streamEnd <= chunkSize, streamEnd > chunkSize * 4, streamEnd >= total - chunkSize * 2].some(Boolean)) return 0;
  const id = boundedRef(/** @type {PdfRefMatch | null} */ (/(?:^|[\r\n])\s*(\d+)\s+(\d+)\s+obj\s*<</.exec(object[0])));
  if (!id) return 0;
  const end = Math.ceil(streamEnd / chunkSize) * chunkSize;
  // Do not speculate on an unrelated image. In the already received, bounded
  // prefix, require a page resource dictionary to name this exact image ref.
  // This is still only a hint; PDF.js resolves the real page independently.
  const safe = head.slice(0, object.index);
  const resources = firstPage && boundedRef(/** @type {PdfRefMatch | null} */ (/\/Resources\s+(\d+)\s+(\d+)\s+R(?=[\s/>]|$)/.exec(firstPage)));
  if (!resources) return 0;
  const resourceHeader = new RegExp(String.raw`(?:^|[\r\n])\s*${resources[1]}\s+${resources[2]}\s+obj\s*<<`, "g");
  const matches = [...safe.matchAll(resourceHeader)];
  if (matches.length !== 1) return 0;
  const resource = /** @type {RegExpMatchArray} */ (matches[0]);
  const resourceEnd = safe.indexOf("endobj", resource.index);
  if (resourceEnd < 0) return 0;
  const resourceBody = safe.slice(resource.index, resourceEnd);
  const ref = new RegExp(String.raw`/[^\s/<>\[\]()]+\s+${id[1]}\s+${id[2]}\s+R(?=[\s/>\]]|$)`);
  if ([!/\/XObject(?=[\s/<]|$)/.test(resourceBody), !ref.test(resourceBody)].some(Boolean)) return 0;
  return end;
}

// Extract only conventional direct page references; malformed arrays are not hints.
/** @param {string} text @param {number} minRefs @param {number} maxRefs */
function pageTreeRefs(text, minRefs, maxRefs) {
  const count = /\/Count\s+(\d+)(?!\s+\d+\s+R)(?=[\s/>]|$)/.exec(text);
  const kids = /** @type {(RegExpExecArray & [string, string]) | null} */ (/\/Kids\s*\[([^\]]*)\]/.exec(text));
  if (!count || !kids || Number(count[1]) < PDF_MIN_SPARSE_PAGES) return null;
  const refs = kids[1].match(/\b\d+\s+\d+\s+R\b/g) || [];
  if ([refs.length < minRefs, refs.length > maxRefs, refs.length > Number(count[1]),
    kids[1].replace(/\b\d+\s+\d+\s+R\b/g, '').trim() !== ''].some(Boolean)) return null;
  return refs;
}

/** @param {string} head @param {RegExpExecArray | null} stream @param {(text: string) => boolean} isCandidate */
function hasMatchingPageTreeBeforeStream(head, stream, isCandidate) {
  const objectHeader = /(?:^|[\r\n])\s*\d+\s+\d+\s+obj\s*<</g;
  // Only inspect complete objects before the first stream. A later scan may
  // cross streams only with the separate bounded direct-length checks below.
  const stop = stream ? stream.index : head.length;
  let object;
  while ((object = objectHeader.exec(head)) && object.index < stop) {
    const end = head.indexOf('endobj', objectHeader.lastIndex);
    if ([end < 0, end > stop].some(Boolean)) return false;
    const text = head.slice(object.index, end);
    objectHeader.lastIndex = end + 6;
    if (!/\/Type\s*\/Pages(?=[\s/>]|$)/.test(text)) continue;
    if (isCandidate(text)) return true;
  }
  return false;
}

// This is a scheduling hint, not a PDF parser or a source of page identities.
// For a directly declared large flat /Pages node, PDF.js still validates the
// entire page tree, but its dispersed metadata is cheaper to read in smaller
// chunks. Ambiguous, indirect or compressed structures keep the normal path.
/** @param {unknown} bytes @param {number} total @param {number} fallback */
export function choosePdfRangeChunkSize(bytes, total, fallback = PDF_DEFAULT_CHUNK_BYTES) {
  if ([!(bytes instanceof Uint8Array), !Number.isSafeInteger(total) || total < 8 * 1024 * 1024 ||
      !Number.isSafeInteger(fallback) || fallback !== PDF_DEFAULT_CHUNK_BYTES].some(Boolean)) return fallback;
  const data = /** @type {Uint8Array} */ (bytes);
  const head = new TextDecoder('latin1').decode(data.subarray(0, PDF_ADAPTIVE_CHUNK_BYTES));
  if (!isNonLinearizedPdfHead(head)) return fallback;
  const stream = /\bstream(?:\r\n|\r|\n)/.exec(head);
  if (hasMatchingPageTreeBeforeStream(head, stream, isAdaptivePageTree)) return PDF_ADAPTIVE_CHUNK_BYTES;
  return chooseLargeFlatTreeChunkSize(data, fallback);
}

/** @param {string} text */
function isAdaptivePageTree(text) {
  const refs = pageTreeRefs(text, PDF_MIN_SPARSE_PAGES, 4096);
  if (!refs) return false;
  const numbers = refs.map(ref => Number.parseInt(ref, 10));
  if (!numbers.every(Number.isSafeInteger) || !numbers.every((number, index) =>
    !index || number > /** @type {number} */ (numbers[index - 1]))) return false;
  // Sequential page objects are typically clustered even in flat trees;
  // leave those PDFs on the normal larger chunks.
  return /** @type {number} */ (numbers[numbers.length - 1]) - /** @type {number} */ (numbers[0]) >= refs.length * 2;
}

/** @param {Uint8Array} bytes @param {number} fallback */
function chooseLargeFlatTreeChunkSize(bytes, fallback) {
  const head = decodeExtendedHeader(bytes);
  if (!isNonLinearizedPdfHead(head)) return fallback;
  // Walk only complete direct-length objects. Skip stream bytes exactly; this
  // remains a scheduling hint and PDF.js validates every real page object.
  let cursor = head.indexOf('\n') + 1;
  const line = /(?:^|[\r\n])\s*\d+\s+\d+\s+obj\s*<</g;
  for (let scanned = 0; scanned < 64; scanned++) {
    const begin = largeFlatDictionaryStart(head, line, cursor);
    if (begin < 0) return fallback;
    const pos = largeFlatDictionaryEnd(head, begin);
    if (pos < 0) return fallback;
    const dictionary = head.slice(begin, pos - 2);
    // Avoid interpreting strings, comments or nested dictionaries as a direct
    // Length/Pages field. The original detector handles its own old cases.
    const simpleDictionary = /^[^()%<>]*$/.test(dictionary);
    const suffix = head.slice(pos);
    const stream = /^\s*stream(?:\r\n|\r|\n)/.exec(suffix);
    if (stream) {
      cursor = skipLargeFlatStream(head, dictionary, simpleDictionary, pos, stream);
      if (cursor < 0) return fallback;
      continue;
    }
    const closing = /^\s*endobj(?=[\s]|$)/.exec(suffix);
    if (!closing) return fallback;
    if ([simpleDictionary, /\/Type\s*\/Pages(?=[\s/>]|$)/.test(dictionary)].every(Boolean)) {
      if (!hasDirectPageTreeFields(dictionary)) return fallback;
      if (isSparseLargeFlatTree(dictionary)) return PDF_LARGE_FLAT_CHUNK_BYTES;
    }
    cursor = pos + closing[0].length;
  }
  return fallback;
}

/** @param {string} head @param {RegExp} line @param {number} cursor */
function largeFlatDictionaryStart(head, line, cursor) {
  line.lastIndex = Math.max(0, cursor - 1);
  const object = line.exec(head);
  if (!object) return -1;
  if (line.lastIndex - object.index > 4096) return -1;
  const gap = object.index < cursor ? '' : head.slice(cursor, object.index);
  if (gap.replace(/%[^\r\n]*/g, '').trim()) return -1;
  return line.lastIndex;
}

/** @param {string} head @param {number} begin */
function largeFlatDictionaryEnd(head, begin) {
  let pos = begin, depth = 1;
  while (pos < head.length && depth) {
    if (head.startsWith('<<', pos)) { depth++; pos += 2; continue; }
    if (head.startsWith('>>', pos)) { depth--; pos += 2; continue; }
    pos = afterDictionaryToken(head, pos);
    if (pos < 0) return -1;
  }
  if (depth || pos - begin > PDF_LARGE_FLAT_DICTIONARY_BYTES) return -1;
  return pos;
}

/** @param {string} head @param {number} pos */
function afterDictionaryToken(head, pos) {
  const token = head[pos];
  if (token === '(') return afterLiteralString(head, pos);
  const delimiter = token === '<' ? '>' : token === '%' ? '\n' : '';
  return delimiter ? afterTokenDelimiter(head, pos, delimiter) : pos + 1;
}

/** @param {string} head @param {number} pos @param {string} delimiter */
function afterTokenDelimiter(head, pos, delimiter) {
  const close = head.indexOf(delimiter, pos + 1);
  return close < 0 ? -1 : close + 1;
}

/** @param {string} head @param {number} pos */
function afterLiteralString(head, pos) {
  let nested = 1;
  pos++;
  while (pos < head.length && nested) {
    if (head[pos] === '\\') { pos += 2; continue; }
    if (head[pos] === '(') nested++;
    else if (head[pos] === ')') nested--;
    pos++;
  }
  return nested ? -1 : pos;
}

/** @param {string} head @param {string} dictionary @param {boolean} simpleDictionary
 * @param {number} pos @param {RegExpExecArray} stream */
function skipLargeFlatStream(head, dictionary, simpleDictionary, pos, stream) {
  // Arrays/dictionaries may contain a misleading nested /Length token.
  // Only a flat scalar stream dictionary can justify skipping bytes.
  if ([!simpleDictionary, /[\[\]{}]/.test(dictionary)].some(Boolean)) return -1;
  const lengths = [...dictionary.matchAll(/\/Length\s+(\d+)(?!\s+\d+\s+R)(?=[\s/>]|$)/g)];
  if ([lengths.length !== 1, (dictionary.match(/\/Length(?=[\s/>]|$)/g) || []).length !== 1].some(Boolean)) return -1;
  const length = Number(/** @type {RegExpMatchArray} */ (lengths[0])[1]);
  const end = pos + stream[0].length + length;
  if ([!Number.isSafeInteger(length), !Number.isSafeInteger(end), end > head.length].some(Boolean)) return -1;
  const closing = /^\s*endstream\s*endobj(?=[\s]|$)/.exec(head.slice(end));
  return closing ? end + closing[0].length : -1;
}

/** @param {string} dictionary */
function hasDirectPageTreeFields(dictionary) {
  // No arrays other than the single direct Kids array may contribute
  // tokens to the page-tree proof.
  if (["Type", "Count", "Kids"].some(name =>
    (dictionary.match(new RegExp("/" + name + "(?=[\\s/\\[\\]<>]|$)", "g")) || []).length !== 1)) return false;
  const arrays = [...dictionary.matchAll(/\[[^\[\]]*\]/g)];
  return arrays.length === 1 && /\/Kids\s*\[[^\[\]]*\]/.test(dictionary) &&
    !/[\[\]{}]/.test(dictionary.replace(/\[[^\[\]]*\]/g, ''));
}

/** @param {string} dictionary */
function isSparseLargeFlatTree(dictionary) {
  const refs = pageTreeRefs(dictionary, PDF_MIN_SPARSE_PAGES, 4096);
  if (!refs) return false;
  const numbers = refs.map(ref => Number.parseInt(ref, 10));
  const tail = numbers.slice(1);
  const ordered = tail.every((number, index) => [Number.isSafeInteger(number),
    !index || number > /** @type {number} */ (tail[index - 1])].every(Boolean));
  const firstNumber = /** @type {number} */ (numbers[0]);
  if ([!Number.isSafeInteger(firstNumber), !ordered, tail.includes(firstNumber)].some(Boolean)) return false;
  const min = Math.min(...numbers), max = Math.max(...numbers);
  return max - min >= refs.length * 2;
}

// A scheduling hint only: PDF.js still parses and validates the original tree.
// Recognize a bounded large two-child root (cover plus remaining subtree),
// without inspecting stream contents or scanning the entire document.
/** @param {unknown} bytes @param {number} total @param {number} rangeChunkSize */
export function isFirstPageCandidate(bytes, total, rangeChunkSize) {
  if ([!(bytes instanceof Uint8Array), !Number.isSafeInteger(total), total < 8 * 1024 * 1024].some(Boolean)) return false;
  if ([PDF_ADAPTIVE_CHUNK_BYTES, PDF_LARGE_FLAT_CHUNK_BYTES].includes(rangeChunkSize)) return true;
  const head = new TextDecoder("latin1").decode(/** @type {Uint8Array} */ (bytes).subarray(0, PDF_ADAPTIVE_CHUNK_BYTES));
  if (!head.startsWith("%PDF-")) return false;
  const first = /** @type {(RegExpExecArray & [string, string]) | null} */ (/(?:^|[\r\n])\s*\d+\s+\d+\s+obj\s*<<([^]*?)>>/.exec(head.slice(0, 4096)));
  const stream = /\bstream(?:\r\n|\r|\n)/.exec(head);
  if (first && /\/Linearized\s+1(?:\.0+)?(?=[\s/>]|$)/.test(first[1])) {
    // A bad linearization length refuses staging even if a later tree matches.
    return hasPlausibleLinearizedLength(first[1], total);
  }
  if (first && hasLargeParentFirstPage(head, first, stream)) return true;
  return hasMatchingPageTreeBeforeStream(head, stream, text => !!pageTreeRefs(text, 2, 2));
}

/** @param {string} dictionary @param {number} total */
function hasPlausibleLinearizedLength(dictionary, total) {
  const length = /\/L\s+(\d+)(?!\s+\d+\s+R)(?=[\s/>]|$)/.exec(dictionary);
  return [!!length, Number.isSafeInteger(Number(length?.[1])), Number(length?.[1]) > 0,
    Number(length?.[1]) <= total].every(Boolean);
}

// Some large PDFs begin with a page dictionary but put their edited page
// tree at the end. An indirect parent number is only a hint that the
// tree may be expensive; never use it to infer which page this object is,
// or to publish a count. The staged worker still asks PDF.js for page one
// and performs the same last-page validation and recovery as every other
// staged candidate. An ambiguous or incomplete first object stays normal.
/** @param {string} head @param {RegExpExecArray & [string, string]} first @param {RegExpExecArray | null} stream */
function hasLargeParentFirstPage(head, first, stream) {
  if ([first.index >= 1024, stream && stream.index <= first.index + first[0].length,
    !/\/Type\s*\/Page(?=[\s/>]|$)/.test(first[1])].some(Boolean)) return false;
  const parent = /\/Parent\s+(\d+)\s+(\d+)\s+R(?=[\s/>]|$)/.exec(first[1]);
  const end = head.indexOf("endobj", first.index + first[0].length);
  if (!parent) return false;
  if ([!Number.isSafeInteger(Number(parent[1])), Number(parent[1]) < 2048,
    !Number.isSafeInteger(Number(parent[2]))].some(Boolean)) return false;
  return isCompleteFirstPageObject(head, first.index, end, stream);
}

/** @param {string} head @param {number} begin @param {number} end @param {RegExpExecArray | null} stream */
function isCompleteFirstPageObject(head, begin, end, stream) {
  if ([end < 0, end >= 4096, stream && end >= stream.index].some(Boolean)) return false;
  const pageObject = head.slice(begin, end);
  return [/>>\s*$/.test(pageObject), /\/Contents(?=[\s/\[>]|$)/.test(pageObject),
    /\/Resources(?=[\s/<>]|$)/.test(pageObject)].every(Boolean);
}
