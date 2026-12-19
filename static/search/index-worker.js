/* global compareCodepoints, tokenizeParts, tokenize, isChineseToken, fuzzyDistanceBudget, literalSearch, intersectCandidateLists */
importScripts("./worker/domain/text.js");
importScripts("./worker/domain/intersection.js");

/** Decoded values remain untrusted: compact corpora historically preserve unusual field values. @typedef {{Repo: unknown, File: unknown, Extension: unknown, Folder: unknown[], Size: unknown, HasTxt: boolean}} SearchRecord */
/** Raw request values are deliberately not validated by the legacy protocol. @typedef {{q?: unknown, exact?: unknown, searchFolders?: unknown, repos?: unknown, extensions?: unknown, folders?: unknown, folderSelfs?: unknown, folderSubtrees?: unknown, folderMatchMode?: unknown, minSize?: unknown, maxSize?: unknown, page?: unknown, pageSize?: unknown, anchorId?: unknown, sort?: unknown, repo?: unknown, path?: unknown, txtOnly?: unknown, readerOnly?: unknown, randomValue?: unknown}} SearchParams */
/** @typedef {{generation: number, cancelled: boolean}} SearchJob */
/** @typedef {{name: string, count: number}} CountEntry */
/** @typedef {{count: number, repos: CountEntry[], extensions: CountEntry[], extensionsByRepo: Record<string, CountEntry[]>, reader: {available: boolean, count: number, byRepo: Record<string, number>}}} SearchMetadata */
/** @typedef {number[] | Uint32Array} Posting */
/** @typedef {Record<string, Posting>} PostingIndex */
/** @typedef {{posting: Posting, repoMatches: CountEntry[]}} ExactSeed */
/** @typedef {{test(text: string): boolean, literal?: string}} WildcardMatcher */
/** @typedef {(index: number) => boolean} RecordFilter */
/** @typedef {Map<number, string[]>} VocabularyByLength */
/** @typedef {{keys: string[], next: number, byLength: VocabularyByLength}} VocabularyBuild */
/** @typedef {{keys: string[], next: number}} PostingCompaction */
/** @typedef {{next: number, all: PostingIndex, files: PostingIndex, folderTokens: Map<string, {parts: ReturnType<typeof tokenizeParts>, units: number}>, folderUnits: number, folderParts: WeakMap<unknown[], ReturnType<typeof tokenizeParts>>, allVocab?: VocabularyBuild, filesVocab?: VocabularyBuild, allCompaction?: PostingCompaction, filesCompaction?: PostingCompaction}} FulltextBuild */
/** @typedef {{name: string, path: string, children: DirectoryNode[], count: number, isRoot?: boolean, hasDirectFiles: boolean, hasChildren?: boolean, showSelfToggle?: boolean}} DirectoryNode */
/** @typedef {{tree: DirectoryNode[], nodes: Record<string, DirectoryNode>, files: Record<string, number[]>, canonicalPaths: boolean}} DirectoryIndex */

const WORKER_PROTOCOL_VERSION = 1;
const MAX_PAGE_SIZE = 500;
const MAX_CORPUS_COMPRESSED_BYTES = 32 * 1024 * 1024;
const MAX_CORPUS_EXPANDED_BYTES = 256 * 1024 * 1024;
const SORT_PRECOMPUTE_DELAY_MS = 1000;
// Bump when matching, filtering, collation or public record semantics change.
const SEARCH_SEMANTICS_VERSION = "worker-search-v8";
const corpusInstance = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
// Numeric epochs invalidate in-flight work even when the content stamp repeats.
let corpusVersion = { generation: 0, snapshotGeneration: `worker:${corpusInstance}:0` };

/** @type {SearchRecord[]} */
let records = [];
/** @type {string[]} */
let recordIds = [];
/** @type {WeakMap<Partial<SearchRecord>, {file: string, repo: string, folder: string}>} */
let recordSearchFields = new WeakMap();
/** @type {[unknown, string][]} */
const EMPTY_FOLDER_ENTRIES = [[undefined, ""], [null, ""], [false, ""], [0, ""], [NaN, ""], ["", ""]];
/** @type {Map<unknown, string>} */
const EMPTY_FOLDER_CACHE = new Map(EMPTY_FOLDER_ENTRIES);
/** @type {Map<unknown, string>} */
let folderSearchLowerCache = new Map(EMPTY_FOLDER_CACHE);

/**
 * @template T
 * @param {unknown} condition @param {T} yes @param {T} no @returns {T}
 */
function choose(condition, yes, no) { return /** @type {T} */ ([no, yes][Number(Boolean(condition))]); }

/**
 * @template T
 * @param {unknown} condition @param {() => T} yes @param {() => T} no @returns {T}
 */
function chooseLazy(condition, yes, no) {
  const pick = /** @type {() => T} */ ([no, yes][Number(Boolean(condition))]);
  return /** @type {T} */ (pick());
}

/**
 * @template T
 * @param {T | null | undefined} value @param {T} fallback @returns {T}
 */
function firstValue(value, fallback) { return /** @type {T} */ ([value, fallback][Number(!value)]); }

/**
 * @template T
 * @param {T | undefined} value @param {T} fallback @returns {T}
 */
function defined(value, fallback) { return /** @type {T} */ ([fallback, value][Number(value !== undefined)]); }

/**
 * @template T
 * @param {T | null | undefined} value @param {T} fallback @returns {T}
 */
function nullish(value, fallback) { return /** @type {T} */ ([value, fallback][Number(value === null) + Number(value === undefined)]); }

/** @param {unknown[]} values @returns {boolean} */
function anyTrue(values) { return values.some(Boolean); }

/** @param {unknown[]} values @returns {boolean} */
function allTrue(values) { return values.every(Boolean); }

/** @param {Array<() => unknown>} checks @returns {boolean} */
function anyOf(checks) { return checks.some(check => Boolean(check())); }

/** @param {Array<() => unknown>} checks @returns {boolean} */
function allOf(checks) { return checks.every(check => Boolean(check())); }
let metadata = emptyMetadata();
/** @type {PostingIndex | null} */
let wordIndex = null;
/** @type {PostingIndex | null} */
let wordIndexFilesOnly = null;
/** @type {VocabularyByLength} */
let vocabByLength = new Map();
/** @type {VocabularyByLength} */
let vocabByLengthFilesOnly = new Map();
/** @type {Map<string, number[]>} */
const searchOrderCache = new Map();
const SEARCH_ORDER_CACHE_MAX = 8;
/** @type {Map<string, number[] | null>} */
const asciiSeedCache = new Map();
const ASCII_SEED_CACHE_MAX = 8;
// Bound temporary membership allocation for dense-order reuse.
const SORT_REUSE_MAX_INDICES = 65536;
const EXACT_INDEX_MAX_INDICES = 65536;
const EXACT_INDEX_LOOKAHEAD_MAX_TERMS = 4;
const EXACT_INDEX_LOOKAHEAD_MAX_TERM_UNITS = 16;
const EXACT_INDEX_LOOKAHEAD_MAX_INDICES = 4096;
/** @type {WeakMap<number[], object>} */
let searchAnchorOwners = new WeakMap();
/** @type {Map<object, Map<string, number>>} */
const searchAnchorCache = new Map();
const SEARCH_ANCHOR_ORDER_MAX = 8;
const SEARCH_ANCHOR_PER_ORDER_MAX = 8;
const SEARCH_ANCHOR_KEY_MAX = 4096;
/** @type {number[]} */
let recordIndices = [];
/** @type {Record<string, number[]>} */
let repoRecordIndices = Object.create(null);
/** @type {Record<string, number[]>} */
let extensionRecordIndices = Object.create(null);
// Unusual compact metadata retains its legacy field-coercion and error path;
// only ordinary string fields can use the repository-only wildcard proof.
let repoWildcardProofSafe = false;
let extensionSearchProofSafe = false;
/** @type {number[]} */
let readerRecordIndices = [];
/** @type {Record<string, number[]>} */
let repoReaderRecordIndices = Object.create(null);
/** @type {number[]} */
let sortedByName = [];
/** @type {number[]} */
let sortedBySize = [];
/** @type {Record<string, number[]>} */
let repoSortedByName = Object.create(null);
/** @type {Record<string, number[]>} */
let repoSortedBySize = Object.create(null);
let nameOrderReady = false;
let sizeOrderReady = false;
/** @type {number | null} */
let sortBuildTimer = null;
/** @type {number | null} */
let fulltextBuildTimer = null;
/** @type {FulltextBuild | null} */
let fulltextBuild = null;
/** @type {Map<unknown, SearchJob>} */
const searchJobs = new Map();
/** @type {MessageChannel | null} */
let indexYieldChannel = null;
/** @type {MessageChannel | null} */
let fulltextScheduleChannel = null;
/** @type {(() => void) | null} */
let fulltextScheduleCallback = null;
let fulltextScheduleEpoch = 0;
let fulltextSchedulePending = false;
/** @type {Array<() => void>} */
const indexYieldQueue = [];
const FULLTEXT_BATCH_RECORDS = 256;
const FULLTEXT_BATCH_MS = 8;
const FULLTEXT_COMPACT_BATCH_TOKENS = 4096;
const FULLTEXT_FOLDER_CACHE_MAX = 64;
const FULLTEXT_FOLDER_CACHE_UNITS = 65536;
/** @type {Map<string, DirectoryIndex>} */
const directoryIndexes = new Map();
const DIRECTORY_INDEX_MAX = 4;
const FOLDER_SEARCH_MAX = 4096;
// Only formats readable from the original file belong in this pool. Ebooks
// requiring a chapter manifest are supplied separately by the asset sidecar.
const NATIVE_READER_EXTENSIONS = new Set([
  "pdf", "djvu", "html", "htm",
  "txt", "md", "markdown", "vcf", "ini", "jpg", "jpeg", "png", "gif", "bmp",
  "webp", "mp3", "mp4", "wav", "m4a", "flac", "mov", "mpga",
  "wma", "ape", "amr", "swf"
]);

/** @returns {SearchMetadata} */
function emptyMetadata() {
  return { count: 0, repos: [], extensions: [], extensionsByRepo: {}, reader: { available: false, count: 0, byRepo: {} } };
}

/** @param {unknown} folders */
function getFolderSearchLower(folders) {
  const cached = folderSearchLowerCache.get(folders);
  if (cached !== undefined) return cached;
  const lower = (/** @type {any} */ (folders)).join("/").toLowerCase();
  folderSearchLowerCache.set(folders, lower);
  return lower;
}

/** @param {Partial<SearchRecord>} record */
function getRecordSearchFields(record) {
  let fields = recordSearchFields.get(record);
  if (fields) return fields;
  fields = {
    file: (String(firstValue(record.File, "")) + choose(Boolean(record.Extension), "." + String(record.Extension), "")).toLowerCase(),
    repo: String(firstValue(record.Repo, "")).toLowerCase(),
    folder: getFolderSearchLower(record.Folder),
  };
  recordSearchFields.set(record, fields);
  return fields;
}

/** @param {FulltextBuild} build @param {string} text */
function folderTokenParts(build, text) {
  const cached = build.folderTokens.get(text);
  if (cached) {
    build.folderTokens.delete(text);
    build.folderTokens.set(text, cached);
    return cached.parts;
  }
  const parts = tokenizeParts(text);
  const units = text.length + parts.alpha.concat(parts.chinese).reduce((sum, token) => sum + token.length, 0);
  if (units <= FULLTEXT_FOLDER_CACHE_UNITS) {
    while (anyTrue([build.folderTokens.size >= FULLTEXT_FOLDER_CACHE_MAX, build.folderUnits + units > FULLTEXT_FOLDER_CACHE_UNITS])) {
      const key = /** @type {string} */ (build.folderTokens.keys().next().value);
      build.folderUnits -= /** @type {{units: number}} */ (build.folderTokens.get(key)).units;
      build.folderTokens.delete(key);
    }
    build.folderTokens.set(text, {parts, units});
    build.folderUnits += units;
  }
  return parts;
}

