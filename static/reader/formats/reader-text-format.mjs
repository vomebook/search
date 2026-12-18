/**
 * @typedef {{response: Promise<Response> | Response}} ReaderTextPrepared
 * @typedef {{extension?: string, resolvedReaderData?: {original_extension?: unknown} | null}} ReaderOriginalFormat
 * @typedef {object} ReaderTextHost
 * @property {() => void} assertReaderActive
 * @property {HTMLElement} content
 * @property {HTMLElement} status
 * @property {() => Promise<Response>} fetchReaderResponse
 * @property {() => void} markReaderContentReady
 * @property {() => Promise<void>} waitForReader
 * @property {(cleanup: () => void) => () => void} trackReaderResource
 * @property {() => Error} readerAbortError
 * @property {<T>(promise: T | PromiseLike<T>) => Promise<Awaited<T>>} awaitReader
 * @property {(bytes: Uint8Array, hint?: string, leading?: boolean) => string} detectTextEncoding
 * @property {{title: string}} documentState
 * @property {(entries: {label: string; depth: number; target: HTMLElement; activate(): void}[]) => void} setToc
 * @property {{query: string}} searchState
 * @property {(name: string) => unknown} nextReaderGeneration
 * @property {() => void} clearFullSearchMarks
 * @typedef {ReaderTextHost & ReaderOriginalFormat} ReaderTextContext
 */

const VCARD_PREVIEW_BYTES = 64 * 1024;

/** @param {ReaderOriginalFormat} context */
function originalTextExtension(context) {
  const original = context.resolvedReaderData?.original_extension;
  const extension = typeof original === "string" && original ? original : context.extension;
  return extension?.toLowerCase().replace(/^\./, "");
}

/** @param {ReaderOriginalFormat} context */
export function isReaderVCard(context) {
  return originalTextExtension(context) === "vcf";
}

const vCardLabels = new Map([
  ["FN", "姓名"], ["N", "姓名"], ["ORG", "单位"], ["TITLE", "职务"],
  ["TEL", "电话"], ["EMAIL", "电子邮箱"], ["ADR", "地址"], ["URL", "网址"], ["NOTE", "备注"]
]);
const vCardStructuredKeys = new Set(["ORG", "ADR", "N"]);
const vCardReservedKeys = new Set(["BEGIN", "END", "VERSION"]);

/** @param {string} raw @param {string} key */
function decodeVCardValue(raw, key) {
  const structured = vCardStructuredKeys.has(key);
  const components = [];
  let start = 0, component = "";
  // Consume escapes before delimiters so an escaped semicolon remains text.
  for (const match of raw.matchAll(/\\([\\;,nN])|;/g)) {
    component += raw.slice(start, match.index);
    start = match.index + match[0].length;
    const escape = match[1];
    if (escape) component += /^[nN]$/.test(escape) ? "\n" : escape;
    else if (structured) { components.push(component); component = ""; }
    else component += ";";
  }
  components.push(component + raw.slice(start));
  return components.filter(part => part.trim()).join(" · ");
}