const EDIT_DISTANCE_ONE_RESULTS = /** @type {const} */ ([0, 1, 999]);

/** @param {string} s1 @param {string} s2 @returns {number} */
function editDistanceOne(s1, s2) {
  const lengthDelta = s1.length - s2.length;
  if (lengthDelta === 0) {
    let differences = 0;
    for (let i = 0; i < s1.length; i++) differences += +(s1.charCodeAt(i) !== s2.charCodeAt(i));
    return /** @type {number} */ (EDIT_DISTANCE_ONE_RESULTS[Math.min(differences, 2)]);
  }
  const pair = /** @type {[string, string]} */ ([s1, s2]);
  const flip = Number(lengthDelta > 0);
  const shorter = /** @type {string} */ (pair[flip]);
  const longer = /** @type {string} */ (pair[1 - flip]);
  let i = 0;
  while (shorter.charCodeAt(i) === longer.charCodeAt(i)) i++;
  for (let j = i; j < shorter.length; j++) if (shorter.charCodeAt(j) !== longer.charCodeAt(j + 1)) return 999;
  return 1 + 998 * Number(Math.abs(lengthDelta) > 1);
}

/** @param {string} s1 @param {string} s2 @param {number} maxDist */
function editDistance(s1, s2, maxDist) {
  const lengthDelta = s1.length - s2.length;
  if (Math.abs(lengthDelta) > maxDist) return 999;
  // A one-edit budget only admits equal-length substitution or one indel.
  if (maxDist === 1) return editDistanceOne(s1, s2);
  // One reused row keeps the bounded edit-distance cost allocation-free.
  const prev = /** @type {number[]} */ ([...Array(s2.length + 1).keys()]);
  for (let i = 0; i < s1.length; i++) {
    let diagonal = /** @type {number} */ (prev[0]);
    prev[0] = i + 1;
    let rowMin = i + 1;
    for (let j = 0; j < s2.length; j++) {
      const up = /** @type {number} */ (prev[j + 1]);
      const value = Math.min(up + 1, /** @type {number} */ (prev[j]) + 1, diagonal + Number(s1[i] !== s2[j]));
      prev[j + 1] = value;
      diagonal = up;
      rowMin = Math.min(rowMin, value);
    }
    if (rowMin > maxDist) return 999;
  }
  return /** @type {number} */ (prev[s2.length]);
}

let fuzzyTokenSource = "";
/** @type {string[]} */
let fuzzyTokenChars = [];
let fuzzyTokenLength = 0;

/** @param {string} token @param {string} word @param {number} maxDist */
function couldBeFuzzy(token, word, maxDist) {
  // The caller already restricted the length (including Chinese bigrams).
  if (token.length < 4) return true;
  // Reuse the token's code-point list across candidate words instead of
  // rebuilding a fresh multiset and key list for every word.
  if (token !== fuzzyTokenSource) {
    fuzzyTokenSource = token;
    fuzzyTokenChars = Array.from(token);
    fuzzyTokenLength = fuzzyTokenChars.length;
  }
  const remaining = fuzzyTokenChars.slice();
  let diff = 0;
  let matched = 0;
  for (const ch of word) {
    const index = remaining.indexOf(ch);
    if (index < 0) {
      diff += 1;
    } else {
      remaining[index] = "";
      matched += 1;
    }
  }
  diff += fuzzyTokenLength - matched;
  return diff <= 2 * maxDist;
}

/** @param {string} literal */
function escapeWildcardLiteral(literal) {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** @param {string} pattern @returns {WildcardMatcher} */
function compileFixedQuestionMatcher(pattern) {
  const tokens = Array.from(pattern);
  const fixed = new RegExp(tokens.map(char => char === "?" ? "." : escapeWildcardLiteral(char)).join(""), "i");
  const required = tokens.length < 128 ? [] : Array.from(new Set(tokens.filter(char => char !== "?")))
    .map(char => new RegExp(escapeWildcardLiteral(char), "i"));
  const pair = /[\uD800-\uDBFF][\uDC00-\uDFFF]/;
  /** @type {RegExp | undefined} */
  let codepointFixed;
  return {test(text) {
    if (text.length > 4096) for (const literal of required) if (!literal.test(text)) return false;
    if (!pair.test(text)) return fixed.test(text);
    if (!codepointFixed) {
      // Use legacy /i, but prohibit boundaries inside surrogate pairs. The
      // guard makes the pair and dot alternatives mutually exclusive at each
      // valid position, so there is no variable-width wildcard backtracking.
      const boundary = String.raw`(?!(?<=[\uD800-\uDBFF])[\uDC00-\uDFFF])`;
      const dot = `(?:${pair.source}|.)` + boundary;
      const source = tokens.map(char => char === "?" ? dot : escapeWildcardLiteral(char)
        + (/^[\uD800-\uDBFF]$/.test(char) ? boundary : "")).join("");
      codepointFixed = new RegExp(boundary + source, "i");
    }
    return codepointFixed.test(text);
  }};
}

/** @param {string} pattern @returns {WildcardMatcher} */
function compileQuestionRunMatcher(pattern) {
  // Stars may match nothing; questions require adjacent non-newline code points.
  const requiredLength = pattern.replace(/\*/g, "").length;
  return {test(text) {
    if (text.length < requiredLength) return false;
    let run = 0;
    for (let i = 0; i < text.length; i++) {
      const code = nullish(text.codePointAt(i), 0);
      if (code > 0xffff) i++;
      if (anyTrue([code === 10, code === 13, code === 0x2028, code === 0x2029])) run = 0;
      else if (++run >= requiredLength) return true;
    }
    return false;
  }};
}

/** @param {string} core @returns {WildcardMatcher} */
function compileOrderedStarMatcher(core) {
  // Match literal chunks in leftmost order within a single regex-dot line.
  // Searching each escaped chunk separately avoids wildcard backtracking.
  const chunks = core.split(/\*+/).map(part => new RegExp(escapeWildcardLiteral(part), "ig"));
  return {test(text) {
    if (chunks.some(chunk => { chunk.lastIndex = 0; return !chunk.test(text); })) return false;
    let start = 0;
    while (true) {
      const term = /[\n\r\u2028\u2029]/g;
      term.lastIndex = start;
      const foundTerm = term.exec(text);
      const end = chooseLazy(Boolean(foundTerm), () => /** @type {RegExpExecArray} */ (foundTerm).index, () => text.length);
      const line = text.slice(start, end);
      let position = 0;
      const matched = chunks.every(chunk => {
        chunk.lastIndex = position;
        if (!chunk.exec(line)) return false;
        position = chunk.lastIndex;
        return true;
      });
      if (matched) return true;
      if (!foundTerm) return false;
      start = end + 1;
    }
  }};
}

/** @param {string} pattern @param {string} core @returns {WildcardMatcher} */
function compileStarMatcher(pattern, core) {
  // Boundary stars may match zero characters in substring matching. Escaping
  // every remaining literal keeps regex work bounded and preserves /i rules.
  if (!core) return compileGlobMatcher(pattern, false);
  if (!core.includes("*")) {
    const matcher = /** @type {RegExp & {literal?: string}} */ (new RegExp(escapeWildcardLiteral(core), "i"));
    if (/^[a-z0-9.]+$/i.test(core)) matcher.literal = core.toLowerCase();
    return matcher;
  }
  if (!/[\n\r\u2028\u2029]/.test(core)) return compileOrderedStarMatcher(core);
  return compileGlobMatcher(pattern, false);
}

/** @param {string} core */
function fixedBoundaryQuestionPattern(core) {
  // One star separating a boundary run of questions from fixed literals is
  // equivalent to fixed-width dots in an unanchored search.
  const parts = core.split(/\*+/);
  if (parts.length !== 2) return null;
  const [left, right] = /** @type {[string, string]} */ (parts);
  if (anyTrue([allTrue([/^\?+$/.test(left), !right.includes("?")]), allTrue([/^\?+$/.test(right), !left.includes("?")])])) return left + right;
  return null;
}

/** @param {string} pattern @returns {WildcardMatcher} */
function compileWildcardMatcher(pattern) {
  const normalized = String(firstValue(pattern, ""));
  const core = normalized.replace(/^\*+|\*+$/g, "");
  const stars = normalized.includes("*");
  // Python's Unicode case-insensitive matcher equates Kelvin sign and long s
  // with ASCII k and s. JS non-unicode regex deliberately does not. Handle
  // these one-literal edge patterns without changing other /i rules.
  if (allTrue([stars, /^[Kſ]$/.test(core)])) return new RegExp(chooseLazy(core === "K", () => "[kK]", () => "[sſ]"), "i");
  if (!normalized.includes("?")) return compileStarMatcher(normalized, core);
  if (/^[*?]+$/.test(normalized)) return compileQuestionRunMatcher(normalized);
  if (!stars) return compileFixedQuestionMatcher(normalized);
  const fixed = fixedBoundaryQuestionPattern(core);
  return chooseLazy(fixed === null, () => compileGlobMatcher(normalized, true), () => compileFixedQuestionMatcher(/** @type {string} */ (fixed)));
}

/** @param {string[]} tokens @param {(boolean | null)[]} mask @param {string} char @param {Uint8Array} previous @param {Uint8Array} current */
function advanceWildcardRow(tokens, mask, char, previous, current) {
  const dot = allTrue([char !== "\n", char !== "\r", char !== "\u2028", char !== "\u2029"]);
  const toNumber = Number; // One global lookup per row, not per token.
  current[0] = 1;
  for (let j = 0; j < tokens.length; j++) {
    if (tokens[j] === "*") {
      current[j + 1] = toNumber(current[j] || (dot && previous[j + 1]));
    } else {
      current[j + 1] = toNumber(previous[j] && (tokens[j] === "?" ? dot : mask[j]));
    }
  }
}

/** @param {string} pattern @param {boolean} questions @returns {WildcardMatcher} */
function compileGlobMatcher(pattern, questions) {
  const collapsed = pattern.replace(/\*+/g, "*");
  // Star-only patterns keep their legacy UTF-16 literal matching.
  const tokens = chooseLazy(questions, () => Array.from(collapsed), () => collapsed.split(""));
  const literals = tokens.map(char => chooseLazy(anyTrue([char === "*", char === "?"]), () => null,
    () => new RegExp("^" + escapeWildcardLiteral(char) + "$", "i")));
  const required = Array.from(new Set(tokens.filter(char => allTrue([char !== "*", char !== "?"]))))
    .map(char => new RegExp(escapeWildcardLiteral(char), "i"));
  /** @type {Map<string, (boolean | null)[]>} */
  const masks = new Map();
  /** @param {string} char */
  function literalMask(char) {
    let mask = masks.get(char);
    if (!mask) {
      mask = literals.map(regex => regex && regex.test(char));
      if (masks.size >= 512) masks.clear();
      masks.set(char, mask);
    }
    return mask;
  }
  return { test(text) {
    // Reject fields missing a mandatory literal before allocating DP rows.
    if (required.some(regex => !regex.test(text))) return false;
    // Substring glob matching in O(pattern length * text length), without
    // backtracking. For question globs, each row consumes one code point.
    let previous = new Uint8Array(tokens.length + 1);
    let current = new Uint8Array(tokens.length + 1);
    previous[0] = 1;
    for (let j = 0; allTrue([j < tokens.length, tokens[j] === "*"]); j++) previous[j + 1] = 1;
    if (previous[tokens.length]) return true;
    for (let i = 0; i < text.length;) {
      const width = chooseLazy(allTrue([questions, nullish(text.codePointAt(i), 0) > 0xffff]), () => 2, () => 1);
      const char = chooseLazy(width === 2, () => text.slice(i, i + 2), () => text.charAt(i));
      i += width;
      advanceWildcardRow(tokens, literalMask(char), char, previous, current);
      if (current[tokens.length]) return true;
      [previous, current] = [current, previous];
    }
    return false;
  }};
}

/** @param {string} query @param {SearchParams} params */
function isExactSearch(query, params) {
  // An implicit literal query can still use fuzzy matching if it is one
  // ASCII term joined by common separators. Explicit exact always wins.
  return anyTrue([Boolean(params.exact), allTrue([literalSearch(query), !/^[a-z0-9]+(?:[._-][a-z0-9]+)+$/i.test(query)])]);
}

/** @param {unknown} input @returns {SearchRecord[]} */
function decodeSearchPayload(input) {
  if (anyTrue([!input, typeof input !== "object"])) throw protocolError("INVALID_CORPUS", "Search corpus must be an object");
  const data = /** @type {{v?: unknown, rp?: unknown[], fd?: unknown[], rc?: unknown[]}} */ (input);
  if (anyTrue([data.v !== 2, !Array.isArray(data.rp), !Array.isArray(data.fd), !Array.isArray(data.rc)])) {
    throw protocolError("UNSUPPORTED_CORPUS", "Expected compact-v2 search corpus");
  }
  /** @type {unknown[]} */
  const repos = /** @type {unknown[]} */ (data.rp);
  /** @type {unknown[]} */
  const folders = /** @type {unknown[]} */ (data.fd);
  /** @type {unknown[]} */
  const rows = /** @type {unknown[]} */ (data.rc);
  return rows.map((item) => {
    if (anyOf([() => !Array.isArray(item), () => /** @type {unknown[]} */ (item).length < 6])) {
      return { Repo: "", File: "", Extension: "", Folder: [], Size: "", HasTxt: false };
    }
    /** @type {unknown[]} */
    const values = /** @type {unknown[]} */ (item);
    const repoIndex = values[0];
    const folderIndex = values[3];
    return {
      Repo: chooseLazy(allOf([
        () => Number.isInteger(repoIndex),
        () => repos[/** @type {number} */ (repoIndex)] !== undefined
      ]), () => repos[/** @type {number} */ (repoIndex)], () => ""),
      File: firstValue(values[1], ""),
      Extension: firstValue(values[2], ""),
      Folder: chooseLazy(allOf([
        () => Number.isInteger(folderIndex),
        () => Array.isArray(folders[/** @type {number} */ (folderIndex)])
      ]), () => /** @type {unknown[]} */ (folders[/** @type {number} */ (folderIndex)]), () => []),
      Size: chooseLazy(values[4] === undefined, () => "", () => values[4]),
      HasTxt: !!values[5],
    };
  });
}

/** @param {ReadableStream<Uint8Array>} stream @param {number} limit */
async function readBoundedBytes(stream, limit) {
  const reader = stream.getReader(), chunks = [];
  let size = 0;
  try {
    while (true) {
      const {done, value} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw protocolError("CORPUS_TOO_LARGE", "Search corpus exceeds its size limit");
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel(error).catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  const output = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { output.set(chunk, offset); offset += chunk.byteLength; }
  return output;
}

/** @param {string} url */
async function fetchGzipBytes(url) {
  const response = await fetch(url);
  if (!response.ok) throw protocolError("CORPUS_FETCH_FAILED", "HTTP " + response.status);
  const body = response.body;
  if (anyTrue([!body, typeof DecompressionStream === "undefined"])) {
    throw protocolError("GZIP_UNAVAILABLE", "Streaming gzip decompression is unavailable");
  }
  const declared = response.headers.get("content-length");
  if (allTrue([Boolean(declared), /^\d+$/.test(/** @type {string} */ (declared)), Number(declared) > MAX_CORPUS_COMPRESSED_BYTES])) {
    await /** @type {ReadableStream<Uint8Array>} */ (body).cancel().catch(() => {});
    throw protocolError("CORPUS_TOO_LARGE", "Search corpus exceeds its compressed size limit");
  }
  const compressed = await readBoundedBytes(/** @type {ReadableStream<Uint8Array>} */ (body), MAX_CORPUS_COMPRESSED_BYTES);
  const stream = /** @type {ReadableStream<BufferSource>} */ (new Response(compressed).body).pipeThrough(new DecompressionStream("gzip"));
  return readBoundedBytes(/** @type {ReadableStream<Uint8Array>} */ (stream), MAX_CORPUS_EXPANDED_BYTES);
}

function canFingerprintCorpus() {
  return allOf([() => typeof crypto !== "undefined", () => Boolean(crypto.subtle), () => typeof TextEncoder !== "undefined"]);
}

/** @param {Uint8Array<ArrayBuffer>} bytes */
function corpusFingerprintBytes(bytes) {
  return finishCorpusFingerprint(crypto.subtle.digest("SHA-256", bytes));
}

/** @param {Promise<ArrayBuffer>} contentHash */
async function finishCorpusFingerprint(contentHash) {
  const hash = await contentHash;
  // Keep snapshots isolated across runtime and Unicode-version changes.
  const runtime = typeof navigator !== "undefined" ? navigator.userAgent : "";
  const versionHash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(SEARCH_SEMANTICS_VERSION + runtime));
  /** @param {ArrayBuffer} buffer */
  const hex = buffer => Array.from(new Uint8Array(buffer), byte => byte.toString(16).padStart(2, "0")).join("");
  return "worker:" + hex(versionHash) + ":" + hex(hash);
}

/** @param {string} source */
async function corpusFingerprint(source) {
  return corpusFingerprintBytes(new TextEncoder().encode(source || ""));
}

/** @param {unknown} data @param {string | null} [fingerprint] @param {boolean} [fromJSON] */
async function installCorpus(data, fingerprint, fromJSON) {
  fromJSON = defined(fromJSON, false);
  if (fingerprint === undefined) fingerprint = await chooseLazy(canFingerprintCorpus(), () => corpusFingerprint(JSON.stringify(data)), () => null);
  const nextRecords = decodeSearchPayload(data);
  data = null;
  return replaceCorpus(nextRecords, fromJSON, fingerprint);
}

/** @param {string} url */
async function fetchGzipJSON(url) {
  /** @type {Uint8Array<ArrayBuffer> | null} */
  let expanded = await fetchGzipBytes(url);
  const source = new TextDecoder("utf-8", {fatal:true}).decode(expanded);
  // For valid UTF-8 the decoded text re-encodes to the original bytes, except
  // TextDecoder strips one leading UTF-8 BOM. Both byte caps count it as usual.
  const bytes = /** @type {Uint8Array<ArrayBuffer>} */ (expanded);
  const hasBOM = allTrue([bytes[0] === 0xef, bytes[1] === 0xbb, bytes[2] === 0xbf]);
  const pendingFingerprint = chooseLazy(canFingerprintCorpus(),
    () => corpusFingerprintBytes(chooseLazy(hasBOM, () => bytes.subarray(3), () => bytes)), () => null);
  // Leave only the decoded text in this frame while WebCrypto settles.
  expanded = null;
  const fingerprint = await pendingFingerprint;
  return { data: /** @type {unknown} */ (JSON.parse(source)), fingerprint };
}

/** @param {SearchRecord} record @param {number} occurrence */
function stableRecordId(record, occurrence) {
  const path = firstValue(record.Folder, []).concat([firstValue(record.File, ""), firstValue(record.Extension, "")]).join("/");
  return [firstValue(record.Repo, ""), path, String(occurrence)].join("\u001f");
}

/** @param {number} a @param {number} b */
function compareRecordName(a, b) {
  // Sort inputs are indices from the current corpus snapshot.
  return compareCodepoints(String(firstValue(/** @type {SearchRecord} */ (records[a]).File, "")).toLowerCase(), String(firstValue(/** @type {SearchRecord} */ (records[b]).File, "")).toLowerCase());
}

/** @param {number} index */
function numericRecordSize(index) {
  return firstValue(Number(/** @type {SearchRecord} */ (records[index]).Size), 0);
}

/** @param {number} a @param {number} b */
function compareRecordSize(a, b) {
  const diff = numericRecordSize(b) - numericRecordSize(a);
  return chooseLazy(Boolean(diff), () => diff, () => compareRecordName(a, b));
}

/** @param {Record<string, number[]>} byRepo @param {number[]} order */
function populateRepoOrders(byRepo, order) {
  for (const repo of Object.keys(repoRecordIndices)) byRepo[repo] = [];
  // Repository buckets were initialized from the same snapshot. Appending in
  // global sort order preserves the same stable ties in each bucket.
  for (const index of order) {
    const repo = /** @type {string} */ (firstValue(/** @type {SearchRecord} */ (records[index]).Repo, ""));
    /** @type {number[]} */ (byRepo[repo]).push(index);
  }
}

function buildNameOrders() {
  if (nameOrderReady) return;
  // Ordinary decoded records have immutable string names; compute the key
  // once instead of lowercasing during every sort comparison.
  if (repoWildcardProofSafe) {
    const keys = records.map(record => String(firstValue(record.File, "")).toLowerCase());
    const hasSurrogate = keys.map(key => /[\uD800-\uDFFF]/.test(key));
    sortedByName = recordIndices.slice().sort((a, b) => {
      const left = /** @type {string} */ (keys[a]), right = /** @type {string} */ (keys[b]);
      return chooseLazy(anyTrue([hasSurrogate[a], hasSurrogate[b]]), () => compareCodepoints(left, right),
        () => chooseLazy(left < right, () => -1, () => chooseLazy(left > right, () => 1, () => 0)));
    });
  } else {
    sortedByName = recordIndices.slice().sort(compareRecordName);
  }
  repoSortedByName = Object.create(null);
  populateRepoOrders(repoSortedByName, sortedByName);
  nameOrderReady = true;
}

function buildSizeOrders() {
  if (sizeOrderReady) return;
  sortedBySize = recordIndices.slice().sort(compareRecordSize);
  repoSortedBySize = Object.create(null);
  populateRepoOrders(repoSortedBySize, sortedBySize);
  sizeOrderReady = true;
}

/** @param {number} expectedGeneration */
function scheduleSortOrders(expectedGeneration) {
  if (typeof setTimeout !== "function") return;
  sortBuildTimer = setTimeout(() => {
    if (corpusVersion.generation !== expectedGeneration) return;
    sortBuildTimer = null;
    if (searchJobs.size) { scheduleSortOrders(expectedGeneration); return; }
    // Keep the useful name warmup, but never make incoming queries wait for
    // an unrelated second full-corpus sort. Size browse builds on demand.
    buildNameOrders();
  }, SORT_PRECOMPUTE_DELAY_MS);
}

/** @param {SearchRecord} record */
function hasOrdinarySearchFields(record) {
  if (anyTrue([typeof record.Repo !== "string", typeof record.File !== "string", !Array.isArray(record.Folder)])) return false;
  const folders = record.Folder;
  for (let index = 0; index < folders.length; index++)
    if (allTrue([index in folders, typeof folders[index] !== "string"])) return false;
  return true;
}

/** @param {Record<string, number[]>} buckets @param {string} key @param {number} index */
function appendIndexByKey(buckets, key, index) {
  if (!buckets[key]) buckets[key] = [];
  /** @type {number[]} */ (buckets[key]).push(index);
}

/** @param {Record<string, number>} totals @param {Record<string, Record<string, number>>} byRepo @param {string} repo @param {string} extension */
function countCorpusExtension(totals, byRepo, repo, extension) {
  totals[extension] = (totals[extension] || 0) + 1;
  if (!byRepo[repo]) byRepo[repo] = Object.create(null);
  /** @type {Record<string, number>} */ (byRepo[repo])[extension] = (/** @type {Record<string, number>} */ (byRepo[repo])[extension] || 0) + 1;
}

/** @param {SearchRecord} record @param {string} repo @param {Record<string, number>} idOccurrences @param {boolean} fromJSON */
function assignStableRecordId(record, repo, idOccurrences, fromJSON) {
  const folders = record.Folder || [];
  const folderPath = folders.join("/");
  const file = record.File || "", extension = record.Extension || "";
  const base = repo + "\u001f" + folderPath + "\u001f" + file + "\u001f" + extension;
  const occurrence = idOccurrences[base] || 0;
  idOccurrences[base] = occurrence + 1;
  if (fromJSON) {
    // Parsed JSON arrays cannot shadow concat or its array-species constructor.
    // Preserve empty segments (including a leading slash for [""]).
    const path = (folders.length ? folderPath + "/" : "") + file + "/" + extension;
    return repo + "\u001f" + path + "\u001f" + occurrence;
  }
  return stableRecordId(record, occurrence);
}

/** @param {SearchRecord[]} nextRecords @param {boolean} fromJSON */
function prepareCorpus(nextRecords, fromJSON) {
  // Build all fallible metadata off to the side. A rejected corpus must never
  // expose its records under the previous generation or damage old indexes.
  /** @type {Record<string, number>} */
  const repoCounts = Object.create(null);
  /** @type {Record<string, number>} */
  const extensionCounts = Object.create(null);
  /** @type {Record<string, Record<string, number>>} */
  const extensionsByRepo = Object.create(null);
  /** @type {Record<string, number>} */
  const readerByRepo = Object.create(null);
  /** @type {Record<string, number>} */
  const idOccurrences = Object.create(null);
  /** @type {string[]} */
  const nextRecordIds = new Array(nextRecords.length);
  /** @type {number[]} */
  const nextRecordIndices = new Array(nextRecords.length);
  /** @type {Record<string, number[]>} */
  const nextRepoRecordIndices = Object.create(null);
  /** @type {Record<string, number[]>} */
  const nextExtensionRecordIndices = Object.create(null);
  let nextRepoWildcardProofSafe = true;
  let nextExtensionSearchProofSafe = true;
  /** @type {number[]} */
  const nextReaderRecordIndices = [];
  /** @type {Record<string, number[]>} */
  const nextRepoReaderRecordIndices = Object.create(null);
  for (let i = 0; i < nextRecords.length; i++) {
    // Decoding constructs one record for each populated compact row.
    const record = /** @type {SearchRecord} */ (nextRecords[i]);
    if (!hasOrdinarySearchFields(record)) nextRepoWildcardProofSafe = false;
    // Bracket access performs the legacy property-key coercion, including errors.
    const repo = /** @type {string} */ (record.Repo || "");
    nextRecordIndices[i] = i;
    appendIndexByKey(nextRepoRecordIndices, repo, i);
    if (typeof record.Extension !== "string") nextExtensionSearchProofSafe = false;
    const extension = String(record.Extension || "").toLowerCase();
    repoCounts[repo] = (repoCounts[repo] || 0) + 1;
    if (extension) {
      appendIndexByKey(nextExtensionRecordIndices, extension, i);
      countCorpusExtension(extensionCounts, extensionsByRepo, repo, extension);
    }
    if (NATIVE_READER_EXTENSIONS.has(extension)) {
      nextReaderRecordIndices.push(i);
      readerByRepo[repo] = (readerByRepo[repo] || 0) + 1;
      appendIndexByKey(nextRepoReaderRecordIndices, repo, i);
    }
    nextRecordIds[i] = assignStableRecordId(record, repo, idOccurrences, fromJSON);
  }
  /** @type {SearchMetadata} */
  const nextMetadata = {
    count: nextRecords.length,
    repos: Object.keys(repoCounts).map((name) => ({ name, count: /** @type {number} */ (repoCounts[name]) })).sort((a, b) => a.name.localeCompare(b.name)),
    extensions: Object.keys(extensionCounts).sort().map((name) => ({ name, count: /** @type {number} */ (extensionCounts[name]) })),
    extensionsByRepo: Object.create(null),
    reader: { available: nextReaderRecordIndices.length > 0, count: nextReaderRecordIndices.length, byRepo: readerByRepo },
  };
  for (const repo of Object.keys(extensionsByRepo)) {
    const counts = /** @type {Record<string, number>} */ (extensionsByRepo[repo]);
    nextMetadata.extensionsByRepo[repo] = Object.keys(counts).sort().map((name) => ({ name, count: /** @type {number} */ (counts[name]) }));
  }
  return {
    nextRecordIds, nextRecordIndices, nextRepoRecordIndices, nextExtensionRecordIndices,
    nextReaderRecordIndices, nextRepoReaderRecordIndices, nextMetadata,
    nextRepoWildcardProofSafe, nextExtensionSearchProofSafe,
  };
}

/** @param {SearchRecord[]} nextRecords @param {boolean} [fromJSON] @param {string | null} [fingerprint] */
function replaceCorpus(nextRecords, fromJSON = false, fingerprint = null) {
  const {
    nextRecordIds, nextRecordIndices, nextRepoRecordIndices, nextExtensionRecordIndices,
    nextReaderRecordIndices, nextRepoReaderRecordIndices, nextMetadata,
    nextRepoWildcardProofSafe, nextExtensionSearchProofSafe,
  } = prepareCorpus(nextRecords, fromJSON);
  // Commit synchronously, in preparation-completion order. Neither the epoch
  // nor the snapshot stamp changes before all fallible corpus preparation ends.
  if (sortBuildTimer !== null && typeof clearTimeout === "function") clearTimeout(sortBuildTimer);
  cancelFulltextTimer();
  fulltextBuild = null;
  directoryIndexes.clear();
  searchOrderCache.clear();
  searchAnchorOwners = new WeakMap();
  searchAnchorCache.clear();
  recordSearchFields = new WeakMap();
  folderSearchLowerCache = new Map(EMPTY_FOLDER_CACHE);
  records = nextRecords;
  recordIds = nextRecordIds;
  recordIndices = nextRecordIndices;
  repoRecordIndices = nextRepoRecordIndices;
  extensionRecordIndices = nextExtensionRecordIndices;
  asciiSeedCache.clear();
  readerRecordIndices = nextReaderRecordIndices;
  repoReaderRecordIndices = nextRepoReaderRecordIndices;
  metadata = nextMetadata;
  wordIndex = null;
  wordIndexFilesOnly = null;
  vocabByLength = new Map();
  vocabByLengthFilesOnly = new Map();
  sortedByName = [];
  sortedBySize = [];
  repoSortedByName = Object.create(null);
  repoSortedBySize = Object.create(null);
  nameOrderReady = false;
  sizeOrderReady = false;
  sortBuildTimer = null;
  const generation = corpusVersion.generation + 1;
  corpusVersion = { generation, snapshotGeneration: fingerprint || `worker:${corpusInstance}:${generation}` };
  scheduleSortOrders(generation);
  scheduleFulltext(generation, typeof MessageChannel === "undefined" ? 0 : 25);
  repoWildcardProofSafe = nextRepoWildcardProofSafe;
  extensionSearchProofSafe = nextExtensionSearchProofSafe;
  return Object.assign({ state: "corpus-ready", generation }, metadata);
}

/** @param {PostingIndex} index @param {string[]} tokens @param {number} i */
function appendPostingTokens(index, tokens, i) {
  for (const token of tokens) {
    const posting = index[token];
    if (!posting) index[token] = [i];
    else if (posting[posting.length - 1] !== i) /** @type {number[]} */ (posting).push(i);
  }
}

/** @param {PostingIndex} all @param {PostingIndex} files @param {string[]} tokens @param {number} i */
function appendFilePostingTokens(all, files, tokens, i) {
  for (const token of tokens) {
    const allPosting = all[token];
    if (!allPosting) all[token] = [i];
    else if (allPosting[allPosting.length - 1] !== i) /** @type {number[]} */ (allPosting).push(i);
    const filePosting = files[token];
    if (!filePosting) files[token] = [i];
    else if (filePosting[filePosting.length - 1] !== i) /** @type {number[]} */ (filePosting).push(i);
  }
}

/** @param {FulltextBuild} build @param {number} limit @param {number} deadline */
function appendFulltextRecords(build, limit, deadline) {
  const end = Math.min(records.length, build.next + limit), timed = deadline !== Infinity;
  const all = build.all, files = build.files, allRecords = records, folderCache = build.folderParts;
  while (build.next < end) {
    const i = build.next++;
    const record = /** @type {SearchRecord} */ (allRecords[i]);
    const folders = Array.isArray(record.Folder) ? record.Folder : [];
    const fileParts = tokenizeParts(record.File);
    let folderParts = folderCache.get(folders);
    if (!folderParts) {
      folderParts = folderTokenParts(build, folders.join(" "));
      folderCache.set(folders, folderParts);
    }
    // Preserve the original all-field alpha-before-Chinese insertion order.
    appendFilePostingTokens(all, files, fileParts.alpha, i);
    appendPostingTokens(all, folderParts.alpha, i);
    appendFilePostingTokens(all, files, fileParts.chinese, i);
    appendPostingTokens(all, folderParts.chinese, i);
    if (timed && Date.now() >= deadline) break;
  }
}

/** @param {number} limit @param {number} deadline */
function advanceFulltext(limit, deadline) {
  if (!fulltextBuild) fulltextBuild = { next: 0, all: Object.create(null), files: Object.create(null), folderTokens: new Map(), folderUnits: 0, folderParts: new WeakMap() };
  const build = fulltextBuild;
  appendFulltextRecords(build, limit, deadline);
  if (build.next < records.length) return;
  // Build vocabulary in bounded slices; reuse its keys for compaction.
  if (!build.allVocab) build.allVocab = createVocabularyBuild(build.all);
  if (!advanceVocabulary(build.allVocab, deadline)) return;
  if (!build.filesVocab) build.filesVocab = createVocabularyBuild(build.files);
  if (!advanceVocabulary(build.filesVocab, deadline)) return;
  // Compact bounded slices before publishing either index, so metadata and
  // cancellation can run during a large corpus build.
  if (!build.allCompaction) build.allCompaction = { keys: build.allVocab.keys, next: 0 };
  if (!advancePostingCompaction(build.all, build.allCompaction, deadline)) return;
  if (!build.filesCompaction) build.filesCompaction = { keys: build.filesVocab.keys, next: 0 };
  if (!advancePostingCompaction(build.files, build.filesCompaction, deadline, build.all)) return;
  wordIndex = build.all;
  wordIndexFilesOnly = build.files;
  vocabByLength = build.allVocab.byLength;
  vocabByLengthFilesOnly = build.filesVocab.byLength;
  fulltextBuild = null;
}

/** @param {PostingIndex} index @returns {VocabularyBuild} */
function createVocabularyBuild(index) {
  return { keys: Object.keys(index), next: 0, byLength: new Map() };
}

/** @param {VocabularyBuild} build @param {number} deadline */
function advanceVocabulary(build, deadline) {
  let remaining = deadline === Infinity ? Infinity : 4096;
  const timed = deadline !== Infinity;
  while (build.next < build.keys.length) {
    if (remaining-- <= 0 || (timed && Date.now() >= deadline)) return false;
    const token = /** @type {string} */ (build.keys[build.next++]);
    let bucket = build.byLength.get(token.length);
    if (!bucket) { bucket = []; build.byLength.set(token.length, bucket); }
    bucket.push(token);
  }
  return true;
}

/** @param {PostingIndex} index @param {PostingCompaction} build @param {number} deadline @param {PostingIndex | null} sharedIndex */
function advancePostingCompaction(index, build, deadline, sharedIndex = null) {
  let remaining = deadline === Infinity ? Infinity : FULLTEXT_COMPACT_BATCH_TOKENS;
  const timed = deadline !== Infinity;
  while (build.next < build.keys.length) {
    if (remaining-- <= 0 || (timed && Date.now() >= deadline)) return false;
    const token = /** @type {string} */ (build.keys[build.next]);
    const posting = /** @type {Posting} */ (index[token]);
    const shared = sharedIndex && sharedIndex[token];
    // File postings are an ordered subset of all-field postings. Equal lengths
    // prove equal IDs, so immutable arrays can be shared without a second scan.
    index[token] = shared && shared.length === posting.length ? shared : Uint32Array.from(posting);
    build.next++;
  }
  return true;
}

/** @param {number} expectedGeneration @param {number} delay */
function scheduleFulltext(expectedGeneration, delay) {
  if (typeof setTimeout !== "function" || wordIndex) return;
  // Keep lazy construction on devices that explicitly report little memory.
  if (typeof navigator !== "undefined" && /** @type {WorkerNavigator & {deviceMemory: number}} */ (navigator).deviceMemory <= 2) return;
  const epoch = ++fulltextScheduleEpoch;
  fulltextSchedulePending = true;
  const run = () => {
    if (epoch !== fulltextScheduleEpoch || corpusVersion.generation !== expectedGeneration) return;
    fulltextSchedulePending = false;
    fulltextBuildTimer = null;
    fulltextScheduleCallback = null;
    if (wordIndex) return;
    try {
      advanceFulltext(FULLTEXT_BATCH_RECORDS, Date.now() + FULLTEXT_BATCH_MS);
    } catch {
      // Speculative work must not terminate the Worker. A demanded search can
      // retry construction and report a normal correlated protocol error.
      fulltextBuild = null;
      return;
    }
    if (!wordIndex) scheduleFulltext(expectedGeneration, 0);
  };
  if (delay === 0 && typeof MessageChannel !== "undefined") {
    // Message tasks avoid the nested-timer 4 ms clamp while each small slice
    // still yields to search and metadata requests.
    if (!fulltextScheduleChannel) {
      fulltextScheduleChannel = new MessageChannel();
      fulltextScheduleChannel.port1.onmessage = () => {
        const callback = fulltextScheduleCallback || (() => {});
        fulltextScheduleCallback = () => {};
        callback();
      };
    }
    fulltextScheduleCallback = run;
    fulltextScheduleChannel.port2.postMessage(null);
    return;
  }
  fulltextBuildTimer = setTimeout(run, delay);
}

function cancelFulltextTimer() {
  fulltextScheduleEpoch++;
  fulltextSchedulePending = false;
  fulltextScheduleCallback = null;
  if (fulltextBuildTimer !== null && typeof clearTimeout === "function") clearTimeout(fulltextBuildTimer);
  fulltextBuildTimer = null;
}

function buildFulltext() {
  if (wordIndex) return;
  cancelFulltextTimer();
  advanceFulltext(records.length, Infinity);
}

function yieldSearchIndex() {
  if (typeof MessageChannel === "undefined") return /** @type {Promise<void>} */ (new Promise(resolve => typeof setTimeout === "function" ? setTimeout(resolve, 0) : resolve()));
  if (!indexYieldChannel) {
    indexYieldChannel = new MessageChannel();
    indexYieldChannel.port1.onmessage = () => indexYieldQueue.shift()?.();
  }
  // A message task permits cancellation without the nested-timer 4 ms clamp.
  return new Promise(/** @param {(value: void) => void} resolve */ resolve => { indexYieldQueue.push(resolve); /** @type {MessageChannel} */ (indexYieldChannel).port2.postMessage(null); });
}

/** @param {string} query @param {SearchParams} params */
function singleCharacterSearch(query, params) {
  // One code point has no fuzzy expansion: the complete literal scan also
  // includes filename, extension, repository and optional folder hits.
  return !params.exact && /^[^\s*?]$/u.test(query);
}

/** @param {SearchJob} job */
function assertCurrentSearch(job) {
  // A cancelled job can also belong to a replaced corpus. Cancellation wins.
  if (job.cancelled) throw protocolError("SEARCH_CANCELLED", "Search cancelled");
  if (job.generation !== corpusVersion.generation) throw protocolError("CORPUS_REPLACED", "Search corpus changed");
}

/** @param {SearchParams} params @param {SearchJob} job */
async function prepareSearchIndex(params, job) {
  const query = String(params.q || "").trim();
  if (wordIndex || !query || singleCharacterSearch(query, params) || isExactSearch(query, params)) return;
  cancelFulltextTimer();
  try {
    while (!wordIndex) {
      assertCurrentSearch(job);
      advanceFulltext(FULLTEXT_BATCH_RECORDS, Date.now() + FULLTEXT_BATCH_MS);
      if (!wordIndex) await yieldSearchIndex();
    }
    assertCurrentSearch(job);
  } finally {
    if (!wordIndex && job.generation === corpusVersion.generation && !fulltextSchedulePending && searchJobs.size <= 1) scheduleFulltext(job.generation, 0);
  }
}

/** @param {unknown[] | null} extensions */
function buildExtensionSet(extensions) {
  return extensions && extensions.length
    ? new Set(extensions.map(extension => String(extension || "").toLowerCase()))
    : null;
}

/** @param {SearchParams} params */
function buildFilterSets(params) {
  const repos = /** @type {string[] | null} */ (params.repos || null);
  const extensions = /** @type {unknown[] | null} */ (params.extensions || null);
  const rawFolders = /** @type {unknown[] | null} */ (params.folders);
  const folders = rawFolders && rawFolders.length ? new Set(rawFolders.map(cleanPath)) : null;
  const singleFolder = folders?.size === 1 ? folders.values().next().value : "";
  return {
    repoSet: repos && repos.length ? new Set(repos) : null,
    extensionSet: buildExtensionSet(extensions),
    folders,
    folderPrefix: singleFolder ? singleFolder + "/" : null,
    selfFolders: new Set((/** @type {unknown[]} */ (params.folderSelfs || [])).map(cleanPath).filter((path) => typeof path === "string")),
    subtreeFolders: new Set((/** @type {unknown[]} */ (params.folderSubtrees || [])).map(cleanPath).filter((path) => typeof path === "string")),
  };
}

/** @param {unknown[]} recordFolders @param {string} folderPath @param {ReturnType<typeof buildFilterSets>} filters */
function matchesMixedFolders(recordFolders, folderPath, {selfFolders, subtreeFolders}) {
  if (selfFolders.has(folderPath)) return true;
  // Direct-only selections do not need any ancestor prefixes.
  if (!subtreeFolders.size) return !selfFolders.size;
  for (let depth = 1; depth <= recordFolders.length; depth++) {
    if (subtreeFolders.has(recordFolders.slice(0, depth).join("/"))) return true;
  }
  return false;
}

/** @param {unknown[]} recordFolders @param {string} folderPath @param {SearchParams} params @param {ReturnType<typeof buildFilterSets>} filters */
function matchesFolderFilters(recordFolders, folderPath, params, filters) {
  if (params.folderMatchMode === "mixed") return matchesMixedFolders(recordFolders, folderPath, filters);
  if (!filters.folders) return true;
  if (params.folderMatchMode === "exact") return filters.folders.has(folderPath);
  // The API's root prefix denotes the entire selected repository scope.
  if (filters.folders.has("")) return true;
  if (!folderPath) return false;
  if (filters.folders.has(folderPath)) return true;
  if (filters.folderPrefix) return folderPath.startsWith(filters.folderPrefix);
  for (let end = folderPath.lastIndexOf("/"); end > 0; end = folderPath.lastIndexOf("/", end - 1)) {
    if (filters.folders.has(folderPath.slice(0, end))) return true;
  }
  return false;
}

/** @param {Partial<SearchRecord>} record @param {SearchParams} params */
function matchesSizeBounds(record, params) {
  if (typeof record.Size === "number" && record.Size >= 0) {
    // Non-negative sizes cannot be below null's zero bound, preserving the absent minSize case.
    if (record.Size < /** @type {number} */ (params.minSize)) return false;
    if (params.maxSize !== null && record.Size > /** @type {number} */ (params.maxSize)) return false;
  }
  return true;
}

/** @param {SearchParams} params @returns {RecordFilter | null} */
function buildRecordFilter(params, filters = buildFilterSets(params)) {
  const hasFolderFilters = params.folderMatchMode === "mixed"
    ? filters.selfFolders.size || filters.subtreeFolders.size
    : !!filters.folders;
  if (!filters.repoSet && !filters.extensionSet && !hasFolderFilters
      && params.minSize == null && params.maxSize == null) return null;
  return (index) => {
    /** @type {Partial<SearchRecord>} */
    const record = records[index] || {};
    if (filters.repoSet && !filters.repoSet.has(/** @type {string} */ (record.Repo))) return false;
    if (filters.extensionSet && !filters.extensionSet.has(String(record.Extension || "").toLowerCase())) return false;
    if (hasFolderFilters) {
      const recordFolders = Array.isArray(record.Folder) ? record.Folder : [];
      const folderPath = recordFolders.join("/");
      if (!matchesFolderFilters(recordFolders, folderPath, params, filters)) return false;
    }
    return matchesSizeBounds(record, params);
  };
}

/** @param {number[]} indices @param {SearchParams} params @param {ReturnType<typeof buildFilterSets>} [filters] */
function applyFilters(indices, params, filters) {
  const inScope = buildRecordFilter(params, filters);
  return inScope ? indices.filter(inScope) : indices.slice();
}

/** @param {number[]} scope @param {Set<unknown> | null | undefined} extensionSet @returns {number[]} */
function narrowExtensionScope(scope, extensionSet) {
  const indexed = extensionSet?.size === 1 ? extensionRecordIndices[/** @type {string} */ (extensionSet.values().next().value)] : scope;
  return indexed && indexed.length < scope.length ? indexed : scope;
}

/** @param {SearchParams} params @param {ReturnType<typeof buildFilterSets>} filters */
function emptySearchBase(params, filters) {
  const repos = params.repos;
  let scope = recordIndices;
  if (Array.isArray(repos) && repos.length === 1 && typeof repos[0] === "string" && repos[0]) {
    const repo = repos[0];
    scope = repoRecordIndices[repo] || [];
    if (params.folderMatchMode === "mixed") {
      // Peek without building an index or changing the directory LRU order.
      const directory = directoryIndexes.get(repo);
      if (directory?.canonicalPaths) scope = warmFolderCandidates(directory, filters, scope.length) ?? scope;
    }
  }
  return narrowExtensionScope(scope, filters.extensionSet);
}

/** @param {SearchParams} params */
function filterEmptySearch(params) {
  const filters = buildFilterSets(params);
  return applyFilters(emptySearchBase(params, filters), params, filters);
}

/** @param {DirectoryIndex} directory @param {ReturnType<typeof buildFilterSets>} filters @param {number} scopeSize */
function warmFolderCandidates(directory, {selfFolders, subtreeFolders}, scopeSize) {
  // Leave broad selections to the scan; cap both traversal and ID sorting.
  const limit = Math.min(FOLDER_SEARCH_MAX, Math.floor(scopeSize / 4));
  let visits = selfFolders.size + subtreeFolders.size;
  if (!visits || visits > limit || subtreeFolders.has("")) return null;
  const paths = new Set(selfFolders);
  const pending = [];
  for (const path of subtreeFolders) {
    const node = directory.nodes[path];
    if (!node) continue;
    if (node.count > limit) return null;
    pending.push(node);
  }
  // On canonical paths, the directory edges are exactly the component
  // prefixes used by the predicate. Overlap is harmless and work is bounded.
  for (const node of pending) {
    if ((visits += node.children.length) > limit) return null;
    paths.add(node.path);
    for (const child of node.children) pending.push(child);
  }
  return collectDirectoryFiles(directory.files, paths, limit);
}

/** @param {DirectoryIndex["files"]} files @param {Set<string>} paths @param {number} limit */
function collectDirectoryFiles(files, paths, limit) {
  const lists = [];
  let count = 0;
  for (const path of paths) {
    const ids = files[path];
    if (!ids) continue;
    if ((count += ids.length) > limit) return null;
    lists.push(ids);
  }
  // Preflight bucket sizes before walking IDs. Each index is in one bucket;
  // restore source order for relevance and stable name/size ties.
  const candidates = [];
  for (const ids of lists) for (const id of ids) candidates.push(id);
  return candidates.sort((a, b) => a - b);
}

/** @param {unknown} path */
function cleanPath(path) {
  return String(path || "").replace(/^\/+|\/+$/g, "");
}

/** @param {unknown} input */
function exactSearchScope(input) {
  const repos = /** @type {string[] | undefined | null} */ (input);
  if (!repos?.length) return recordIndices;
  const unique = Array.from(new Set(repos));
  if (unique.length === 1) return repoRecordIndices[/** @type {string} */ (unique[0])] || [];
  const indices = [];
  for (const repo of unique) for (const index of repoRecordIndices[repo] || []) indices.push(index);
  return indices.sort((a, b) => a - b);
}

/** @param {unknown} input */
function exactSeedRepoSelection(input) {
  const repos = /** @type {unknown[] | null | undefined} */ (input);
  // null represents global scope. undefined rejects index use for this selection.
  if (!repos?.length) return null;
  if (!Array.isArray(repos) || repos.some(repo => typeof repo !== "string")) return undefined;
  return new Set(repos);
}

/** @param {string} term @param {PostingIndex} index @param {Set<unknown> | null} selected @param {number} limit */
function chooseExactSeed(term, index, selected, limit) {
  /** @type {ExactSeed | null} */
  let best = null;
  let bestSize = limit;
  const runs = term.match(/[\u3400-\u4dbf\u4e00-\u9fff]{2,}|^[\u3400-\u4dbf\u4e00-\u9fff]$/g) || [];
  for (const run of runs) for (let offset = 0; offset < Math.max(run.length - 1, 1); offset++) {
    const gram = run.slice(offset, offset + 2);
    if (metadata.extensions.some(extension => extension.name.includes(gram))) continue;
    const posting = index[gram] || [];
    const repoMatches = metadata.repos.filter(repo => (!selected || selected.has(repo.name))
      && repo.name.toLowerCase().includes(gram));
    const size = posting.length + repoMatches.reduce((total, repo) => total + repo.count, 0);
    if (size < bestSize) { best = {posting, repoMatches}; bestSize = size; }
  }
  return best;
}

/** @param {ExactSeed} seed @param {Set<unknown> | null} selected */
function collectExactSeed({posting, repoMatches}, selected) {
  const candidates = new Set();
  // Postings and metadata are published from the same corpus generation.
  for (const id of posting) if (!selected || selected.has(/** @type {SearchRecord} */ (records[id]).Repo)) candidates.add(id);
  for (const repo of repoMatches) for (const id of /** @type {number[]} */ (repoRecordIndices[repo.name])) candidates.add(id);
  return Array.from(candidates).sort((a, b) => a - b);
}

/** @param {Set<number>} ids @param {string} term @param {PostingIndex} index */
function addAsciiVocabMatches(ids, term, index) {
  for (const word of Object.keys(index)) {
    if (word.includes(term)) {
      /** @type {Posting} */ (index[word]).forEach(id => ids.add(id));
    }
  }
}

/** @param {Set<number>} ids @param {string} term @param {CountEntry[]} entries @param {Record<string, number[]>} indices */
function addAsciiNamedMatches(ids, term, entries, indices) {
  for (const entry of entries) {
    if (entry.name.toLowerCase().includes(term)) {
      /** @type {number[]} */ (indices[entry.name]).forEach(id => ids.add(id));
    }
  }
}

/** @param {string} term @param {number} maxIndices */
function indexedAsciiCandidates(term, maxIndices) {
  let base = asciiSeedCache.get(term);
  if (base === undefined) {
    const ids = new Set();
    addAsciiVocabMatches(ids, term, /** @type {PostingIndex} */ (wordIndex));
    addAsciiNamedMatches(ids, term, metadata.extensions, extensionRecordIndices);
    addAsciiNamedMatches(ids, term, metadata.repos, repoRecordIndices);
    base = ids.size > EXACT_INDEX_MAX_INDICES ? null : Array.from(ids).sort((a, b) => a - b);
    if (asciiSeedCache.size < ASCII_SEED_CACHE_MAX) asciiSeedCache.set(term, base);
  }
  if (base === null) return null;
  return base.length < maxIndices ? base : null;
}

/** @param {string} term @param {SearchParams} params @param {number} scopeSize @param {number} [maxIndices] */
function indexedExactCandidates(term, params, scopeSize, maxIndices = EXACT_INDEX_MAX_INDICES) {
  if (!wordIndex || !repoWildcardProofSafe || !extensionSearchProofSafe || !scopeSize) return null;
  const selected = exactSeedRepoSelection(params.repos);
  if (selected === undefined) return null;
  const limit = Math.min(maxIndices, Math.floor(scopeSize / 2));
  if (/^[a-z0-9]{2,}$/i.test(term)) return indexedAsciiCandidates(term.toLowerCase(), limit);
  const index = /** @type {PostingIndex} */ (params.searchFolders === false ? wordIndexFilesOnly : wordIndex);
  const best = chooseExactSeed(term, index, selected, limit);
  return best === null ? null : collectExactSeed(best, selected);
}

/** @param {SearchParams} params */
function hasBrowseFilters(params) {
  const lists = [params.extensions, params.folders, params.folderSelfs, params.folderSubtrees];
  const bounds = [params.minSize, params.maxSize];
  return lists.some(value => /** @type {unknown[] | null} */ (value)?.length) || bounds.some(value => value != null);
}

/** @param {string | null | undefined} repo @param {number[]} globalOrder @param {Record<string, number[]>} byRepo */
function scopedBrowseOrder(repo, globalOrder, byRepo) {
  return repo ? (byRepo[repo] || []) : globalOrder;
}

/** @param {SearchParams} params */
function emptySearchOrder(params) {
  const repos = /** @type {string[]} */ (params.repos || []);
  if (repos.length > 1 || hasBrowseFilters(params)) return null;
  if (repos.length === 1 && !repos[0]) return null;
  const repo = repos.length === 1 ? repos[0] : null;
  if (params.sort === "name") {
    buildNameOrders();
    return scopedBrowseOrder(repo, sortedByName, repoSortedByName);
  }
  if (params.sort === "size") {
    buildSizeOrders();
    return scopedBrowseOrder(repo, sortedBySize, repoSortedBySize);
  }
  return scopedBrowseOrder(repo, recordIndices, repoRecordIndices);
}

/** @param {number[]} indices @param {string} anchorId */
function findSearchAnchor(indices, anchorId) {
  const owner = searchAnchorOwners.get(indices) || {};
  const cached = searchAnchorCache.get(owner);
  if (cached?.has(anchorId)) {
    const index = /** @type {number} */ (cached.get(anchorId));
    cached.delete(anchorId); cached.set(anchorId, index);
    searchAnchorCache.delete(owner); searchAnchorCache.set(owner, cached);
    return index;
  }
  const separator = anchorId.indexOf("\0");
  const anchorRepo = anchorId.slice(0, separator), anchorPath = anchorId.slice(separator + 1);
  const index = separator < 0 ? -1 : indices.findIndex(index => {
    const record = /** @type {SearchRecord} */ (records[index]);
    const repo = String(record.Repo || "");
    if (repo !== anchorRepo && (!repo.includes("\0") || !anchorId.startsWith(`${repo}\0`))) return false;
    const filename = (record.File || "") + (record.Extension ? "." + record.Extension : "");
    const path = (record.Folder || []).concat(filename).join("/");
    return repo === anchorRepo ? path === anchorPath : `${repo}\0${path}` === anchorId;
  });
  if (anchorId.length <= SEARCH_ANCHOR_KEY_MAX) {
    const lookups = cached || new Map();
    lookups.set(anchorId, index);
    while (lookups.size > SEARCH_ANCHOR_PER_ORDER_MAX) lookups.delete(lookups.keys().next().value);
    // Owner tokens do not retain an evicted complete result order.
    searchAnchorOwners.set(indices, owner);
    searchAnchorCache.delete(owner); searchAnchorCache.set(owner, lookups);
    while (searchAnchorCache.size > SEARCH_ANCHOR_ORDER_MAX) searchAnchorCache.delete(/** @type {object} */ (searchAnchorCache.keys().next().value));
  }
  return index;
}

/** @param {number[]} indices @param {SearchParams} params */
function pageResult(indices, params) {
  const page = Math.max(1, Number(params.page) || 1);
  const pageSize = Math.max(1, Math.min(MAX_PAGE_SIZE, Number(params.pageSize) || 100));
  const pageItems = indices.slice((page - 1) * pageSize, page * pageSize);
  /** @type {{records: SearchRecord[], ids: string[], total: number, page: number, pageSize: number, generation: number, snapshot_generation: string, anchor_index?: number}} */
  const result = {
    // Search orders and IDs refer to the same published corpus.
    records: pageItems.map((index) => /** @type {SearchRecord} */ (records[index])),
    ids: pageItems.map((index) => /** @type {string} */ (recordIds[index])),
    total: indices.length,
    page,
    pageSize,
    generation: corpusVersion.generation,
    snapshot_generation: corpusVersion.snapshotGeneration,
  };
  if (typeof params.anchorId === "string") {
    result.anchor_index = findSearchAnchor(indices, params.anchorId);
  }
  return result;
}

/** @param {unknown} value @returns {string} */
function searchOrderKeyValue(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "[" + value.length + ":" + value.map(searchOrderKeyValue).join(",") + "]";
  if (typeof Date === "function" && value instanceof Date) return "date:" + value.getTime();
  if (typeof value === "object") {
    const record = /** @type {Record<string, unknown>} */ (value);
    return "{" + Object.keys(record).sort().map(key => JSON.stringify(key) + ":" + searchOrderKeyValue(record[key])).join(",") + "}";
  }
  if (typeof value === "number") return "number:" + (Object.is(value, -0) ? "-0" : String(value));
  if (typeof value === "string") return "string:" + JSON.stringify(value);
  return typeof value + ":" + String(value);
}

/** @param {SearchParams} params */
function searchOrderKey(params) {
  const cacheParams = Object.assign({}, params);
  delete cacheParams.page;
  delete cacheParams.pageSize;
  delete cacheParams.anchorId;
  return searchOrderKeyValue(cacheParams);
}

/** @param {number} index @param {string[]} tokens @param {boolean} searchFolders */
function relevanceScore(index, tokens, searchFolders) {
  const fields = getRecordSearchFields(records[index] || {});
  let score = 0;
  for (const token of tokens) {
    if (fields.file.includes(token)) score += 3;
    if (searchFolders && fields.folder.includes(token)) score += 2;
    if (fields.repo.includes(token)) score += 1;
  }
  return score;
}

/** @param {number[]} indices @param {string[]} tokens @param {boolean} searchFolders */
function orderByRelevance(indices, tokens, searchFolders) {
  // For many matches and few tokens, scores have a small integer range.
  // Appending in match order keeps ties stable without allocating scored rows.
  if (indices.length >= 1024 && tokens.length <= 8) {
    const buckets = Array.from({length: tokens.length * 6 + 1}, () => /** @type {number[]} */ ([]));
    for (const index of indices) {
      const bucket = /** @type {number[]} */ (buckets[relevanceScore(index, tokens, searchFolders)]);
      bucket.push(index);
    }
    return /** @type {number[]} */ ([]).concat(...buckets.reverse());
  }
  const scored = indices.map(index => ({ index, score: relevanceScore(index, tokens, searchFolders) }));
  scored.sort((a, b) => b.score - a.score);
  return scored.map(item => item.index);
}

/** @param {ReturnType<typeof getRecordSearchFields>} fields @param {string} lower @param {boolean} searchFolders */
function matchesLiteralFields(fields, lower, searchFolders) {
  return fields.file.includes(lower) || fields.repo.includes(lower) || (searchFolders && fields.folder.includes(lower));
}

/** @param {ReturnType<typeof getRecordSearchFields>} fields @param {WildcardMatcher} pattern @param {boolean} searchFolders */
function matchesWildcardFields(fields, pattern, searchFolders) {
  if (pattern.literal !== undefined) return matchesLiteralFields(fields, pattern.literal, searchFolders);
  return pattern.test(fields.file) || pattern.test(fields.repo) || (searchFolders && pattern.test(fields.folder));
}

/** @param {number[]} scope @param {string} term @param {WildcardMatcher | null} pattern */
function isUniversalRepoWildcard(scope, term, pattern) {
  // Every indexed Repo is a complete field in every candidate. If the
  // matcher accepts all of them, this AND term cannot remove a record.
  // For a small scope, the existing scan is cheaper than proving all repos.
  return repoWildcardProofSafe && scope.length >= metadata.repos.length
    && pattern && /^(?=.*\*)(?=.*\?)[*?]+$/.test(term)
    && Object.keys(repoRecordIndices).every(repo => pattern.test(repo.toLowerCase()));
}

/** @param {string} query @param {SearchParams} params @param {boolean} searchFolders */
function exactSearchMatches(query, params, searchFolders) {
  // Apply terms in order; unlike the cooperative scan, compile a later term
  // only if earlier terms did not exhaust the scope.
  const terms = query.split(/\s+/).filter(Boolean);
  // Borrow the scope: each term filter is nonmutating.
  let matched = exactSearchScope(params.repos);
  for (let termIndex = 0; termIndex < terms.length; termIndex++) {
    const term = /** @type {string} */ (terms[termIndex]);
    const wildcard = term.includes("*") || term.includes("?");
    const lower = term.toLowerCase();
    if (wildcard && term.replace(/\*/g, "") === "") continue;
    const pattern = wildcard ? compileWildcardMatcher(term) : null;
    if (termIndex === 0) matched = seedExactSearch(term, terms, query, params, matched);
    // Avoid proving universal terms against all repos when nothing can match.
    if (!matched.length) break;
    if (isUniversalRepoWildcard(matched, term, pattern)) continue;
    matched = matched.filter(index => {
      const fields = getRecordSearchFields(records[index] || {});
      return pattern ? matchesWildcardFields(fields, pattern, searchFolders) : matchesLiteralFields(fields, lower, searchFolders);
    });
    if (!matched.length) break;
  }
  return matched;
}

/** @param {string} term @param {string[]} terms @param {string} query @param {SearchParams} params @param {number[]} scope */
function seedExactSearch(term, terms, query, params, scope) {
  const indexed = indexedExactCandidates(term, params, scope.length);
  if (indexed !== null) return indexed;
  if (!wordIndex || !scope.length || terms.length <= 1
      || terms.length > EXACT_INDEX_LOOKAHEAD_MAX_TERMS || /[*?]/.test(query)) return scope;
  // A first term without a seed may still reject quickly, so cap the extra
  // probes. The first proven superset (even empty) retains source order.
  for (let i = 1; i < terms.length; i++) {
    const later = /** @type {string} */ (terms[i]);
    if (later.length > EXACT_INDEX_LOOKAHEAD_MAX_TERM_UNITS || terms.indexOf(later) !== i
        || !/[\u3400-\u4dbf\u4e00-\u9fff]{2}/.test(later)) continue;
    const seed = indexedExactCandidates(later, params, scope.length, EXACT_INDEX_LOOKAHEAD_MAX_INDICES);
    if (seed !== null) return seed;
  }
  return scope;
}

/** @param {number[]} scope @param {string} term @param {boolean} searchFolders @param {RecordFilter | null} inScope */
function collectLiteralHits(scope, term, searchFolders, inScope) {
  const seen = new Set();
  for (const index of scope) {
    const fields = getRecordSearchFields(/** @type {SearchRecord} */ (records[index]));
    if (matchesLiteralFields(fields, term, searchFolders) && (!inScope || inScope(index))) seen.add(index);
  }
  return seen;
}

/** @param {string} token @param {PostingIndex} index @param {VocabularyByLength} vocab */
function fuzzyTokenCandidates(token, index, vocab) {
  const maxDist = fuzzyDistanceBudget(token);
  if (!maxDist) return [];
  // Match editDistance's UTF-16 lengths. Chinese bigrams only
  // compare with equal-length words; single units have no budget.
  const radius = isChineseToken(token) ? 0 : maxDist;
  const fuzzy = new Set();
  for (let length = token.length - radius; length <= token.length + radius; length++) {
    const words = vocab.get(length);
    if (!words) continue;
    for (const word of words) {
      if (couldBeFuzzy(token, word, maxDist) && editDistance(token, word, maxDist) <= maxDist) {
        for (const id of index[word] || []) fuzzy.add(id);
      }
    }
  }
  return Array.from(fuzzy);
}

/** @param {string} term @param {PostingIndex} index @param {VocabularyByLength} vocab @param {RecordFilter | null} inScope @param {boolean} suppressFuzzy */
function intersectTermPostings(term, index, vocab, inScope, suppressFuzzy) {
  const tokenCandidates = [];
  let sortedCandidates = true;
  for (const token of tokenize(term)) {
    let candidates = index[token] || [];
    // Only an exact posting in the selected scope can block expansion.
    // Probe lazily: one eligible posting is enough, and the intersection
    // can still use the original sorted list before final filtering.
    if (!(candidates.length && (!inScope || candidates.some(inScope))) && !suppressFuzzy) {
      sortedCandidates = false;
      candidates = fuzzyTokenCandidates(token, index, vocab);
    }
    if (!candidates.length) {
      tokenCandidates.length = 0;
      break;
    }
    tokenCandidates.push(candidates);
  }
  return intersectCandidateLists(tokenCandidates, sortedCandidates);
}

/** @param {string} query @param {SearchParams} params @param {boolean} searchFolders */
function fuzzySearchMatches(query, params, searchFolders) {
  buildFulltext();
  const index = /** @type {PostingIndex} */ (searchFolders ? wordIndex : wordIndexFilesOnly);
  const vocab = searchFolders ? vocabByLength : vocabByLengthFilesOnly;
  const scope = exactSearchScope(params.repos);
  const inScope = buildRecordFilter(params);
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  const termCandidates = [];
  // Repeated AND terms share candidates; retain the original term count
  // below because single-term literal hits suppress fuzzy expansion.
  for (const term of new Set(terms)) {
    // A literal hit may come from Repo or an unindexed substring while
    // another term needs fuzzy postings. Union within each term before AND.
    const literalScope = indexedExactCandidates(term, params, scope.length) ?? scope;
    const seen = collectLiteralHits(literalScope, term, searchFolders, inScope);
    for (const id of intersectTermPostings(term, index, vocab, inScope, terms.length === 1 && seen.size > 0)) seen.add(id);
    // Intersection and union above only determine membership. Restore
    // record order before AND and scoring, so vocabulary order cannot affect ties.
    termCandidates.push(Array.from(seen).sort((a, b) => a - b));
    if (!seen.size) break;
  }
  // Sorted intersections always return a plain array, even for typed postings.
  const matched = /** @type {number[]} */ (intersectCandidateLists(termCandidates, true));
  return inScope ? matched.filter(inScope) : matched;
}

/** @param {SearchParams} params @param {number[] | null} preparedExact */
function searchLocal(params, preparedExact = null) {
  const query = String(params.q || "").trim();
  const searchFolders = params.searchFolders !== false;
  const cacheKey = searchOrderKey(params);
  let ordered = searchOrderCache.get(cacheKey);
  if (ordered) {
    searchOrderCache.delete(cacheKey);
    searchOrderCache.set(cacheKey, ordered);
    return pageResult(ordered, params);
  }
  let filtered;
  let exact;
  if (!query) {
    const order = emptySearchOrder(params);
    if (order !== null) return pageResult(order, params);
    filtered = filterEmptySearch(params);
  } else if ((singleCharacterSearch(query, params) && preparedExact !== null) || (exact = isExactSearch(query, params))) {
    // Copy a borrowed scope before any in-place result sort.
    filtered = applyFilters(preparedExact ?? exactSearchMatches(query, params, searchFolders), params);
  } else {
    filtered = fuzzySearchMatches(query, params, searchFolders);
  }
  ordered = orderSearchMatches(filtered, query, params, searchFolders, exact);
  searchOrderCache.set(cacheKey, ordered);
  while (searchOrderCache.size > SEARCH_ORDER_CACHE_MAX) searchOrderCache.delete(/** @type {string} */ (searchOrderCache.keys().next().value));
  return pageResult(ordered, params);
}

/** @param {number[]} filtered @param {string} query @param {SearchParams} params @param {boolean} searchFolders @param {boolean | undefined} exact */
function orderSearchMatches(filtered, query, params, searchFolders, exact) {
  if (["name", "size"].includes(/** @type {string} */ (params.sort))) return orderByNameOrSize(filtered, query, params, exact);
  // These queries have no score tokens, so stable relevance keeps this order.
  if (!query || /^[*?]+$/.test(query)) return filtered;
  return orderByRelevance(filtered, tokenize(query), searchFolders);
}

/** @param {string} query @param {SearchParams} params @param {boolean | undefined} exact @param {string[]} repos */
function canReuseExactNameOrder(query, params, exact, repos) {
  // Exact single-repo matches retain source order, so stable name ties match
  // the prepared repository order. Fuzzy, unusual and cold paths still sort.
  // A prepared single character skipped classification. Punctuation can
  // still qualify as implicit exact, but an ordinary letter cannot.
  return (exact ?? isExactSearch(query, params)) && repoWildcardProofSafe
    && Array.isArray(repos) && repos.length === 1 && typeof repos[0] === "string" && !!repos[0];
}

/** @param {number[]} filtered @param {number[] | null} order @param {boolean} ready */
function reuseDenseOrder(filtered, order, ready) {
  if (ready && order && filtered.length <= SORT_REUSE_MAX_INDICES && filtered.length * 3 > order.length * 2) {
    const keep = new Set(filtered);
    return order.filter(index => keep.has(index));
  }
  return null;
}

/** @param {number[]} filtered @param {string} query @param {SearchParams} params @param {boolean | undefined} exact */
function orderByNameOrSize(filtered, query, params, exact) {
  const repos = /** @type {string[]} */ (params.repos || []);
  const byName = params.sort === "name";
  const ready = byName ? nameOrderReady : sizeOrderReady;
  const byRepo = byName ? repoSortedByName : repoSortedBySize;
  // Keep the bucket lookup before the reuse proof: raw repo keys can throw
  // during coercion, even when the order is cold or not eligible for reuse.
  const order = repos.length === 1 ? (byRepo[/** @type {string} */ (repos[0])] || []) : null;
  if (!query || (byName && canReuseExactNameOrder(query, params, exact, repos))) {
    const reused = reuseDenseOrder(filtered, order, ready);
    if (reused !== null) return reused;
  }
  return filtered.sort(byName ? compareRecordName : compareRecordSize);
}

/** @param {SearchParams} params @param {SearchJob} job @param {"character" | "wildcard"} kind */
async function prepareLiteralScan(params, job, kind) {
  const query = String(params.q || "").trim();
  /** @type {(fields: ReturnType<typeof getRecordSearchFields>) => boolean} */
  let matches;
  if (kind === "character") {
    if (!singleCharacterSearch(query, params)) return null;
    const lower = query.toLowerCase();
    matches = fields => matchesLiteralFields(fields, lower, params.searchFolders !== false);
  } else {
    // Keep short globs on the synchronous path, including repository proofs.
    if (query.length < 32 || !/[*?]/.test(query)
        || query.split(/\s+/).every(term => /^\*+$/.test(term))) return null;
    if (searchOrderCache.has(searchOrderKey(params))) return null;
    const terms = query.split(/\s+/).filter(Boolean).map(term => ({
      lower: term.toLowerCase(),
      matcher: /[*?]/.test(term) ? compileWildcardMatcher(term) : null,
    }));
    matches = fields => terms.every(({lower, matcher}) => matcher
      ? matchesWildcardFields(fields, matcher, params.searchFolders !== false)
      : matchesLiteralFields(fields, lower, params.searchFolders !== false));
  }
  // Both cooperative scans visit records in source order and checkpoint at
  // the same batch boundaries, including empty scopes and the final batch.
  const scope = exactSearchScope(params.repos);
  const matched = [];
  for (let start = 0; start < scope.length; start += FULLTEXT_BATCH_RECORDS) {
    assertCurrentSearch(job);
    const end = Math.min(scope.length, start + FULLTEXT_BATCH_RECORDS);
    for (let offset = start; offset < end; offset++) {
      const index = /** @type {number} */ (scope[offset]);
      const fields = getRecordSearchFields(/** @type {SearchRecord} */ (records[index]));
      if (matches(fields)) matched.push(index);
    }
    if (end < scope.length) await yieldSearchIndex();
  }
  assertCurrentSearch(job);
  return matched;
}

/** @param {SearchParams} params */
function randomRecord(params) {
  if (params.txtOnly) throw protocolError("LEGACY_TXT_RETIRED", "Legacy OCR TXT selection is retired");
  const repo = /** @type {string} */ (params.repo || "");
  const readerOnly = !!params.readerOnly;
  let candidates;
  if (readerOnly) candidates = repo ? (repoReaderRecordIndices[repo] || []) : readerRecordIndices;
  else if (repo) candidates = repoRecordIndices[repo] || [];
  else candidates = recordIndices;
  if (!candidates.length) return { record: null, id: null, generation: corpusVersion.generation };
  // NaN previously indexed the array with the string "NaN", returning missing
  // record/id fields. Treat it like an absent randomValue instead.
  const randomValue = typeof params.randomValue === "number" && !Number.isNaN(params.randomValue) ? params.randomValue : Math.random();
  const index = /** @type {number} */ (candidates[Math.min(candidates.length - 1, Math.floor(Math.max(0, randomValue) * candidates.length))]);
  return { record: records[index], id: recordIds[index], generation: corpusVersion.generation };
}

/** @param {SearchParams} params */
function folderContents(params) {
  const repo = /** @type {string} */ (params.repo || "");
  const path = cleanPath(params.path);
  const directory = getDirectoryIndex(repo);
  const node = directory.nodes[path];
  const files = (directory.files[path] || []).map(index => {
    const record = /** @type {SearchRecord} */ (records[index]);
    return { name: record.File || "", ext: record.Extension || "", size: record.Size || "" };
  });
  return {
    folders: (node ? node.children.slice() : []).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
      .map(child => ({ name: child.name, path: child.path, count: child.count })),
    files: files.sort((a, b) => /** @type {{localeCompare(value: unknown): number}} */ (a.name).localeCompare(b.name)),
    current_path: path,
    generation: corpusVersion.generation,
  };
}

/** @param {unknown[]} folders */
function canonicalDirectoryPath(folders) {
  // A compact folder array can be shared by many records. Older workers may
  // not have Object.hasOwn, and a legacy array may shadow slice/constructor.
  const own = Object.prototype.hasOwnProperty;
  if (own.call(folders, "slice") || own.call(folders, "constructor")) return false;
  for (const part of folders) if (typeof part !== "string" || !part || part.includes("/")) return false;
  return true;
}

/** @param {Record<string, DirectoryNode>} nodes */
function finalizeDirectoryNodes(nodes) {
  for (const path of Object.keys(nodes)) {
    const node = /** @type {DirectoryNode} */ (nodes[path]);
    node.children.sort((a, b) => a.name.localeCompare(b.name));
    node.hasChildren = node.children.length > 0;
    node.showSelfToggle = node.hasDirectFiles && node.hasChildren;
  }
}

/** @param {string} repo @returns {DirectoryIndex} */
function buildDirectoryIndex(repo) {
  /** @type {DirectoryNode} */
  const root = { name: /** @type {string} */ (repo.split("/").pop()), path: "", children: [], count: 0, isRoot: true, hasDirectFiles: false };
  /** @type {Record<string, DirectoryNode>} */
  const nodes = Object.create(null);
  /** @type {Record<string, number[]>} */
  const directFiles = Object.create(null);
  const checkedFolders = new WeakSet();
  let canonicalPaths = true;
  nodes[""] = root;
  for (const index of repoRecordIndices[repo] || []) {
    const record = /** @type {SearchRecord} */ (records[index]);
    root.count++;
    const folders = record.Folder || [];
    // The fast path needs the predicate's slice prefixes to match these edges.
    // Prove this only for the repository whose directory is already being built.
    if (canonicalPaths && !checkedFolders.has(folders)) {
      canonicalPaths = canonicalDirectoryPath(folders);
      if (canonicalPaths) checkedFolders.add(folders);
    }
    let path = "";
    for (const part of folders) {
      // Preserve the original value; concatenation and property access coerce it.
      const name = /** @type {string} */ (part);
      // Every traversed parent was created on the preceding iteration.
      const parent = /** @type {DirectoryNode} */ (nodes[path]);
      path = path ? path + "/" + name : name;
      if (!nodes[path]) {
        nodes[path] = { name, path, children: [], count: 0, hasDirectFiles: false };
        parent.children.push(/** @type {DirectoryNode} */ (nodes[path]));
      }
      /** @type {DirectoryNode} */ (nodes[path]).count++;
    }
    /** @type {DirectoryNode} */ (nodes[path]).hasDirectFiles = true;
    appendIndexByKey(directFiles, path, index);
  }
  finalizeDirectoryNodes(nodes);
  return { tree: root.count ? [root] : [], nodes, files: directFiles, canonicalPaths };
}

/** @param {string} repo */
function getDirectoryIndex(repo) {
  const cached = directoryIndexes.get(repo);
  if (cached) {
    directoryIndexes.delete(repo);
    directoryIndexes.set(repo, cached);
    return cached;
  }
  const directory = buildDirectoryIndex(repo);
  // Unknown repositories do not consume cache capacity. Stored file indices are
  // disjoint across repositories and therefore bounded by the loaded corpus.
  if (directory.tree.length) {
    directoryIndexes.set(repo, directory);
    while (directoryIndexes.size > DIRECTORY_INDEX_MAX) directoryIndexes.delete(/** @type {string} */ (directoryIndexes.keys().next().value));
  }
  return directory;
}

/** @param {SearchParams} params */
function folderTree(params) {
  return { tree: getDirectoryIndex(/** @type {string} */ (params.repo || "")).tree, generation: corpusVersion.generation };
}

/** @param {string} code @param {string} message */
function protocolError(code, message) {
  return Object.assign(new Error(message), {code});
}

/** @param {unknown} id */
function cancelSearch(id) {
  const pending = searchJobs.get(id);
  if (pending) pending.cancelled = true;
  return {cancelled: !!pending};
}

/** @param {unknown} type @param {SearchParams} payload @param {number} generation */
function readCorpusView(type, payload, generation) {
  if (type === "metadata") return Object.assign({ generation }, metadata);
  if (type === "random-record") return randomRecord(payload || {});
  if (type === "folder-contents") return folderContents(payload || {});
  if (type === "folder-tree") return folderTree(payload || {});
  throw protocolError("UNKNOWN_REQUEST", "Unknown Worker request: " + /** @type {string} */ (type));
}

/** @param {SearchParams} params */
function assertQueryLength(params) {
  if (Array.from(String(params.q || "")).length > 256) {
    throw protocolError("QUERY_TOO_LONG", "Search query exceeds 256 characters");
  }
}

/** @param {unknown} type @param {unknown} input @param {SearchJob} job */
async function dispatch(type, input, job) {
  // Property access on primitives is intentional; replacing it with validation
  // would change legacy errors and the order in which they are reported.
  const payload = /** @type {Record<string, unknown>} */ (input);
  if (type === "handshake") return { protocol: WORKER_PROTOCOL_VERSION };
  if (type === "cancel-search") return cancelSearch(payload.requestId);
  if (type === "load-corpus") {
    const {data, fingerprint} = await fetchGzipJSON(/** @type {string} */ (payload.url));
    return installCorpus(data, fingerprint, true);
  }
  if (type === "replace-corpus") return installCorpus(payload.data);
  // A successfully installed compact corpus can contain zero records.
  const {generation} = corpusVersion;
  if (generation === 0) throw protocolError("CORPUS_NOT_READY", "Search corpus is not ready");
  // The protocol historically forwards raw options, including unusual values.
  const params = /** @type {SearchParams} */ (payload);
  if (type !== "local-search") return readCorpusView(type, params, generation);
  assertQueryLength(params);
  // A complete cached order already includes filtering and sorting. Serve it
  // before a cooperative single-character scan can revisit the whole corpus.
  if (searchOrderCache.has(searchOrderKey(params))) {
    assertCurrentSearch(job);
    return searchLocal(params);
  }
  const searchParams = params || {};
  await prepareSearchIndex(searchParams, job);
  const prepared = await prepareLiteralScan(searchParams, job, "character")
    ?? await prepareLiteralScan(searchParams, job, "wildcard");
  assertCurrentSearch(job);
  return searchLocal(searchParams, prepared);
}

/** @param {unknown} caught */
function workerErrorDetails(caught) {
  const error = /** @type {{code?: string, message?: string} | null} */ (caught);
  return { code: error && error.code || "WORKER_ERROR", message: String(error && error.message || error) };
}

self.addEventListener("message", async function(event) {
  const message = /** @type {Record<string, unknown>} */ (/** @type {MessageEvent<unknown>} */ (event).data || {});
  const id = message.id;
  if (message.protocol !== WORKER_PROTOCOL_VERSION) {
    self.postMessage({ protocol: WORKER_PROTOCOL_VERSION, type: "response", id, ok: false, error: { code: "PROTOCOL_MISMATCH", message: "Refresh required: app/Worker protocol mismatch" } });
    return;
  }
  const job = {generation: corpusVersion.generation, cancelled: false};
  const searching = message.type === "local-search";
  try {
    if (searching) {
      if (searchJobs.size >= 32) throw protocolError("SEARCH_BUSY", "Search Worker is busy");
      searchJobs.set(id, job);
    }
    const result = await dispatch(message.type, message.payload || {}, job);
    self.postMessage({ protocol: WORKER_PROTOCOL_VERSION, type: "response", id, ok: true, result });
  } catch (caught) {
    self.postMessage({
      protocol: WORKER_PROTOCOL_VERSION,
      type: "response",
      id,
      ok: false,
      error: workerErrorDetails(caught),
    });
  } finally {
    if (searching && searchJobs.get(id) === job) searchJobs.delete(id);
  }
});