/** @param {string} line */
function readVCardField(line) {
  // null rejects the card; undefined skips an unrecognized or empty field.
  // Parameters (including lists of quoted values) are metadata only.
  // Never interpret a URI, attachment or transfer encoding.
  const match = /^(?:[\da-z-]+\.)?([\da-z-]+)((?:;[\da-z-]+=(?:"[^"\r\n]*"|[^;:,"\r\n]*)(?:,(?:"[^"\r\n]*"|[^;:,"\r\n]*))*)*):([^\r\n]*)$/i.exec(line);
  if (!match) return null;
  const property = /** @type {string} */ (match[1]), parameters = match[2],
    raw = /** @type {string} */ (match[3]);
  const key = property.toUpperCase();
  if (vCardReservedKeys.has(key)) return null;
  const label = vCardLabels.get(key);
  if (!label) return undefined;
  if (/;(?:encoding|charset)=/i.test(String(parameters).replace(/"[^"]*"/g, ""))) return null;
  const value = decodeVCardValue(raw, key);
  return value.trim() ? { key, text: `${label}：${value}` } : undefined;
}

/** @param {{key: string; text: string}[]} fields @param {string} version */
function summarizeVCardFields(fields, version) {
  const hasFullName = fields.some(field => field.key === "FN");
  if (!version || (!hasFullName && (version === "4.0" || !fields.some(field => field.key === "N")))) return null;
  return fields.filter(field => !hasFullName || field.key !== "N").map(field => field.text).join("\n");
}

/** @param {string[]} lines */
function readVCardLines(lines) {
  let version = "";
  const fields = [];
  for (let index = 1; index < lines.length - 1; index++) {
    const line = /** @type {string} */ (lines[index]);
    if (/^VERSION:[34]\.0$/i.test(line)) {
      const versionValue = line.slice(8);
      // vCard 4.0 requires VERSION immediately after BEGIN; 3.0 does not.
      if (version || (versionValue === "4.0" && index !== 1)) return null;
      version = versionValue;
      continue;
    }
    const field = readVCardField(line);
    if (field === null) return null;
    if (field) fields.push(field);
  }
  return summarizeVCardFields(fields, version);
}

/** @param {string} text */
function formatVCard(text) {
  // Summarize one vCard 3.0 or 4.0. This is not a contact import or validator.
  const lines = text.replace(/\r?\n[ \t]/g, "").replace(/\r?\n$/, "").split(/\r?\n/);
  if (/** @type {string} */ (lines[0]).toUpperCase() !== "BEGIN:VCARD" ||
      /** @type {string} */ (lines.at(-1)).toUpperCase() !== "END:VCARD") return null;
  return readVCardLines(lines);
}

// Apply layout only to bounded TXT documents, after decoding and before restoring
// the position. Never replace the text used by search, speech or the original download.
const TXT_LAYOUT_BYTES = 128 * 1024;
const TXT_LAYOUT_EDITS = 1024;
const TXT_TOC_ENTRIES = 512;
const TXT_TITLE_LENGTH = 72;
const TXT_CHAPTER = /^第[ \u3000]*[\d０-９〇零一二三四五六七八九十百千万两]+[ \u3000]*([卷部篇章节回])(?:$|[ \t\u3000.．:：、—–-]+[^\r\n]+$)/u;

/** @typedef {{ start: number; end: number; heading?: string; depth?: number }} TextLayoutEdit */
/** @typedef {{element: HTMLElement; length: number}} TextBlock */

function createTxtOutline() {
  /** @type {TextLayoutEdit[]} */
  const headings = [];
  const newline = /[\r\n]/g;
  let prefix = "", lineStart = 0, heldSpace = 0, spaceText = "", skipped = false;
  /** @param {string} text @param {number} start */
  function take(text, start) {
    if (skipped) return;
    if (!prefix) {
      const trimmed = text.trimStart();
      lineStart = start + text.length - trimmed.length;
      text = trimmed;
    }
    // Ignore trailing whitespace until more content makes it internal.
    // Never retain a body-sized line or let its next chunk look like a title.
    const content = text.trimEnd();
    if (content) {
      if (prefix.length + heldSpace + content.length > TXT_TITLE_LENGTH) { skipped = true; return; }
      prefix += spaceText + content;
      heldSpace = 0;
      spaceText = "";
    }
    if (heldSpace + text.length - content.length <= TXT_TITLE_LENGTH) spaceText += text.slice(content.length);
    heldSpace = Math.min(TXT_TITLE_LENGTH + 1, heldSpace + text.length - content.length);
  }
  function finishLine() {
    if (prefix && !skipped && headings.length < TXT_TOC_ENTRIES) {
      const kind = TXT_CHAPTER.exec(prefix)?.[1];
      if (kind && !/[。！？；!?]$/u.test(prefix))
        headings.push({ start: lineStart, end: lineStart + prefix.length, heading: prefix, depth: kind === "节" ? 1 : 0 });
    }
    prefix = "";
    heldSpace = 0;
    spaceText = "";
    skipped = false;
  }
  return {
    /** @param {string} text @param {number} start */
    append(text, start) {
      let cursor = 0;
      newline.lastIndex = 0;
      // CRLF behaves like two boundaries with an empty line between them;
      // an empty line never creates a title, even across packet boundaries.
      for (let match; headings.length < TXT_TOC_ENTRIES && (match = newline.exec(text));) {
        take(text.slice(cursor, match.index), start + cursor);
        finishLine();
        cursor = newline.lastIndex;
      }
      if (headings.length < TXT_TOC_ENTRIES && cursor < text.length) take(text.slice(cursor), start + cursor);
    },
    finish() { finishLine(); return headings; },
    reset() { headings.length = 0; prefix = spaceText = ""; heldSpace = 0; skipped = false; }
  };
}

/** @param {number} total @param {number} padded @param {number} prose */
function hasProsePadding(total, padded, prose) {
  // A few indented lines are not a padding convention. Require recurring long
  // indents and sentence-like prose; keep meaningful whitespace in code/tables.
  return total >= 8 && padded * 4 >= total * 3 && prose >= 3;
}

/** @param {string} text */
function planTextLayout(text) {
  /** @type {TextLayoutEdit[]} */
  const indents = [], gaps = [];
  let total = 0, padded = 0, prose = 0, blankLines = 0;
  /** @type {TextLayoutEdit | null} */
  let gap = null;
  for (const line of text.matchAll(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g)) {
    const raw = /** @type {string} */ (line[0]), start = /** @type {number} */ (line.index);
    const label = raw.trim();
    if (!label) {
      if (gap) gap.end = start + raw.length;
      else if (++blankLines === 3) {
        gap = { start, end: start + raw.length };
        gaps.push(gap);
      }
    } else {
      blankLines = 0;
      gap = null;
      total++;
      if (label.length >= 16 && /[。！？；，、]|[.!?;](?:\s|$)/u.test(label)) prose++;
      const indent = /^[ \u3000]{8,}/u.exec(raw);
      if (indent) {
        padded++;
        indents.push({ start: start + 2, end: start + /** @type {string} */ (indent[0]).length });
      }
    }
    if (indents.length + gaps.length > TXT_LAYOUT_EDITS) return [];
  }
  const selected = /** @type {TextLayoutEdit[]} */ (
    [[], indents][Number(hasProsePadding(total, padded, prose))]
  );
  return [...selected, ...gaps];
}

// Sparse chapter lines are isolated so TOC geometry does not force a full
// layout of every 32K-character block. Dense outlines stay in their blocks.
const TXT_HEADING_ISOLATION = 4096;

/** @param {string} text @param {number} index @returns {number} */
function previousLineStart(text, index) {
  while (index > 0) {
    const code = text.charCodeAt(index - 1);
    if (code === 10 || code === 13) break;
    index--;
  }
  return index;
}

/** @param {string} text @param {number} index @returns {number} */
function nextLineEnd(text, index) {
  while (index < text.length) {
    const code = text.charCodeAt(index++);
    if (code === 10) return index;
    if (code === 13) return text.charCodeAt(index) === 10 ? index + 1 : index;
  }
  return text.length;
}

/** @param {string} value @returns {TextBlock} */
function newTextBlock(value) {
  const element = document.createElement("pre");
  element.className = "reader-text-block";
  element.textContent = value;
  return { element, length: value.length };
}

/**
 * @param {HTMLElement} pre
 * @param {TextBlock[]} blocks
 * @param {TextLayoutEdit[]} edits
 * @returns {TextBlock[]}
 */
function splitHeadingBlocks(pre, blocks, edits) {
  /** @type {TextBlock[]} */
  const output = [];
  let from = 0, editIndex = 0;
  for (const { element: block, length } of blocks) {
    const to = from + length, next = edits[editIndex];
    if (!next || next.start >= to) {
      output.push({ element: block, length });
      from = to;
      continue;
    }
    const text = /** @type {string} */ (block.textContent);
    let cursor = 0;
    for (let edit; (edit = edits[editIndex]) && edit.start < to;) {
      const start = previousLineStart(text, edit.start - from);
      const end = nextLineEnd(text, edit.end - from);
      if (cursor < start) output.push(newTextBlock(text.slice(cursor, start)));
      output.push(newTextBlock(text.slice(start, end)));
      cursor = end;
      editIndex++;
    }
    if (cursor < length) output.push(newTextBlock(text.slice(cursor)));
    from = to;
  }
  pre.replaceChildren(...output.map(entry => entry.element));
  return output;
}

/** @param {TextBlock[]} blocks @param {TextLayoutEdit[]} edits @param {boolean} emphasize */
function typesetPlainText(blocks, edits, emphasize) {
  edits.sort((a, b) => a.start - b.start);
  /** @type {{label: string; depth: number; target: HTMLElement; activate(): void}[]} */
  const toc = [];
  /** @param {HTMLElement} block @param {number} from @param {number} to @param {number} editIndex */
  function typesetBlock(block, from, to, editIndex) {
    const text = /** @type {string} */ (block.textContent);
    /** @type {Node[]} */
    const nodes = [];
    let cursor = from;
    for (let edit; (edit = edits[editIndex]) && edit.start < to;) {
      const begin = Math.max(from, edit.start), end = Math.min(to, edit.end);
      if (cursor < begin) nodes.push(document.createTextNode(text.slice(cursor - from, begin - from)));
      const span = document.createElement("span");
      const spanClasses = /** @type {string[][]} */ ([
        ["reader-text-padding", "reader-text-padding"],
        ["reader-text-chapter-anchor", "reader-text-chapter-title"]
      ]);
      const spanClass = /** @type {string[]} */ (spanClasses[Number(!!edit.heading)]);
      span.className = /** @type {string} */ (spanClass[Number(emphasize)]);
      span.textContent = text.slice(begin - from, end - from);
      nodes.push(span);
      if (edit.heading && edit.start >= from) {
        toc.push({ label: edit.heading, depth: /** @type {number} */ (edit.depth), target: span,
          activate: () => span.scrollIntoView({ block: "start" }) });
      }
      cursor = end;
      if (edit.end > to) break;
      editIndex++;
    }
    if (cursor < to) nodes.push(document.createTextNode(text.slice(cursor - from)));
    block.replaceChildren(...nodes);
    return editIndex;
  }

  let from = 0, editIndex = 0;
  for (const {element: block, length} of blocks) {
    const next = edits[editIndex];
    if (!next) break;
    const to = from + length;
    if (next.start < to) editIndex = typesetBlock(block, from, to, editIndex);
    from = to;
  }
  return toc;
}

/** @param {Uint8Array} bytes @param {number} limit */
function nonNullAsciiPrefix(bytes, limit) {
  let end = 0;
  while (end < limit) {
    const byte = /** @type {number} */ (bytes[end]);
    if (byte === 0 || byte >= 128) break;
    end++;
  }
  return end;
}

const TEXT_ENCODING_SAMPLE_BYTES = 65540;
const TEXT_LEGACY_CANDIDATES = [
  ["gb18030", "big5", "windows-1251", "windows-1252"],
  ["gb18030", "big5"]
];

/** @param {Uint8Array} bytes @param {number} start */
function skipAscii(bytes, start) {
  while (start < bytes.length && (/** @type {number} */ (bytes[start])) < 128) start++;
  return start;
}

/** @param {Uint8Array} bytes */
function bufferedSampleStart(bytes) {
  const limit = TEXT_ENCODING_SAMPLE_BYTES;
  if (bytes.length >= limit && nonNullAsciiPrefix(bytes, limit) === limit) return skipAscii(bytes, limit);
  return 0;
}

/** @param {Uint8Array | number[]} bytes */
function bomEncoding(bytes) {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return "utf-8";
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return "utf-16le";
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return "utf-16be";
  return undefined;
}

/** @param {Uint8Array} bytes */
function nulEncoding(bytes) {
  const firstNull = bytes.indexOf(0);
  if (firstNull === -1) return undefined;
  let evenNulls = 0, oddNulls = 0;
  for (let index = firstNull; index < bytes.length; index++) {
    const zero = Number(!bytes[index]);
    evenNulls += zero * ((index + 1) & 1);
    oddNulls += zero * (index & 1);
  }
  if (oddNulls > bytes.length / 8 && oddNulls > evenNulls * 4) return "utf-16le";
  if (evenNulls > bytes.length / 8 && evenNulls > oddNulls * 4) return "utf-16be";
  return undefined;
}

/** @param {string} text @param {number} offset @param {number} blockLength */
function textBlockEnd(text, offset, blockLength) {
  let end = Math.min(text.length, offset + 32768 - blockLength);
  if (end < text.length) {
    // An unbroken chunk must not rescan the already appended prefix.
    const newline = text.slice(offset, end).lastIndexOf("\n");
    if (newline >= 0) end = offset + newline + 1;
    const previous = text.charCodeAt(end - 1), next = text.charCodeAt(end);
    // Surrogate pair or CRLF splits would be invalid block boundaries.
    if ((((previous & 0xfc00) ^ 0xd800) | ((next & 0xfc00) ^ 0xdc00)) === 0 ||
        ((previous ^ 13) | (next ^ 10)) === 0) end--;
  }
  return end;
}

/** @param {HTMLElement} block @param {string} text @param {number} offset @param {number} end */
function appendBlockText(block, text, offset, end) {
  const tail = block.lastChild, part = text.slice(offset, end);
  if (tail?.nodeType === Node.TEXT_NODE) (/** @type {Text} */ (tail)).appendData(part);
  else block.appendChild(document.createTextNode(part));
  return part;
}

/** @param {ReaderTextContext} readerContext */
export function createReaderTextFormat(readerContext) {
  /** @param {Response} response */
  async function renderPlainText(response) {
    readerContext.assertReaderActive();
    const extension = originalTextExtension(readerContext), vCard = extension === "vcf";
    const outline = extension === "txt" ? createTxtOutline() : null;
    /** @type {TextBlock[]} */
    const blocks = [];
    let position = 0;
    const pre = document.createElement("div");
    pre.className = "reader-text";
    if (!vCard) readerContext.content.appendChild(pre);
    let /** @type {HTMLPreElement | null} */ block = null, blockLength = 0;
    const createBlock = () => {
      const element = document.createElement("pre");
      element.className = "reader-text-block";
      pre.appendChild(element);
      if (outline) blocks.push({ element, length: 0 });
      return element;
    };
    /** @param {string} value @param {string} encoding */
    const appendDecoded = async (value, encoding) => {
      // Unicode can contain a literal replacement character. Keep legacy
      // damaged-codepage cleanup scoped to non-Unicode decoding.
      const text = encoding.startsWith("utf-") ? value : value.replace(/\ufffd/g, "");
      let offset = 0, deadline = performance.now() + 8;
      while (offset < text.length) {
        if (!block) block = createBlock();
        const end = textBlockEnd(text, offset, blockLength);
        if (end === offset) { block = null; blockLength = 0; continue; }
        const part = appendBlockText(block, text, offset, end);
        if (!vCard) readerContext.markReaderContentReady();
        blockLength += part.length;
        if (outline) {
          outline.append(part, position);
          /** @type {TextBlock} */ (blocks.at(-1)).length = blockLength;
          position += part.length;
        }
        offset = end;
        if (offset < text.length || blockLength >= 32768) { block = null; blockLength = 0; }
        if (offset < text.length && performance.now() >= deadline) {
          await readerContext.waitForReader();
          readerContext.assertReaderActive();
          deadline = performance.now() + 8;
        }
      }
    };
    // Search may have started during streaming. The ready path already
    // reruns an open query after its text nodes and chapter targets settle.
    const invalidateSearch = () => {
      if (!vCard && readerContext.searchState.query) {
        readerContext.nextReaderGeneration("search");
        readerContext.clearFullSearchMarks();
      }
    };
    const resetText = () => {
      invalidateSearch();
      pre.textContent = "";
      block = null;
      blockLength = position = blocks.length = 0;
      outline?.reset();
    };
    /** @param {number} length */
    const finishText = async (length) => {
      if (!vCard) {
        if (!outline) return;
        const emphasize = length <= TXT_LAYOUT_BYTES;
        const edits = outline.finish();
        if (emphasize) edits.push(...planTextLayout(pre.textContent ?? ""));
        if (!edits.length) return;
        invalidateSearch();
        const typesetBlocks = !emphasize && edits.length * TXT_HEADING_ISOLATION < position
          ? splitHeadingBlocks(pre, blocks, edits)
          : blocks;
        const toc = typesetPlainText(typesetBlocks, edits, emphasize);
        if (toc.length) readerContext.setToc(toc);
        return;
      }
      readerContext.assertReaderActive();
      const summary = formatVCard(pre.textContent ?? "");
      if (summary !== null) {
        resetText();
        await appendDecoded(summary, "utf-8");
      }
      readerContext.assertReaderActive();
      readerContext.content.appendChild(pre);
      readerContext.markReaderContentReady();
    };
    const documentLimit = VoiceOfMLReaderSecurity.LIMITS.documentBytes;
    const limit = vCard ? Math.min(documentLimit, VCARD_PREVIEW_BYTES) : documentLimit;
    try { VoiceOfMLReaderSecurity.assertResponseSize(response, limit); }
    catch (reason) {
      if (vCard) void response.body?.cancel().catch(() => {});
      throw reason;
    }
    if (!response.body?.getReader) {
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength > limit) {
        throw Object.assign(new Error("READER_RESOURCE_LIMIT"), { code: "READER_RESOURCE_LIMIT" });
      }
      readerContext.assertReaderActive();
      const start = bufferedSampleStart(bytes);
      const decoder = new TextDecoder(readerContext.detectTextEncoding(
        bytes.subarray(start, start + TEXT_ENCODING_SAMPLE_BYTES), readerContext.documentState.title, start === 0));
      await appendDecoded(decoder.decode(bytes), decoder.encoding);
      await finishText(bytes.byteLength);
      return;
    }
    return renderTextStream(response.body.getReader(), { pre, vCard, limit, appendDecoded, resetText, finishText });
  }

  /**
   * @param {ReadableStreamDefaultReader<Uint8Array>} reader
   * @param {{pre: HTMLElement; vCard: boolean; limit: number;
   *   appendDecoded(value: string, encoding?: string): Promise<void>;
   *   resetText(): void; finishText(length: number): Promise<void>}} target
   */
  async function renderTextStream(reader, { pre, vCard, limit, appendDecoded, resetText, finishText }) {
    const /** @type {Uint8Array[]} */ sampleChunks = [],
      /** @type {number[]} */ signature = [],
      previewDecoder = new TextDecoder("utf-8");
    const untrack = readerContext.trackReaderResource(() => {
      reader.cancel(readerContext.readerAbortError()).catch(() => {});
    });
    let sampleLength = 0,
      committedAscii = false,
      displayedSampleSize = 0,
      previewLeadingAscii = true,
      /** @type {TextDecoder | null} */ utf8Preview = new TextDecoder("utf-8", { fatal: true }),
      previewText = "";
    const clearUtf8Preview = () => {
      delete pre.dataset.textPreview;
      utf8Preview = null;
      previewText = "";
    };
    /** @param {Uint8Array} chunk */
    const showUtf8Preview = chunk => {
      if (vCard || !utf8Preview) return;
      if (displayedSampleSize || chunk.includes(0)) { clearUtf8Preview(); return; }
      let decoded;
      try { decoded = utf8Preview.decode(chunk, { stream: true }); }
      catch (_) { clearUtf8Preview(); return; }
      // Keep this tentative, bounded text out of the document's text nodes so
      // search, speech and bookmark excerpts cannot consume a charset guess.
      if (previewText.length < 2048) {
        const end = 2048 - previewText.length;
        const last = decoded.charCodeAt(end - 1);
        previewText += decoded.slice(0, last >= 0xd800 && last <= 0xdbff ? end - 1 : end);
        if (/^(?:[^\u3400-\u9fff]*[\u3400-\u9fff]){4}/.test(previewText)) {
          pre.dataset.textPreview = previewText;
          readerContext.markReaderContentReady();
        }
      }
    };
    const startDecoder = async () => {
      // Use the fixed sample bytes without copying a contiguous view.
      let sample;
      if (sampleChunks.length === 1) sample = /** @type {Uint8Array} */ (sampleChunks[0]);
      else {
        sample = new Uint8Array(sampleLength);
        let offset = 0;
        for (const chunk of sampleChunks) {
          sample.set(chunk, offset);
          offset += chunk.byteLength;
        }
      }
      const encoding = readerContext.detectTextEncoding(sample, readerContext.documentState.title, !committedAscii);
      // Do not strip an internal UTF-8 BOM after an ASCII preface.
      const decoder = new TextDecoder(encoding, { ignoreBOM: committedAscii });
      clearUtf8Preview();
      if (decoder.encoding.startsWith("utf-16") && displayedSampleSize) {
        // A late NUL pattern can choose UTF-16 even after the ASCII preview
        // stopped. Rebuild from byte zero, not the ASCII preview's byte offset.
        resetText();
        displayedSampleSize = 0;
      }
      await appendDecoded(decoder.decode(sample.subarray(displayedSampleSize), { stream: true }), decoder.encoding);
      sampleChunks.length = 0;
      return decoder;
    };
    /** @param {Uint8Array} value */
    function rememberSample(value) {
      sampleChunks.push(value);
      sampleLength += value.byteLength;
      for (let i = 0; i < value.byteLength && signature.length < 3; i++) signature.push(/** @type {number} */ (value[i]));
    }
    /** @param {Uint8Array} value */
    function previewAsciiPrefix(value) {
      if (!previewLeadingAscii) return undefined;
      const asciiLength = nonNullAsciiPrefix(value, value.length);
      previewLeadingAscii = asciiLength === value.length;
      // While previewing, every earlier sample byte was non-NUL ASCII.
      const prefixLength = sampleLength - value.length + asciiLength;
      if (value[asciiLength] === 0) {
        // A split UTF-16 prefix must not leave an ASCII preview behind.
        resetText();
        displayedSampleSize = 0;
      } else if (asciiLength && prefixLength >= 4) {
        return appendAsciiPreview(value, asciiLength, prefixLength);
      }
      return undefined;
    }
    /** @param {Uint8Array} value @param {number} asciiLength @param {number} prefixLength */
    async function appendAsciiPreview(value, asciiLength, prefixLength) {
      // Replay only the small chunks held back by the four-byte threshold.
      // After that, preview just the new chunk's prefix.
      if (!displayedSampleSize) {
        for (let i = 0; i < sampleChunks.length - 1; i++)
          await appendDecoded(previewDecoder.decode(sampleChunks[i]), "utf-8");
      }
      await appendDecoded(previewDecoder.decode(value.subarray(0, asciiLength)), "utf-8");
      displayedSampleSize = prefixLength;
    }
    // Process bytes until the sample selects a decoder; include any tail of
    // this chunk in the same decode stream before reading another packet.
    /** @param {Uint8Array} chunk */
    async function sampleChunk(chunk) {
      for (let pending = chunk; pending.length;) {
        // Pure ASCII cannot distinguish UTF-8 from a legacy code page.
        // Render it as it arrives and start a fresh bounded sample at the
        // first high byte, regardless of where the response is split.
        if (committedAscii && sampleLength === 0) {
          const skip = skipAscii(pending, 0);
          if (skip) await appendDecoded(previewDecoder.decode(pending.subarray(0, skip)), "utf-8");
          if (skip === pending.length) break;
          pending = pending.subarray(skip);
        }
        const take = Math.min(pending.length, TEXT_ENCODING_SAMPLE_BYTES - sampleLength);
        const value = take === pending.length ? pending : pending.subarray(0, take);
        pending = pending.subarray(take);
        rememberSample(value);
        // A BOM determines the decoder without waiting for the heuristic
        // sample. Retain streaming decoder state across split code units.
        if (!bomEncoding(signature)) {
          const preview = previewAsciiPrefix(value);
          if (preview) await preview;
          if (sampleLength < TEXT_ENCODING_SAMPLE_BYTES) { showUtf8Preview(value); continue; }
          if (previewLeadingAscii) {
            committedAscii = true;
            previewLeadingAscii = false;
            sampleChunks.length = 0;
            sampleLength = displayedSampleSize = 0;
            clearUtf8Preview();
            continue;
          }
        }
        const decoder = await startDecoder();
        if (pending.length) await appendDecoded(decoder.decode(pending, { stream: true }), decoder.encoding);
        return decoder;
      }
      return undefined;
    }
    try {
      let length = 0;
      /** @type {TextDecoder | undefined} */
      let decoder;
      while (true) {
        const { value, done } = await readerContext.awaitReader(reader.read());
        readerContext.assertReaderActive();
        if (done) break;
        if (!value?.byteLength) continue;
        length += value.byteLength;
        if (length > limit) {
          throw Object.assign(new Error("READER_RESOURCE_LIMIT"), { code: "READER_RESOURCE_LIMIT" });
        }
        if (decoder) await appendDecoded(decoder.decode(value, { stream: true }), decoder.encoding);
        else decoder = await sampleChunk(value);
      }
      // A successful start always returns a decoder, even for an empty sample.
      decoder ??= await startDecoder();
      await appendDecoded(decoder.decode(), decoder.encoding);
      await finishText(length);
    } catch (reason) {
      clearUtf8Preview();
      try {
        await reader.cancel(reason);
      } catch (_) {}
      throw reason;
    } finally {
      clearUtf8Preview();
      untrack();
      reader.releaseLock();
    }
  }

  /** @type {Uint8Array | undefined} */
  let cjkWeights;

  function getCjkWeights() {
    // Index just the CJK range, and only allocate this on the legacy path.
    const weights = new Uint8Array(0x9fff - 0x3400 + 1).fill(1);
    const common = "的一是在不了有和人这中大为上个国我以要他时来用们生到作地于出就分对成会可主发年动同工也能下过子说产种面而方后多定行学法所民得经之进着等部家自理起现实都体制当本性应开合因由然前外政社义事相全与关各重新内正反明原利质向道命此变结解问意建公系军情者立代通题党程展料员革文总品活长求老基资级图统知组别期论运农指区战任处理世";
    for (let i = 0; i < common.length; i++) weights[common.charCodeAt(i) - 0x3400] = 6;
    return weights;
  }

  /** @param {string} text */
  function legacyEncodingScore(text) {
    // Tally the same UTF-16 code units and weights in one pass, without
    // materializing an array of matches for each class and candidate.
    const weights = cjkWeights ??= getCjkWeights();
    let cjk = 0, cyrillic = 0, controls = 0, replacements = 0;
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i), cjkIndex = code - 0x3400;
      if (cjkIndex >>> 0 < 0x6c00) cjk += /** @type {number} */ (weights[cjkIndex]);
      else if ((code - 0x0400) >>> 0 < 0x100) cyrillic++;
      else if (code === 0xfffd) replacements++;
      else if (code < 0x20 && !(0x2600 & (1 << code))) controls++;
    }
    return Math.max(cjk, cyrillic) - controls * 20 - replacements * 40;
  }

  /** @param {Uint8Array} bytes @param {string} [hint] @param {boolean} [leading] */
  function detectTextEncoding(bytes, hint = "", leading = true) {
    // A late sample cannot reinterpret the committed ASCII prefix as UTF-16.
    if (leading) {
      const encoding = bomEncoding(bytes) ?? nulEncoding(bytes);
      if (encoding) return encoding;
    }
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: true });
      return "utf-8";
    } catch (_) {}
    if (/[\u0400-\u04ff]/.test(hint)) return "windows-1251";
    const candidates = /** @type {string[]} */ (
      TEXT_LEGACY_CANDIDATES[Number(/[\u3400-\u9fff]/.test(hint))]
    );
    let best = "gb18030",
      bestScore = -Infinity;
    for (const encoding of candidates) {
      try {
        const score = legacyEncodingScore(new TextDecoder(encoding).decode(bytes));
        if (score > bestScore) {
          best = encoding;
          bestScore = score;
        }
      } catch (_) {}
    }
    return best;
  }

  /** @param {ReaderTextPrepared} prepared */
  async function renderTextDocument(prepared) {
    let response = await prepared.response;
    if (!response.ok) response = await readerContext.fetchReaderResponse();
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    await renderPlainText(response);
    readerContext.markReaderContentReady();
    readerContext.status.textContent = "已加载";
  }

  return {
    renderPlainText,
    detectTextEncoding,
    renderTextDocument
  };
}
