/// <reference path="../typings/tts-client-strict.d.ts" />
"use strict";
/** @typedef {import('../typings/tts-client-strict').Snapshot} SpeechSnapshot
 * @typedef {import('../typings/tts-client-strict').Preview} SpeechPreview
 * @typedef {import('../typings/tts-client-strict').PreviewInput} SpeechPreviewInput
 * @typedef {import('../typings/tts-client-strict').Owner} SpeechOwner
 * @typedef {import('../typings/tts-client-strict').Saved} SpeechSaved
 * @typedef {import('../typings/tts-client-strict').History} SpeechHistory
 * @typedef {import('../typings/tts-client-strict').Adapter} SpeechAdapter
 * @typedef {import('../typings/tts-client-strict').Job} SpeechJob
 * @typedef {import('../typings/tts-client-strict').Part} SpeechPart
 * @typedef {import('../typings/tts-client-strict').Batch} SpeechBatch
 * @typedef {import('../typings/tts-client-strict').Clip} SpeechClip
 * @typedef {import('../typings/tts-client-strict').Handoff} SpeechHandoff
 * @typedef {import('../typings/tts-client-strict').StartLocator} SpeechStartLocator
 * @typedef {import('../typings/tts-client-strict').ReadOptions} SpeechReadOptions
 */
// Pure, bounded rolling source planner. All offsets refer to original UTF-16.
/** @type {typeof globalThis & {CCRDSpeechPlan: import('../typings/tts-client-strict').Plan}} */ (globalThis).CCRDSpeechPlan = (() => {
  const ending = /[。！？!?；;\n]/u;
  const sentenceClosers = /[”’"'」』）)】〕》〉］\]\s]/u;
  const ascii = /[A-Za-z0-9]/u;
  const words = typeof Intl.Segmenter === "function" ? new Intl.Segmenter("zh", { granularity: "word" }) : null;
  const connectors = "但是|可是|不过|然而|同时|而且|并且|因此|所以|此外|另外|于是|但是同时|与此同时|但是也|但是又|同时也|而是|或者|以及";
  const connectorWords = connectors.split("|").sort((a, b) => b.length - a.length);
  const connectorOnlyPattern = new RegExp("^[，,、：:\\s]*(?:(?:" + connectorWords.join("|") + ")[，,、：:\\s]*)+$", "u");
  const closersAndDash = /[”’"'」』）)】〕》〉］\]\s—…]/u;
  /** @param {string} text */
  function connectorOnly(text) {
    return connectorOnlyPattern.test(text);
  }
  const dangling = new Set(["的", "地", "得", "和", "与", "及", "或", "把", "被", "在", "对", "向", "为", "将", "不", "一", "很", "更", "最", "也", "还", "都", "就", "再", "又", "才", "没", "没有", "关于", "以及", "因为", "为了", "由于", "如果", ...connectors.split("|"), "一个", "这个", "那个", "今后", "目前", "当时", "现在", "已经", "正在", "需要", "应该", "必须", "可以", "能够", "不能", "有关", "一些"]);
  /** @param {string} text */
  function numberSpans(text) {
    const label = "(?:订单编号|訂單編號|订单号|訂單號|编号|編號|手机号|手機號|电话|電話|学号|學號|邮编|郵編|ISBN(?:-13|-10)?|IP)";
    const pattern = new RegExp(label + "[ \\t]*[:：]?[ \\t]*[A-Za-z0-9]+(?:[._/\\-][A-Za-z0-9]+)*" +
      "|(?<![A-Za-z0-9])(?:版本|[Vv]ersion|[Vv])[ \\t]*[:：]?[ \\t]*[vV]?[0-9]+(?:\\.[0-9]+)+" +
      "|(?<![A-Za-z0-9])[0-9]{4}[-/][0-9]{1,2}[-/][0-9]{1,2}(?![0-9])" +
      "|(?<![A-Za-z0-9])[0-9]{4}年[0-9]{1,2}月[0-9]{1,2}[日号]" +
      "|(?<![A-Za-z0-9])[0-9]{4}年|(?<![0-9])[0-9]+(?:\\.[0-9]+){2,}" +
      "|(?<![A-Za-z0-9])[+-]?[0-9]+/[0-9]+(?![0-9/])" +
      "|[+-]?[0-9]+(?:,[0-9]{3})*(?:\\.[0-9]+)?(?:[%％]|℃)?", "gu");
    return Array.from(text.matchAll(pattern), match => ({ start: match.index, end: match.index + match[0].length }));
  }
  /** @param {string} text */
  function wordEnds(text) {
    const atoms = numberSpans(text);
    const values = words ? Array.from(words.segment(text), value => ({ end: value.index + value.segment.length, word: value.segment.trim() })) :
      Array.from(text.matchAll(/[^，,。！？!?；;：:\n]+[，,。！？!?；;：:\n]?/gu), value => ({ end: value.index + value[0].length, word: "" }));
    return values.filter(value => !atoms.some(atom => atom.start < value.end && value.end < atom.end));
  }
  // First-batch clip sizes (goal, ceiling characters), like ElevenLabs'
  // chunk_length_schedule. Production CPU synthesis runs at ~0.65-0.72 s per
  // second of audio (2026-10-20 cold CW:0), so a clip may be at most ~1.4x the
  // previous one or it is not ready when the previous clip's speech ends.
  /** @type {[number, number][]} */
  const RAMP = [[16, 30], [24, 40], [34, 56], [50, 78], [72, 110]];
  /** @typedef {{end: number, word: string}} WordCut */
  /** @typedef {{text: string, cuts: WordCut[], offsets: number[]}} PhraseSource */
  /** @param {Iterable<string>} chars @param {number} start */
  function codePointOffsets(chars, start) {
    const offsets = [start];
    for (const char of chars) { start += char.length; offsets.push(start); }
    return offsets;
  }
  /** @param {PhraseSource} source @param {number} start @param {boolean} short
   * @param {number} previous @param {boolean} ramping */
  function findPhraseMarks({ text, cuts, offsets }, start, short, previous, ramping) {
    const position = offsets.indexOf(start), last = offsets.length - 1;
    /** @param {number} goal @param {number} limit */
    const marks = (goal, limit) => {
      const ceiling = offsets[Math.min(last, position + limit)] ?? text.length;
      const inRange = cuts.filter(value => value.end > start).filter(value => value.end <= ceiling);
      const minimumNatural = start + (short ? 5 : Math.min(20, goal / 2));
      /** @param {WordCut} value */
      const naturalText = value => text.slice(start, value.end);
      return { target: offsets[Math.min(last, position + goal)] ?? text.length,
        hard: inRange.find(value => endsSentence(text, value.end)),
        natural: inRange.filter(value => value.end > minimumNatural)
          .filter(value => /[，,：:、—…][”’"'」』）)\t \r]*$/u.test(naturalText(value)))
          .filter(value => !connectorOnly(naturalText(value).trim())),
        // A run of book titles (《甲》《乙》) has no comma; between titles is a weak mark.
        weak: inRange.filter(value => value.end > start + (short ? 5 : 8))
          .filter(value => text[value.end - 1] === "》").filter(value => text[value.end] === "《") };
    };
    // Keep the ramp's preferred ceiling near 1.45x the previous clip length.
    // Without a punctuation mark, widen the window: a mid-phrase cut fades its last words.
    const index = !previous ? 0 : previous < 72 ? Math.max(1, RAMP.findIndex(([, limit]) => previous * 1.45 <= limit)) : -1;
    const size = ramping ? RAMP[index] : undefined;
    if (!size) return marks(90, 120);
    const [goal, limit] = size;
    let found = marks(goal, previous ? Math.min(limit, Math.max(goal + 4, Math.round(previous * 1.45))) : limit);
    /** @type {[number, number][]} */
    const widerSizes = [...RAMP.slice(index + 1), [90, 120]];
    for (const size of widerSizes) {
      if ([found.hard, found.natural.length].some(Boolean)) break;
      const wider = marks(...size);
      // Prefer a nearer title boundary to a much longer clip.
      const previousWeak = found.weak.at(-1);
      if (previousWeak && !wider.natural.some(value => value.end <= previousWeak.end + 8)) break;
      found = wider;
    }
    return found;
  }
  /** @param {PhraseSource} source @param {number} start @param {number} target */
  function wholeWordEnd({ text, cuts }, start, target) {
    const any = cuts.filter(value => value.end > start).filter(value => value.end <= target);
    const choices = any.filter(value => !dangling.has(value.word));
    const next = cuts.find(value => value.end > start);
    const chosen = [choices.at(-1), any.at(-1), next].find(Boolean);
    return chosen ? chosen.end : text.length;
  }
  /** @param {PhraseSource} source @param {number} start @param {boolean} short
   * @param {ReturnType<typeof findPhraseMarks>} marks */
  function selectPhraseEnd(source, start, short, { target, hard, natural, weak }) {
    const preferred = natural.length ? natural : weak, firstMark = preferred[0];
    if (short && firstMark && (!hard || firstMark.end < hard.end)) return firstMark.end; // First audio starts sooner.
    if (hard) return hard.end; // Never merge different spoken sentences in one part.
    const lastMark = preferred.at(-1);
    return lastMark ? lastMark.end : wholeWordEnd(source, start, target);
  }
  /** @param {PhraseSource} source @param {number} start @param {number} end */
  function finishPhrase({ text, cuts }, start, end) {
    // Keep leading connectives with their predicate, not in a tiny independent clip.
    if ([end < text.length, connectorOnly(text.slice(start, end).trim())].every(Boolean)) {
      const next = cuts.filter(value => value.end > end).filter(value => !dangling.has(value.word))
        .find(value => !connectorOnly(text.slice(start, value.end).trim()));
      end = next ? next.end : text.length;
    }
    // Doubled marks (——, ……) and closing quotes stay with the clip they end.
    while (end < text.length && closersAndDash.test(text.charAt(end))) end += 1;
    if (end <= start) throw new Error("无法确定完整词语边界");
    if (!/[\p{L}\p{N}]/u.test(text.slice(end))) return text.length;
    return end;
  }
  /** @param {string} text */
  function phraseEnds(text, first = false, carry = 0) {
    const source = { text, cuts: wordEnds(text), offsets: codePointOffsets(text, 0) }, ends = [];
    // Re-enter the ramp after a short preceding clip: its playback time is all
    // the time the next clip has to be synthesized.
    let ramping = first || (carry > 0 && carry < 72);
    let start = 0, previous = first ? 0 : carry;
    while (start < text.length) {
      const short = first && !ends.length;
      const marks = findPhraseMarks(source, start, short, previous, ramping);
      const end = finishPhrase(source, start, selectPhraseEnd(source, start, short, marks));
      ends.push(end);
      previous = end - start; start = end;
      if (previous >= 72) ramping = false;
    }
    return ends;
  }
  /** @param {string} text @param {number} offset */
  function wordStart(text, offset) {
    offset = safe(text, offset);
    if (!offset || offset === text.length) return offset;
    const begin = safe(text, Math.max(0, offset - 96));
    const nearby = text.slice(begin, offset + 128), relative = offset - begin;
    const atom = numberSpans(nearby).find(value => value.start < relative && relative < value.end);
    if (atom) return begin + atom.start;
    if (words) {
      for (const value of words.segment(nearby)) {
        if (value.isWordLike && value.index < relative && relative < value.index + value.segment.length) return begin + value.index;
      }
    }
    return offset;
  }
  /** @param {string} text @param {number} offset */
  function safe(text, offset) {
    offset = Math.max(0, Math.min(text.length, Math.floor(offset)));
    return offset && /[\uDC00-\uDFFF]/u.test(text[offset] || "") && /[\uD800-\uDBFF]/u.test(text.charAt(offset - 1)) ? offset - 1 : offset;
  }
  /** @param {string} text @param {number} index */
  function boundary(text, index) {
    return ending.test(text.charAt(index)) || (text[index] === "." && !ascii.test(text[index + 1] || "") && !listMarker(text, index));
  }
  // "1." / "12." / "一." / "(3)." at a line or clause start number the item that
  // follows; that period must not end a sentence ("1." spoken alone, then the item).
  /** @param {string} text @param {number} index */
  function listMarker(text, index) {
    let cursor = index;
    const closed = cursor > 0 && /[)）]/u.test(text.charAt(cursor - 1));
    if (closed) cursor -= 1;
    const digits = cursor;
    while (cursor > 0 && digits - cursor < 4 && /[0-9０-９一二三四五六七八九十百]/u.test(text.charAt(cursor - 1))) cursor -= 1;
    if (cursor === digits) return false;
    if (cursor > 0 && /[(（]/u.test(text.charAt(cursor - 1))) cursor -= 1;
    else if (closed) return false;
    return cursor === 0 || /[\s。！？!?；;：:，,、]/u.test(text.charAt(cursor - 1));
  }
  // Whether text[0..end) finishes a sentence (ignoring closing quotes/space).
  /** @param {string} text @param {number} end */
  function endsSentence(text, end) {
    let index = end - 1;
    while (index > 0 && text[index] !== "\n" && sentenceClosers.test(text.charAt(index))) index -= 1;
    return index >= 0 && boundary(text, index);
  }
  // Sleep follows sentence boundaries, not synthesis clips (or semicolons).
  /** @param {string} text @param {number} start @param {number} end */
  function finishesSentence(text, start, end) {
    for (let index = end - 1; index >= start; index--) {
      const char = text.charAt(index);
      if (char === "\n") return true;
      if (sentenceClosers.test(char)) continue;
      return char !== ";" && char !== "；" && boundary(text, index);
    }
    return false;
  }
  // Clause marks for natural cut points; ASCII , and : only outside numbers/times.
  /** @param {string} text @param {number} index */
  function clause(text, index) {
    const char = text.charAt(index);
    return /[，、：；—…]/u.test(char) || ((char === "," || char === ":") && !ascii.test(text[index + 1] || ""));
  }
  /** @param {string} text @param {number} offset */
  function clauseStart(text, offset) {
    // Start/seek at the nearest preceding clause or sentence mark when it is
    // close; otherwise keep the whole-word start.
    offset = safe(text, offset);
    for (let index = offset; index > 0 && offset - index < 48; index -= 1) {
      if (boundary(text, index - 1) || clause(text, index - 1)) {
        let start = index;
        while (start < offset && /[\s”’"'」』）)]/u.test(text.charAt(start))) start += 1;
        return start;
      }
    }
    return wordStart(text, offset);
  }
  /** @param {string} text @param {number} offset */
  function sentence(text, offset) {
    offset = safe(text, offset);
    // Navigation examines nearby source, not a document-sized sentence/DOM list.
    let start = offset;
    while (start > 0 && offset - start < 4096 && !boundary(text, start - 1)) start -= 1;
    while (start < offset && /[\s”’"'」』）)]/u.test(text.charAt(start))) start += 1;
    let end = Math.max(start, offset);
    while (end < text.length && end - offset < 4096) {
      const finish = boundary(text, end++);
      if (finish) break;
    }
    while (end < text.length && /[”’"'」』）)\s]/u.test(text.charAt(end))) end += 1;
    return { start: safe(text, start), end: safe(text, end) };
  }
  /** @param {{start: number, segment_ends: number[]}} batch @param {number} offset */
  function partIndex(batch, offset) {
    const relative = offset - batch.start;
    if (relative === 0) return 0;
    const previous = batch.segment_ends.indexOf(relative);
    return previous >= 0 && previous + 1 < batch.segment_ends.length ? previous + 1 : -1;
  }
  /** @param {string} text @param {number} offset */
  function previousSentence(text, offset) {
    let cursor = sentence(text, offset).start - 1;
    while (cursor > 0 && /[”’"'」』）)\s]/u.test(text.charAt(cursor))) cursor -= 1;
    return sentence(text, Math.max(0, cursor)).start;
  }
  /** @param {string} text @param {number[]} offsets @param {number} end @param {number} minimum
   * @param {(text: string, position: number) => boolean} isMark */
  function lastBatchMark(text, offsets, end, minimum, isMark) {
    for (let index = end - 1; index >= minimum; index -= 1) {
      const position = offsets[index];
      if (position !== undefined && isMark(text, position)) return index + 1;
    }
    return 0;
  }
  // Dates and identifiers stay whole across an API batch boundary.
  /** @param {string} nearby @param {number[]} offsets @param {number} start @param {number} end */
  function wholeBatchAtom(nearby, offsets, start, end) {
    const atoms = /(?:[0-9]{4}年[0-9]{1,2}月[0-9]{1,2}[日号]|[0-9]{4}年|[A-Za-z0-9]+(?:[._/\-][A-Za-z0-9]+)*)/gu;
    const boundaryOffset = offsets[end];
    for (const match of nearby.matchAll(atoms)) {
      const begin = start + match.index, stop = begin + match[0].length;
      if (boundaryOffset !== undefined && begin < boundaryOffset && boundaryOffset < stop) {
        const found = offsets.indexOf(begin > start ? begin : stop);
        return found > 0 && found <= 800 ? found : end;
      }
    }
    return end;
  }
  /** @param {string} text @param {number} start @param {number} limit */
  function batchStop(text, start, limit) {
    const chars = Array.from(text.slice(start, start + 1800)), offsets = codePointOffsets(chars, start);
    const windowLimit = Math.min(chars.length, 800), nearby = text.slice(start, offsets[windowLimit]);
    let end = Math.min(limit, chars.length), punctuated = false;
    if ((offsets[end] ?? text.length) < text.length) {
      // Prefer a sentence, then a clause, over an arbitrary word.
      const mark = lastBatchMark(text, offsets, end, Math.floor(limit / 2), boundary) ||
        lastBatchMark(text, offsets, end, Math.floor(limit / 4), clause);
      if (mark) {
        punctuated = true; end = mark;
        while (end < windowLimit && /[”’"'」』）)\s—…]/u.test(chars[end] ?? "")) end += 1;
      }
      end = wholeBatchAtom(nearby, offsets, start, end);
    }
    const stop = offsets[end] ?? /** @type {number} */ (offsets.at(-1));
    const lastCandidate = wordEnds(nearby)
      .filter(value => value.end <= stop - start && value.end > 0 && !dangling.has(value.word)).at(-1);
    return lastCandidate && stop < text.length && !punctuated ? start + lastCandidate.end : stop;
  }
  /** @param {string} text @param {number} offset */
  function batch(text, offset, first = false, carry = 0, exact = false) {
    // The first batch holds the whole short-to-long clip ramp (see RAMP).
    const start = first && !exact ? clauseStart(text, offset) : safe(text, offset);
    if (start >= text.length) return null;
    let stop = batchStop(text, start, first ? 260 : 480);
    let body = text.slice(start, stop), ends = phraseEnds(body, first, carry);
    const finalClip = ends[63];
    if (ends.length > 64 && finalClip !== undefined) { stop = start + finalClip; body = text.slice(start, stop); ends = ends.slice(0, 64); }
    return { start, end: stop, text: body, first, segment_ends: ends,
      context_before: Array.from(text.slice(Math.max(0, start - 64), start)).slice(-32).join(""),
      context_after: Array.from(text.slice(stop, stop + 64)).slice(0, 32).join("") };
  }
  return { safe, sentence, batch, phraseEnds, wordEnds, wordStart, clauseStart, numberSpans, partIndex, previousSentence, finishesSentence };
})();

if (typeof document !== "undefined") /** @type {Window & {CCRDSpeech?: unknown}} */ (window).CCRDSpeech = (() => {
  const ORIGIN = "https://vomebook-hitokoto.hf.space";
  const plan = /** @type {typeof globalThis & {CCRDSpeechPlan: import('../typings/tts-client-strict').Plan}} */ (globalThis).CCRDSpeechPlan;
  /** @param {string} selector */
  const $ = selector => document.querySelector(selector);
  /** @template T @param {boolean} condition @param {T} yes @param {T} no @returns {T} */
  function choose(condition, yes, no) { return condition ? yes : no; }
  /** @param {unknown} value @param {string} key @returns {unknown} */
  function optionalField(value, key) { return value == null ? undefined : Reflect.get(Object(value), key); }
  /** @template T @param {T | undefined} value @param {T} fallback @returns {T} */
  function withDefault(value, fallback) { return value === undefined ? fallback : value; }
  /** @param {number | undefined} value @returns {number} */
  function orZero(value) { return value ?? 0; }
  /** @template T @param {T | null | undefined} value @param {T} fallback @returns {T} */
  function orValue(value, fallback) { return value || fallback; }
  const panel = /** @type {HTMLElement | null} */ ($("#speech-panel"));
  if (!panel) return null; // Mixed cached shells must still search normally.
  return mountPanel(panel);
  /** @param {HTMLElement} panel */
  function mountPanel(panel) {
    const status = /** @type {Element} */ ($("#speech-status")), play = /** @type {HTMLButtonElement} */ ($("#speech-play"));
    const previous = /** @type {HTMLButtonElement} */ ($("#speech-previous")), next = /** @type {HTMLButtonElement} */ ($("#speech-next"));
    const pitch = /** @type {HTMLInputElement} */ ($("#speech-pitch")), speed = /** @type {HTMLInputElement} */ ($("#speech-speed")), timer = /** @type {HTMLSelectElement} */ ($("#speech-timer"));
    const visible = /** @type {HTMLButtonElement} */ ($("#speech-visible")), locate = /** @type {HTMLButtonElement} */ ($("#speech-locate"));
    const collapse = /** @type {Element} */ ($("#speech-collapse")), stopButton = /** @type {Element} */ ($("#speech-stop"));
    if (![status, play, previous, next, pitch, speed, timer, visible, locate, collapse, stopButton].every(Boolean)) return null;
    return initialize(panel, status, play, previous, next, pitch, speed, timer, visible, locate, collapse, stopButton);
  }
  /** @param {HTMLElement} panel @param {Element} status @param {HTMLButtonElement} play
   * @param {HTMLButtonElement} previous @param {HTMLButtonElement} next @param {HTMLInputElement} pitch
   * @param {HTMLInputElement} speed @param {HTMLSelectElement} timer @param {HTMLButtonElement} visible
   * @param {HTMLButtonElement} locate @param {Element} collapse @param {Element} stopButton */
  function initialize(panel, status, play, previous, next, pitch, speed, timer, visible, locate, collapse, stopButton) {
  /** @type {SpeechPreview | null} */ let preview = null;
  /** @type {SpeechOwner | null} */ let owner = null;
  /** @type {SpeechSaved | null} */ let saved = null;
  /** @type {HTMLAudioElement | null} */ let audio = null;
  let switching = false;
  let sleepDeadline = 0, finishSentence = false;
  /** @type {number | undefined} */ let sleepTimer;
  /** @type {HighlightRegistry | null} */ let markedRegistry = null;
  // The Reader adapter supplies append-only text and maps offsets into its DOM.
  // NEED covers one batch plus its planning context; growth targets LOOKAHEAD.
  const LOOKAHEAD = 2400, NEED = 1800;
  let starting = 0, pendingStart = false, playAttempt = 0;
  /** @type {(() => void) | null} */ let retryStart = null;
  function cancelStart() { starting++; pendingStart = false; retryStart = null; }
  /** @param {import('../typings/tts-client-strict').StartLocator} locate @param {(offset: number) => void} ready
   * @param {string} message @param {(() => string) | undefined} [progress] */
  async function waitToStart(locate, ready, message, progress) {
    const token = ++starting;
    const restart = () => { void waitToStart(locate, ready, message, progress); };
    retryStart = restart;
    pendingStart = true; notice(message); show(); controls();
    const tick = progress && setInterval(() => {
      if (token !== starting) { clearInterval(tick); return; }
      const text = progress();
      if (text) notice(text);
    }, 500);
    try {
      const found = await locate();
      if (token !== starting) return;
      pendingStart = false; retryStart = null;
      if (found !== null) ready(found);
    } catch (_) {
      if (token === starting) notice("正文载入失败 · 点击继续重试，进度保留");
    } finally {
      clearInterval(tick);
      if (token === starting) { pendingStart = false; controls(); }
    }
  }
  /** @param {SpeechSnapshot} snapshot */
  function more(snapshot) { return !snapshot.adapter.done; }
  /** @param {SpeechSnapshot} snapshot @param {number} offset */
  function loaded(snapshot, offset) { return !more(snapshot) || snapshot.text.length >= offset + NEED; }
  /** @param {SpeechSnapshot | undefined} a @param {SpeechSnapshot} b */
  function sameSource(a, b) { return !!a && a.id === b.id && a.adapter === b.adapter; }
  /** @param {SpeechSnapshot} snapshot @param {number} offset @param {SpeechOwner} value */
  function grow(snapshot, offset, value) {
    if ([!more(snapshot), snapshot.growing].some(Boolean)) return;
    snapshot.growing = Promise.resolve(snapshot.adapter.ensure(offset + LOOKAHEAD)).catch(() => {
      if (live(value)) { value.blocked = true; notice("正文载入失败 · 点击继续重试，进度保留"); }
    }).finally(() => {
      snapshot.growing = null;
      if ([live(value), value.wantsPlay, !value.blocked].every(Boolean)) { advance(value); pump(value); }
      controls();
    });
  }
  // Bounded in-memory MP3 clips. Every HF round-trip costs about a second, so
  // sentence changes and seeks play already-published parts from memory.
  const CLIP_LIMIT = 48, CLIP_BYTES = 4 * 1024 * 1024, CLIP_AHEAD = 4, CLIP_LOADS = 2;
  /** @type {Map<string, SpeechClip>} */
  const clips = new Map();
  // Speculation-only cooldowns: at most 64 part indices per live job, no audio or timers.
  const CLIP_RETRY_MS = 2000;
  /** @type {WeakMap<SpeechJob, number[]>} */
  const clipRetryAt = new WeakMap();
  let clipBytes = 0, clipLoads = 0;

  /** @param {string} text */
  function notice(text) { status.textContent = text; }
  /** @param {SpeechOwner} value */
  function live(value) { return owner === value && !value.cancelled; }
  function nonce() { return Array.from(crypto.getRandomValues(new Uint8Array(24)), value => value.toString(16).padStart(2, "0")).join(""); }
  // ToString via template interpolation matches the coercion performed by RegExp.test
  // and encodeURIComponent (including throwing for symbols).
  /** @param {unknown} value */
  function stringValue(value) { return `${value}`; }
  /** @param {unknown} id */
  function release(id, keepalive = false) {
    if (id) fetch(`${ORIGIN}/tts/jobs/${encodeURIComponent(stringValue(id))}`, { method: "DELETE", credentials: "omit", keepalive }).catch(() => {});
  }
  /** @param {SpeechBatch | null} batch */
  function lastClip(batch) { const ends = batch?.segment_ends || []; return (ends.at(-1) ?? 0) - (ends.at(-2) ?? 0); }
  /** @param {SpeechOwner} value @param {SpeechJob} job @param {SpeechPart} part */
  function clipKey(value, job, part) { return `${value.snapshot.id}\n${value.pitch}\n${job.batch.start + part.start}\n${job.batch.start + part.end}`; }
  /** @param {string} key */
  function dropClip(key) {
    const entry = clips.get(key);
    if (!entry) return;
    clips.delete(key);
    entry.controller?.abort();
    if (entry.url) { URL.revokeObjectURL(entry.url); clipBytes -= entry.bytes; }
  }
  function clearClips() { for (const key of Array.from(clips.keys())) dropClip(key); }
  /** @param {string} key */
  function clipUrl(key) {
    const entry = clips.get(key);
    if (!entry?.url) return "";
    clips.delete(key); clips.set(key, entry); // Least recently used order.
    return entry.url;
  }
  /** @param {string} key @param {SpeechClip} entry @param {Blob} blob */
  function storeClip(key, entry, blob) {
    entry.url = URL.createObjectURL(blob); entry.bytes = blob.size; clipBytes += blob.size;
    const protectedUrls = [audio?.getAttribute("src"), spare?.getAttribute("src")];
    for (const [other, item] of Array.from(clips)) {
      if (![clips.size > CLIP_LIMIT, clipBytes > CLIP_BYTES].some(Boolean)) break;
      if ([other === key, !item.url, protectedUrls.includes(item.url)].some(Boolean)) continue;
      dropClip(other);
    }
  }
  /** @param {SpeechOwner} value @param {SpeechJob} job @param {SpeechPart} part */
  function fetchClip(value, job, part) {
    const key = clipKey(value, job, part);
    const retryAt = clipRetryAt.get(job)?.[part.index] ?? 0;
    if ([clips.has(key), clipLoads >= CLIP_LOADS, !part.audio_url, retryAt > performance.now()].some(Boolean)) return;
    /** @type {SpeechClip} */
    const entry = { url: "", bytes: 0, controller: new AbortController() };
    const miss = () => {
      if (clips.get(key) !== entry) return; // Aborted or superseded preloads don't count.
      // Both the completion refill and the playback pump honor this; advance still uses the audio URL.
      const retryAt = clipRetryAt.get(job) || [];
      retryAt[part.index] = performance.now() + CLIP_RETRY_MS;
      clipRetryAt.set(job, retryAt);
      clips.delete(key);
    };
    clips.set(key, entry); clipLoads += 1;
    fetch(ORIGIN + part.audio_url, { credentials: "omit", signal: /** @type {AbortController} */ (entry.controller).signal })
      .then(response => {
        if (![response.ok, (response.headers.get("Content-Type") || "").startsWith("audio/mpeg")].every(Boolean)) return null;
        return response.blob();
      })
      .then(blob => {
        // Clearing removes the entry; a new fetch for the same key has a different entry.
        if (clips.get(key) !== entry) return;
        entry.controller = null;
        if (!blob || blob.size !== part.bytes) miss();
        else storeClip(key, entry, blob);
      })
      .catch(miss)
      .finally(() => {
        clipLoads -= 1;
        if ([live(value), value.wantsPlay, value.current].every(Boolean)) {
          prefetchAhead(value, /** @type {NonNullable<SpeechOwner['current']>} */ (value.current).job);
          if (audio && [!handoff, !retiring, !audio.paused].every(Boolean)) armHandoff(value); // the next clip just arrived
        }
      });
  }
  // The part already loading from its URL is not downloaded a second time.
  /** @param {SpeechOwner} value @param {SpeechJob} job */
  function streamingCurrentPart(value, job) {
    const current = value.current;
    if (!current || current.job !== job) return false;
    return !(/** @type {HTMLAudioElement} */ (audio).getAttribute("src") || "").startsWith("blob:");
  }
  /** @param {SpeechOwner} value @param {SpeechJob} job */
  function prefetchAhead(value, job) {
    // Current, a few following parts and the next batch's first parts only;
    // nothing speculative while paused or after "finish this sentence".
    if ([finishSentence, !live(value), !value.wantsPlay, job.preloaded, job.stale].some(Boolean)) return;
    const from = value.part + Number(streamingCurrentPart(value, job));
    /** @type {[SpeechJob, SpeechPart][]} */
    const wanted = job.parts.slice(Math.max(0, from), value.part + CLIP_AHEAD + 1).map(part => [job, part]);
    const following = value.jobs.get(job.batch.end);
    if ([Boolean(following), !following?.preloaded].every(Boolean)) {
      const activeFollowing = /** @type {SpeechJob} */ (following);
      for (const part of activeFollowing.parts.slice(0, CLIP_AHEAD + 1 - wanted.length)) wanted.push([activeFollowing, part]);
    }
    for (const [item, part] of wanted) fetchClip(value, item, part);
  }
  function clearPreload() {
    for (const [key, entry] of Array.from(clips)) if (entry.controller) dropClip(key);
  }
  /** @param {SpeechOwner} value @param {SpeechJob} job */
  function remember(value, job) {
    if ([job.state !== "ready", !job.used].some(Boolean)) return;
    value.history = [{ ...job.batch, parts: job.parts.slice() }, ...value.history.filter(batch => batch.start !== job.batch.start)].slice(0, 2);
  }
  /** @param {SpeechOwner} value @param {SpeechJob} job */
  function discard(value, job) {
    remember(value, job);
    job.cancelled = true;
    value.jobs.delete(job.batch.start);
    release(job.id);
  }
  /** @param {SpeechOwner} value @param {boolean} [keepFollowing] */
  function discardUnready(value, keepFollowing) {
    const keep = !!keepFollowing;
    const { start, end } = value.batch;
    for (const job of Array.from(value.jobs.values())) {
      const keepTarget = keep && job.batch.start === end;
      if ([job.batch.start !== start, !keepTarget, job.state !== "ready"].every(Boolean)) discard(value, job);
    }
  }
  function playbackSettings() { return { rate: Number(speed.value), timer: timer.value, deadline: sleepDeadline }; }
  function clearSleep() {
    clearTimeout(sleepTimer); sleepDeadline = 0; finishSentence = false; timer.value = "off";
  }
  function checkSleep() {
    if (sleepDeadline && Date.now() >= sleepDeadline) { stop("睡眠定时已结束，可继续朗读"); return true; }
    return false;
  }
  /** @param {number} [deadline] */
  function armSleep(deadline) {
    if (deadline === undefined) deadline = choose(!["off", "clip"].includes(timer.value), Date.now() + Number(timer.value) * 60000, 0);
    clearTimeout(sleepTimer);
    sleepDeadline = deadline;
    finishSentence = timer.value === "clip";
    if ([Boolean(finishSentence), Boolean(owner)].every(Boolean)) {
      cancelHandoff(); clearPreload();
      discardUnready(/** @type {SpeechOwner} */ (owner));
    }
    function tickSleep() { if ([!checkSleep(), Boolean(sleepDeadline)].every(Boolean)) sleepTimer = setTimeout(tickSleep, Math.min(1000, sleepDeadline - Date.now())); }
    tickSleep();
  }
  // "回到播放位置" <-> "回到原位置" (like a reader's "back to page N" after a jump):
  // after jumping, the button returns to where the reader was until the playing
  // sentence is no longer in view (the reader scrolled away / it moved on).
  /** @type {{view: unknown, grace: number} | null} */ let returnView = null;
  let locateTimer = 0;
  function playingInView() {
    const value = owner || saved;
    if (!value) return false;
    const current = /** @type {NonNullable<typeof preview>} */ (preview);
    if ([() => !current, () => current.id !== value.snapshot.id].some(check => check())) return false;
    return [current.adapter === value.snapshot.adapter, Boolean(value.snapshot.adapter.inView?.(value.position))].every(Boolean);
  }
  function updateLocate() {
    if (returnView) {
      if ([performance.now() > returnView.grace, !playingInView()].every(Boolean)) returnView = null;
    }
    const back = Number(Boolean(returnView));
    locate.textContent = /** @type {string} */ (["回到播放位置", "回到原位置"][back]);
    locate.setAttribute("aria-label", /** @type {string} */ (["回到正在朗读的句子", "回到跳转前的阅读位置"][back]));
  }
  function viewChanged() { clearTimeout(locateTimer); locateTimer = setTimeout(updateLocate, 120); }
  function saveView() {
    return preview?.adapter.saveView?.() ?? null;
  }
  /** @param {unknown} view */
  function restoreView(view) {
    if (view != null) preview?.adapter.restoreView?.(/** @type {{top: number, frame: number | null}} */ (view));
  }
  async function toggleLocate() {
    if (returnView) {
      const view = returnView.view; returnView = null;
      restoreView(view); updateLocate();
      return;
    }
    const view = saveView();
    await locateSource();
    if (view != null) returnView = { view, grace: performance.now() + 2500 };
    updateLocate();
  }
  document.addEventListener("scroll", viewChanged, { capture: true, passive: true });
  function show() {
    const parent = preview?.host?.isConnected ? preview.host : document.body;
    if (panel.parentElement !== parent) parent.append(panel);
    panel.hidden = false;
    $("[data-speech-toggle]")?.setAttribute("aria-expanded", "true");
  }
  function hide() {
    panel.hidden = true;
    const button = $("[data-speech-toggle]");
    button?.setAttribute("aria-expanded", "false");
    if ([panel.contains(document.activeElement), Boolean(button?.isConnected)].every(Boolean)) /** @type {HTMLElement} */ (button).focus({ preventScroll: true });
  }
  function updateNavigationControls() {
    if (owner) {
      const sentence = plan.sentence(owner.snapshot.text, owner.position);
      previous.disabled = sentence.start <= 0;
      next.disabled = [sentence.end >= owner.snapshot.text.length, !more(owner.snapshot)].every(Boolean);
    } else {
      previous.disabled = true;
      next.disabled = true;
    }
    visible.disabled = !preview;
    locate.disabled = [!owner, !saved].every(Boolean);
    updateLocate();
  }
  function updateToggle() {
    const button = $("[data-speech-toggle]");
    if (button) {
      button.setAttribute("aria-expanded", String(!panel.hidden));
      button.classList.toggle("speech-active", !!owner && owner.snapshot.id === preview?.id);
    }
  }
  function controls() {
    const labels = ["继续", "重试"];
    play.textContent = choose(Boolean(pendingStart || owner?.wantsPlay), "暂停", /** @type {string} */ (labels[Number(Boolean(owner?.blocked))]));
    play.setAttribute("aria-label", play.textContent + "朗读");
    play.disabled = ![pendingStart, owner, saved, retryStart].some(Boolean);
    updateNavigationControls();
    /** @type {Element} */ ($("#speech-pitch-value")).textContent = ["", "+"][Number(Number(pitch.value) > 0)] + pitch.value;
    /** @type {Element} */ ($("#speech-speed-value")).textContent = Number(speed.value).toFixed(2).replace(/0$/, "") + "×";
    updateToggle();
  }
  function clearMark() {
    if (markedRegistry) { markedRegistry.delete("ccrd-speech"); markedRegistry = null; }
  }
  /** @param {Range} range */
  function highlightRange(range) {
    // Use the range's own highlight registry without rewriting the Reader DOM.
    const doc = /** @type {Document} */ ([range.startContainer.ownerDocument, document].find(Boolean));
    const realm = doc.defaultView || globalThis;
    const registry = realm.CSS?.highlights;
    if ([registry, realm.Highlight].every(Boolean)) {
      /** @type {HighlightRegistry} */ (registry).set("ccrd-speech", new realm.Highlight(range));
      markedRegistry = /** @type {HighlightRegistry} */ (registry);
    }
  }
  /** @param {boolean} [retried] */
  function mark(retried) {
    clearMark();
    const value = /** @type {SpeechOwner} */ (owner);
    const current = /** @type {NonNullable<SpeechOwner['current']>} */ (value?.current);
    const activePreview = /** @type {NonNullable<typeof preview>} */ (preview);
    if ([() => !current, () => activePreview?.id !== value.snapshot.id].some(check => check())) return;
    const start = current.job.batch.start + current.part.start;
    const end = current.job.batch.start + current.part.end;
    const range = activePreview.adapter.range?.(start, end);
    if (!range) {
      // The adapter can bring the page into view; retry the same clip once.
      if (!retried) Promise.resolve(activePreview.adapter.follow?.(start, end)).then(() => { if (owner?.current === current) mark(true); }, () => {});
      return;
    }
    highlightRange(range);
    activePreview.adapter.follow?.(start, end);
    viewChanged();
  }
  async function locateSource() {
    const value = owner || saved;
    const skip = [
      () => !value,
      () => Boolean(preview) && /** @type {NonNullable<typeof preview>} */ (preview).id !== /** @type {NonNullable<typeof value>} */ (value).snapshot.id
    ].some(check => check());
    if (skip) return;
    // The owning adapter can rebase its window and publish itself again.
    await /** @type {NonNullable<typeof value>} */ (value).snapshot.adapter.reveal?.(/** @type {NonNullable<typeof value>} */ (value).position);
    mark();
  }
  function pause() {
    const restart = choose(Boolean(pendingStart), retryStart, null);
    cancelStart(); playAttempt++;
    if (!owner) { if (restart) { retryStart = restart; notice("已暂停"); controls(); } return; }
    owner.wantsPlay = false;
    clearPreload();
    discardUnready(owner);
    /** @type {HTMLAudioElement} */ (audio).pause(); cancelHandoff(); if (retiring) retire(); notice("已暂停"); controls();
    if ("mediaSession" in navigator) navigator.mediaSession.playbackState = "paused";
  }
  /** @param {SpeechOwner} value @param {boolean} keepalive */
  function saveAndCancelSession(value, keepalive) {
    for (const job of value.jobs.values()) remember(value, job);
    // `interrupted`: stopped by leaving the page while playing, not by the listener.
    saved = { snapshot: value.snapshot, position: value.position, history: value.history, pitch: value.pitch,
      interrupted: keepalive && !!value.wantsPlay, settings: playbackSettings() };
    value.cancelled = true; clearTimeout(value.timer);
    // Let an in-flight POST return its new job ID so update can release it.
    for (const controller of value.controllers) if (!controller.createsJob) controller.abort();
    for (const job of value.jobs.values()) release(job.id, keepalive);
  }
  /** @param {string} [message] @param {boolean} [keepalive] @param {boolean} [keepClips] */
  function stop(message, keepalive, keepClips) {
    message = withDefault(message, "已停止，可继续朗读");
    keepalive = !!keepalive;
    keepClips = !!keepClips;
    cancelStart(); playAttempt++;
    if (owner) saveAndCancelSession(owner, keepalive);
    owner = null;
    clearSleep(); clearPreload(); switching = true;
    if (audio) clearPlayer(audio);
    cancelHandoff(); if (retiring) retire();
    // An internal restart (seek outside the buffer, pitch, retry) keeps clips;
    // an explicit stop, sleep expiry or page exit releases all audio memory.
    if (!keepClips) clearClips();
    if ("mediaSession" in navigator) navigator.mediaSession.playbackState = "none";
    notice(message); controls();
  }
  // Gapless handoff (double-buffered players, as in gapless music players): the
  // next cached clip is preloaded in a second element and started when this
  // clip's speech ends, instead of waiting for its trailing guard silence and a
  // src swap/decode (measured 0.15-0.18 s per clip). The server adds at least
  // 0.22 s after every part (lost-tail guard for single-element swaps), so a
  // comma took ~0.5 s. Old clips finish their silent tail in their own element.
  const SPOKEN_PAUSE = { comma: .14, clause: .22, sentence: .32, line: .35, list: .3, heading: .45, paragraph: .55, continuation: .06 };
  /** @type {HTMLAudioElement | null} */ let spare = null;
  /** @type {HTMLAudioElement | null} */ let retiring = null;
  /** @type {SpeechHandoff | null} */ let handoff = null;
  let handoffBlocked = false;
  function newPlayer() {
    const player = new Audio(); player.preload = "auto"; player.hidden = true; player.crossOrigin = "anonymous";
    document.body.append(player);
    return player;
  }
  /** @param {HTMLAudioElement} player */
  function clearPlayer(player) { player.pause(); player.removeAttribute("src"); player.load(); }
  function cancelHandoff() {
    if (!handoff) return;
    clearTimeout(handoff.timer); handoff = null;
    if (spare && spare !== retiring) clearPlayer(spare);
  }
  function retire() {
    const old = retiring; retiring = null;
    if (old && old !== audio) clearPlayer(old);
    if (owner?.wantsPlay) armHandoff(owner);
  }
  /** @param {SpeechOwner} value */
  function nextClip(value) {
    const job = value.current?.job, part = job?.parts[value.part + 1];
    if (!part || job.stale) return null;
    const url = clipUrl(clipKey(value, job, part));
    return url ? { job, part, url } : null;
  }
  /** @param {SpeechOwner} value */
  function handoffEnabled(value) {
    return !handoffBlocked && !retiring && !finishSentence && live(value) && value.wantsPlay;
  }
  /** @param {SpeechOwner} value */
  function armHandoff(value) {
    cancelHandoff();
    const current = value.current;
    if (!current) return;
    const part = current.part, kind = /** @type {keyof typeof SPOKEN_PAUSE} */ (part.pause_kind);
    const pause = /** @type {number} */ (part.pause_after_seconds), player = /** @type {HTMLAudioElement} */ (audio);
    if ([!handoffEnabled(value), !spare, !(kind in SPOKEN_PAUSE), !(pause > 0), !Number.isFinite(player.duration)].some(Boolean)) return;
    const next = nextClip(value);
    if (!next) return;
    // Speech ends `pause_after_seconds` before the clip does; keep its intended pause.
    // Even when that pause is the whole tail (sentence, paragraph) the preloaded
    // start still saves the src swap/decode, so start just before the end.
    const at = Math.min(player.duration - pause + SPOKEN_PAUSE[kind], player.duration - .06);
    const activeSpare = /** @type {HTMLAudioElement} */ (spare);
    activeSpare.src = next.url; activeSpare.load();
    const token = handoff = { ...next, current, timer: 0 };
    const wait = () => {
      if (handoff !== token) return;
      const left = (at - /** @type {HTMLAudioElement} */ (audio).currentTime) / (/** @type {HTMLAudioElement} */ (audio).playbackRate || 1);
      if (left > .02) { token.timer = setTimeout(wait, Math.min(250, left * 1000)); return; }
      commitHandoff(value, token);
    };
    wait();
  }
  /** @param {SpeechOwner} value @param {SpeechHandoff} token */
  function canCommitHandoff(value, token) {
    return [
      () => handoff === token,
      () => owner === value,
      () => value.current === token.current,
      () => value.wantsPlay,
      () => !checkSleep()
    ].every(check => check());
  }
  /** @param {SpeechOwner} value @param {SpeechHandoff} token */
  function commitHandoff(value, token) {
    const next = /** @type {HTMLAudioElement} */ (spare);
    const invalid = [
      () => !canCommitHandoff(value, token),
      () => next.readyState < 2,
      () => next.getAttribute("src") !== token.url
    ].some(check => check());
    if (invalid) return;
    next.defaultPlaybackRate = next.playbackRate = /** @type {HTMLAudioElement} */ (audio).playbackRate;
    if ("preservesPitch" in next) next.preservesPitch = true;
    next.muted = /** @type {HTMLAudioElement} */ (audio).muted; next.volume = /** @type {HTMLAudioElement} */ (audio).volume;
    next.play().then(() => {
      // Cancellation already paused the spare; it may now belong to a newer attempt.
      if (!canCommitHandoff(value, token)) return;
      handoff = null;
      const previous = /** @type {HTMLAudioElement} */ (audio);
      previous.removeAttribute("id"); next.id = "speech-audio";
      audio = next; spare = previous; retiring = previous;
      previous.addEventListener("ended", retire, { once: true });
      setTimeout(() => { if (retiring === previous) retire(); }, 2000);
      value.part += 1;
      token.job.used = true;
      value.current = { job: token.job, part: token.part }; value.position = token.job.batch.start + token.part.start;
      notice("朗读中"); mark(); controls();
      pump(value);
    }, () => { if (handoff === token) { handoffBlocked = true; cancelHandoff(); } }); // e.g. iOS autoplay.
  }
  /** @param {Event} event */
  function clipEnded(event) {
    const value = owner;
    const invalid = [
      () => event.target !== audio,
      () => !value?.current,
      () => !/** @type {SpeechOwner} */ (value).wantsPlay,
      () => checkSleep()
    ].some(check => check());
    if (invalid) return;
    const active = /** @type {SpeechOwner} */ (value);
    const current = /** @type {NonNullable<SpeechOwner['current']>} */ (active.current);
    cancelHandoff();
    const { job, part } = current, text = active.snapshot.text;
    active.position = job.batch.start + part.end;
    active.part += 1; active.current = null;
    if (finishSentence) {
      const finished = plan.finishesSentence(text, job.batch.start + part.start, active.position);
      const exhausted = !more(active.snapshot) && active.position >= text.length;
      if ([finished, exhausted].some(Boolean)) {
        stop("本句已读完，睡眠定时结束"); return;
      }
    }
    advance(active); pump(active);
  }
  /** @param {HTMLAudioElement} player */
  function bindPlayer(player) {
    player.addEventListener("loadedmetadata", () => {
      const invalid = [() => player !== audio, () => !owner?.current, () => checkSleep()].some(check => check());
      if (invalid) return;
      const value = /** @type {SpeechOwner} */ (owner);
      switching = false; applyRate();
      if (value.wantsPlay) { playAudio(value); armHandoff(value); }
    });
    player.addEventListener("ended", clipEnded);
    player.addEventListener("pause", () => {
      const value = /** @type {SpeechOwner} */ (owner);
      const active = /** @type {HTMLAudioElement} */ (audio);
      const paused = [
        () => player === active,
        () => !!value,
        () => !switching,
        () => active.paused,
        () => !active.ended,
        () => value.wantsPlay
      ].every(check => check());
      if (paused) pause();
    });
    player.addEventListener("error", () => onPlayerError(player));
    player.addEventListener("timeupdate", () => { if (player === audio) checkSleep(); });
  }
  function createAudio() {
    if (audio) return;
    audio = newPlayer(); audio.id = "speech-audio";
    spare = newPlayer();
    bindPlayer(audio); bindPlayer(spare);
  }
  /** @param {HTMLAudioElement} player */
  function onPlayerError(player) {
    if (player !== audio) { if (handoff && player === spare) { clearTimeout(handoff.timer); handoff = null; } return; }
    {
      const value = owner;
      const active = /** @type {HTMLAudioElement} */ (audio);
      const invalid = [() => !value?.current, () => !active.hasAttribute("src")].some(check => check());
      if (invalid) return;
      const activeOwner = /** @type {SpeechOwner} */ (value);
      const current = /** @type {NonNullable<SpeechOwner['current']>} */ (activeOwner.current);
      const { job, part } = current;
      const src = /** @type {string} */ (active.getAttribute("src"));
      if ([src.startsWith("blob:"), !job.preloaded, !job.stale].every(Boolean)) {
        // A browser that cannot decode a Blob MP3 still has the unchanged GET.
        dropClip(clipKey(activeOwner, job, part)); switching = true;
        if (!activeOwner.wantsPlay) { activeOwner.current = null; active.removeAttribute("src"); active.load(); return; }
        active.src = ORIGIN + part.audio_url; active.load(); applyRate(); return;
      }
      activeOwner.blocked = true; pause(); notice("音频连接中断，点击继续重试，不跳过正文"); controls();
    }
  }
  function applyRate() {
    if (!audio) return;
    audio.defaultPlaybackRate = audio.playbackRate = Number(speed.value);
    if ("preservesPitch" in audio) audio.preservesPitch = true;
  }
  /** @param {SpeechOwner} value */
  function playAudio(value) {
    if ([() => !live(value), () => !value.wantsPlay, () => checkSleep()].some(check => check())) return;
    const current = value.current, attempt = ++playAttempt;
    /** @type {HTMLAudioElement} */ (audio).play().catch(() => {
      const stale = [
        () => attempt !== playAttempt,
        () => !live(value),
        () => !value.wantsPlay,
        () => current !== value.current
      ].some(check => check());
      if (stale) return;
      pause(); notice("音频已就绪，请点击继续播放");
    });
    if ("mediaSession" in navigator) navigator.mediaSession.playbackState = "playing";
  }
  /** @param {string} path @param {RequestInit} options @param {SpeechOwner} value @returns {Promise<unknown>} */
  /** @param {string} path @param {RequestInit} options @param {SpeechOwner} value @param {number} [timeoutMs] @returns {Promise<unknown>} */
  async function request(path, options, value, timeoutMs) {
    timeoutMs = withDefault(timeoutMs, 15000);
    const controller = Object.assign(new AbortController(), {createsJob: options.method === "POST"});
    value.controllers.add(controller);
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(ORIGIN + path, { ...options, signal: controller.signal, cache: "no-store", credentials: "omit" });
      // HF gateway/proxy failures can return an HTML page; keep the HTTP status.
      /** @type {unknown} */
      const data = await response.json().catch(() => null);
      if ([!response.ok, !data].some(Boolean)) {
        const detail = optionalField(data, "error");
        const message = /** @type {string | undefined} */ (optionalField(detail, "message"));
        const code = optionalField(detail, "code");
        const error = Object.assign(new Error(orValue(message, `语音请求失败（${response.status}）`)), {
          status: response.status, code,
          retryAfter: Math.max(2, Math.min(30, orValue(Number(response.headers.get("Retry-After")), 5)))
        });
        throw error;
      }
      return data;
    } finally { clearTimeout(timeout); value.controllers.delete(controller); }
  }
  /** @param {SpeechBatch} batch @returns {SpeechJob} */
  function newJob(batch) { return { batch, id: "", nonce: nonce(), parts: [], state: "new", retryAt: 0, failures: 0, deadline: Date.now() + 600000 }; }
  /** @param {Record<string, unknown>} clip @param {SpeechPart} part
   * @returns {clip is Record<string, unknown> & {bytes: number, data: string}} */
  function validInlineClip(clip, part) {
    return [
      () => clip.index === 0,
      () => clip.content_type === "audio/mpeg",
      () => clip.encoding === "base64",
      () => typeof clip.bytes === "number",
      () => Number.isInteger(clip.bytes),
      () => /** @type {number} */ (clip.bytes) >= 1,
      () => /** @type {number} */ (clip.bytes) <= 128 * 1024,
      () => clip.bytes === part.bytes,
      () => typeof clip.data === "string",
      () => /** @type {string} */ (clip.data).length === 4 * Math.ceil(/** @type {number} */ (clip.bytes) / 3)
    ].every(check => check());
  }
  /** @param {SpeechJob} job @param {unknown} clip @param {SpeechOwner} value */
  function acceptInline(job, clip, value) {
    const part = job.parts[0];
    if (!part) return;
    const key = clipKey(value, job, part);
    const invalid = [
      () => !job.batch.first,
      () => !isRecord(clip),
      () => clips.has(key),
      () => !validInlineClip(/** @type {Record<string, unknown>} */ (clip), part)
    ].some(check => check());
    if (invalid) return;
    const record = /** @type {Record<string, unknown> & {bytes: number, data: string}} */ (clip);
    // Transport is optional: malformed/unsupported inline bytes fall back only
    // to the already-validated canonical audio path, never an arbitrary URL.
    try {
      const decoded = atob(record.data);
      if ([decoded.length !== record.bytes, btoa(decoded) !== record.data].some(Boolean)) return;
      const entry = { url: "", bytes: 0, controller: null };
      clips.set(key, entry);
      storeClip(key, entry, new Blob([Uint8Array.from(decoded, char => char.charCodeAt(0))], { type: "audio/mpeg" }));
    } catch (_) { /* Use the ordinary immutable MP3 GET. */ }
  }
  /** @param {unknown} value @returns {value is Record<string, unknown>} */
  function isRecord(value) { return value !== null && typeof value === "object"; }
  /** Property access with JavaScript's normal primitive boxing and null behavior. @param {unknown} value @param {string} key @returns {unknown} */
  function field(value, key) {
    if (value == null) throw new TypeError(`Cannot read properties of ${value} (reading '${key}')`);
    return Reflect.get(Object(value), key);
  }
  /** @param {unknown} data */
  function responseState(data) {
    const state = field(data, "state");
    if (state === "error") {
      const error = field(data, "error");
      const message = /** @type {string | undefined} */ (optionalField(error, "message"));
      throw new Error(message || "语音合成失败，正文未跳过");
    }
    if (["expired", "cancelled"].includes(/** @type {string} */ (state))) throw Object.assign(new Error("语音任务已过期"), {status: 410});
    return state;
  }
  /** @param {unknown} data @param {SpeechOwner} value */
  function responsePitch(data, value) {
    const result = optionalField(data, "result");
    const pitch = /** @type {number | undefined} */ (optionalField(result, "pitch_semitones"));
    return pitch ?? value.pitch;
  }
  /** @param {unknown} data @param {SpeechOwner} value */
  function responseProgress(data, value) {
    const progress = field(data, "progress");
    const parts = /** @type {unknown} */ (optionalField(progress, "parts")) || [];
    const partList = /** @type {unknown[]} */ (parts);
    const invalidParts = [
      () => !Array.isArray(parts),
      () => partList.length > 64,
      () => responsePitch(data, value) !== value.pitch
    ].some(check => check());
    if (invalidParts) throw new Error("语音分段信息无效");
    const total = optionalField(progress, "total_parts");
    if (progress) {
      if ([!Number.isInteger(total), /** @type {number} */ (total) < 1,
        /** @type {number} */ (total) > 64, partList.length > /** @type {number} */ (total)].some(Boolean)) throw new Error("语音分段总数无效");
    }
    return { parts: partList, total };
  }
  /** @param {SpeechOwner} value @param {SpeechJob} job @param {Record<string, unknown>} part
   * @param {number} index @param {number} end */
  function contiguousPartEnd(value, job, part, index, end) {
    const invalid = [
      () => part.index !== index,
      () => part.start !== end,
      () => !Number.isInteger(part.end),
      () => /** @type {number} */ (part.end) <= end,
      () => /** @type {number} */ (part.end) > job.batch.text.length,
      () => orZero(/** @type {number | undefined} */ (part.pitch_semitones)) !== value.pitch,
      () => part.audio_url !== `/tts/audio/${job.id}/parts/${index}.mp3`
    ].some(check => check());
    if (invalid) throw new Error("语音分段未连续保留原文");
    return /** @type {number} */ (part.end);
  }
  /** @param {SpeechJob} job @param {unknown[]} parts @param {SpeechOwner} value */
  function validateParts(job, parts, value) {
    let end = 0;
    for (let index = 0; index < parts.length; index += 1) {
      const part = /** @type {Record<string, unknown>} */ (parts[index]);
      end = contiguousPartEnd(value, job, part, index, end);
      if (job.batch.segment_ends[index] !== end) throw new Error("语音没有按完整词句边界生成");
      const previousPart = job.parts[index];
      if (previousPart) {
        if ([previousPart.start !== part.start, previousPart.end !== part.end].some(Boolean)) throw new Error("已发布语音的原文范围发生变化");
      }
    }
    return end;
  }
  /** @param {SpeechJob} job @param {unknown} data @param {SpeechOwner} value */
  function accept(job, data, value) {
    const id = field(data, "id");
    const mismatch = choose(Boolean(job.id), job.id !== id, false);
    if ([/^[A-Za-z0-9_-]{32}$/u.test(stringValue(id)) === false, mismatch].some(Boolean)) throw new Error("语音任务标识无效");
    job.id = id;
    // Terminal status precedes validation of incomplete or malformed progress.
    const state = responseState(data);
    const { parts, total } = responseProgress(data, value);
    const end = validateParts(job, parts, value);
    if (state === "ready") {
      if ([end !== job.batch.text.length, parts.length !== total].some(Boolean)) throw new Error("语音未完整覆盖当前正文");
    }
    job.parts = /** @type {SpeechPart[]} */ (parts); job.state = state; job.preloaded = false;
    acceptInline(job, field(data, "first_audio"), value);
  }
  /** @param {SpeechOwner} value @param {SpeechJob} job */
  function requestJob(value, job) {
    if (job.id) return request(`/tts/jobs/${job.id}?after=${job.parts.length}`, {}, value);
    return request("/tts/jobs", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: job.batch.text, voice: "zf_001", speed: 1.2, pitch_semitones: value.pitch,
        unsupported_policy: "pause", progressive: true, segment_ends: job.batch.segment_ends, wait_first: job.batch.first,
        inline_first: [Boolean(job.batch.first), value.part === 0].every(Boolean),
        cache_only: job.restore === true,
        context_before: job.batch.context_before,
        context_after: job.batch.context_after, request_id: job.nonce }) }, value, [15000, 22000][Number(Boolean(job.batch.first))]);
  }
  /** @typedef {Error & {status: number, code: string, retryAfter: number}} JobError */
  /** @param {SpeechOwner} value @param {SpeechJob} job */
  function recoverCacheMiss(value, job) {
    // History is metadata, not an audio cache promise. On a miss, synthesize
    // only the requested foreground sentence, after any remaining local clips.
    if (job.preloaded) { job.stale = true; advance(value); return; }
    start(value.snapshot, value.position, value.wantsPlay, true);
  }
  /** @param {SpeechJob} job @param {JobError} error */
  function retryBusyJob(job, error) {
    // A just-cancelled seek target or the two-job bound clears sooner than the
    // generic 5 s Retry-After. The first eight waits aren't synthesis failures.
    if ([error.status !== 429, !["client_busy", "cancel_pending"].includes(error.code)].some(Boolean)) return false;
    job.busy = (job.busy || 0) + 1;
    if (job.busy <= 8) {
      job.failures -= 1; job.retryAt = Date.now() + 400;
      return true;
    }
    return false;
  }
  /** @param {SpeechOwner} value @param {SpeechJob} job @param {JobError} error */
  function recordJobFailure(value, job, error) {
    const transient = [[404, 410, 429, 502, 503, 504].includes(error.status), error.name === "AbortError", error instanceof TypeError].some(Boolean);
    job.retryAt = Date.now() + 1000 * orValue(error.retryAfter, Math.min(20, 2 ** job.failures));
    job.message = error.message;
    if ([404, 410].includes(error.status)) {
      release(job.id); job.id = ""; job.nonce = nonce(); job.state = "new";
      if (job === value.jobs.get(value.batch.start)) { job.blocked = true; }
    }
    job.blocked = [job.blocked, !transient, job.failures >= 3].some(Boolean);
  }
  /** @param {SpeechOwner} value @param {SpeechJob} job @param {JobError} error */
  function onJobFailure(value, job, error) {
    if ([!live(value), job.cancelled].some(Boolean)) return;
    if ([Boolean(job.restore), error.status === 410].every(Boolean)) { recoverCacheMiss(value, job); return; }
    job.failures += 1;
    if (retryBusyJob(job, error)) { controls(); return; }
    recordJobFailure(value, job, error);
    if (job.batch.start === value.batch.start) {
      if (job.blocked) { value.blocked = true; pause(); }
      notice(error.message + [" · 稍后重试，进度保留", " · 点击继续重试"][Number(Boolean(job.blocked))]);
    }
    controls();
  }
  /** @param {SpeechOwner} value @param {SpeechJob} job */
  function canUpdate(value, job) {
    return [
      () => live(value),
      () => !job.cancelled,
      () => !job.pending,
      () => value.wantsPlay,
      () => job.state !== "ready",
      () => !job.blocked,
      () => !job.stale,
      () => !(Date.now() < job.retryAt),
      () => !checkSleep()
    ].every(check => check());
  }
  /** @param {SpeechOwner} value @param {SpeechJob} job */
  async function update(value, job) {
    if (!canUpdate(value, job)) return;
    job.pending = true;
    try {
      if (Date.now() > job.deadline) throw new Error("语音排队超时，点击继续重试");
      const data = await requestJob(value, job);
      if ([!live(value), job.cancelled, value.jobs.get(job.batch.start) !== job].some(Boolean)) { release(Reflect.get(Object(data), "id")); return; }
      accept(job, data, value); job.failures = 0; job.busy = 0; job.retryAt = Date.now() + /** @type {number} */ ([250, 120][Number(Boolean(job.parts.length))]);
      advance(value); // A long-polled part can start before the next pump tick.
    } catch (caught) {
      onJobFailure(value, job, /** @type {JobError} */ (caught));
    } finally { job.pending = false; }
  }
  /** @param {SpeechOwner} value @param {SpeechJob} job @param {SpeechPart} part @param {string} cached */
  function loadPart(value, job, part, cached) {
    job.used = true;
    value.current = { job, part }; value.position = job.batch.start + part.start;
    switching = true; cancelHandoff();
    const player = /** @type {HTMLAudioElement} */ (audio);
    player.src = cached || ORIGIN + part.audio_url; player.load(); applyRate();
    notice("朗读中"); mark(); controls();
  }
  /** @param {SpeechOwner} value @param {SpeechJob} job @param {number} offset */
  function nextBatch(value, job, offset) {
    return /** @type {SpeechBatch} */ (plan.batch(value.snapshot.text, offset, false, job.batch.first ? lastClip(job.batch) : 0));
  }
  /** @param {SpeechOwner} value @param {SpeechJob} job */
  function finishBatch(value, job) {
    // A paged source may still be loading the text after this batch.
    if (!loaded(value.snapshot, job.batch.end)) { grow(value.snapshot, job.batch.end, value); return; }
    value.position = job.batch.end;
    discard(value, job);
    if (value.position >= value.snapshot.text.length) {
      if (finishSentence) stop("本句已读完，睡眠定时结束");
      else { stop("已读完全文"); saved = null; controls(); }
      return;
    }
    value.batch = nextBatch(value, job, value.position);
    value.part = 0;
    if (!value.jobs.has(value.batch.start)) value.jobs.set(value.batch.start, newJob(value.batch));
    advance(value);
  }
  /** @param {SpeechOwner} value @param {SpeechJob} job */
  function advancePart(value, job) {
    const part = job.parts[value.part], cached = part ? clipUrl(clipKey(value, job, part)) : "";
    if (part) {
      if (!cached && job.stale) {
        // Resume synthesis at the first clip missing from both caches.
        start(value.snapshot, job.batch.start + part.start, true, true);
        return;
      }
      if (![() => !cached, () => Boolean(job.preloaded)].every(check => check())) {
        loadPart(value, job, part, cached);
        fillLookahead(value, job);
        return;
      }
    }
    const finished = [
      () => job.state === "ready",
      () => [Boolean(job.stale), !part].every(Boolean)
    ].some(check => check());
    if (finished) finishBatch(value, job);
  }
  /** @param {SpeechOwner} value @param {SpeechJob} job */
  function queueFollowingBatch(value, job) {
    // Queue only once the current batch is publishing. The single worker
    // finishes that batch first, and there are at most two subscriptions.
    const end = job.batch.end;
    const publishing = [
      () => job.state === "ready",
      () => [Boolean(job.parts.length), !job.preloaded, !job.stale].every(Boolean)
    ].some(check => check());
    if ([publishing, end < value.snapshot.text.length, loaded(value.snapshot, end), !value.jobs.has(end)].every(Boolean)) {
      Array.from(value.jobs.values()).filter(other => other !== job).forEach(other => discard(value, other));
      const batch = nextBatch(value, job, end);
      value.jobs.set(batch.start, newJob(batch));
    }
  }
  /** @param {SpeechOwner} value @param {SpeechJob} job */
  function fillLookahead(value, job) {
    // One following API batch and a few published MP3 parts only.
    if ([!finishSentence, Boolean(value.current), !loaded(value.snapshot, job.batch.end)].every(Boolean)) grow(value.snapshot, job.batch.end, value);
    if ([!finishSentence, Boolean(value.current)].every(Boolean)) queueFollowingBatch(value, job);
    if (value.current) prefetchAhead(value, job);
  }
  /** @param {SpeechOwner} value */
  function advance(value) {
    if ([() => !live(value), () => !value.wantsPlay, () => value.blocked, () => checkSleep()].some(check => check())) return;
    const job = value.jobs.get(value.batch.start);
    if (!job) return;
    if (job.blocked) { value.blocked = true; pause(); notice(orValue(job.message, "下一段暂未就绪，点击继续重试")); return; }
    if (value.current) fillLookahead(value, job);
    else advancePart(value, job);
  }
  /** @param {SpeechOwner} value */
  async function pump(value) {
    if ([() => !live(value), () => value.pumpEpoch === value.seekEpoch, () => checkSleep(), () => !value.wantsPlay].some(check => check())) return;
    const epoch = value.seekEpoch;
    clearTimeout(value.timer); value.pumpEpoch = epoch;
    try {
      // Only the current batch is awaited. A following batch is queued behind it
      // on the single worker, so its long-poll usually waits the full 8 s; when
      // a pump round awaited it, this batch's finished clips were seen up to 9 s
      // late (2026-10-20 cold CW:0: clips 4-7 arrived together, 2.2 s late).
      // update() skips a job whose request is still pending.
      const current = value.jobs.get(value.batch.start);
      pollFollowingJobs(value, current, epoch);
      if (current) await update(value, current);
      if (live(value) && epoch === value.seekEpoch) advance(value); // Never wait for speculative work.
    } finally { schedulePump(value, epoch); }
  }
  /** @param {SpeechOwner} value @param {SpeechJob | undefined} current @param {number} epoch */
  function pollFollowingJobs(value, current, epoch) {
    const jobs = Array.from(value.jobs.values()).filter(job => job !== current).filter(() => !finishSentence);
    for (const job of jobs) {
      update(value, job).then(() => { if ([live(value), epoch === value.seekEpoch].every(Boolean)) advance(value); }, () => {});
    }
  }
  /** @param {SpeechOwner} value @param {number} epoch */
  function schedulePump(value, epoch) {
    if (epoch !== value.seekEpoch) return;
    value.pumpEpoch = null;
    if ([live(value), value.wantsPlay].every(Boolean)) value.timer = setTimeout(() => pump(value), [250, 600][Number(Boolean(value.current))]);
  }
  /** @param {SpeechSnapshot} snapshot */
  function sessionHistory(snapshot) {
    if (owner) for (const job of owner.jobs.values()) remember(owner, job);
    const recent = owner || saved;
    const sameWindow = sameSource(recent?.snapshot, snapshot);
    const matches = [
      () => Boolean(sameWindow),
      () => /** @type {NonNullable<typeof recent>} */ (recent).pitch === Number(pitch.value)
    ].every(check => check());
    const history = matches ? /** @type {NonNullable<typeof recent>} */ (recent).history.slice() : [];
    return { history, sameWindow };
  }
  /** @param {SpeechSnapshot} snapshot @param {SpeechBatch} batch @param {number} offset @param {boolean} playing
   * @param {SpeechHistory[]} history @param {SpeechHistory | undefined} restored */
  function newSession(snapshot, batch, offset, playing, history, restored) {
    const hasRestored = Boolean(restored);
    /** @type {SpeechOwner} */
    const value = { snapshot, batch, position: choose(hasRestored, offset, batch.start), part: choose(hasRestored, plan.partIndex(batch, offset), 0),
      current: null, pitch: Number(pitch.value), wantsPlay: playing, history,
      jobs: new Map(), controllers: new Set(), cancelled: false, blocked: false, seekEpoch: 0, pumpEpoch: null };
    const job = newJob(batch); job.restore = !!restored;
    // Remembered source ranges let locally held clips play before the
    // cache_only confirmation returns; URLs are replaced once it arrives.
    if (restored?.parts?.length) { job.parts = restored.parts.slice(); job.preloaded = true; }
    value.jobs.set(batch.start, job);
    return { value, job };
  }
  /** @param {SpeechOwner} value @param {SpeechJob} job @param {ReturnType<typeof playbackSettings>} settings */
  function activateSession(value, job, { timer: mode, deadline }) {
    owner = value; saved = null;
    timer.value = mode; armSleep(deadline);
    if (!live(value)) return;
    const { title } = value.snapshot;
    /** @type {Element} */ ($("#speech-title")).textContent = orValue(title, "朗读");
    show(); notice(/** @type {string} */ (["已选择句子，点击继续播放", "正在准备首句…"][Number(Boolean(value.wantsPlay))])); controls();
    if ([() => "mediaSession" in navigator, () => "MediaMetadata" in globalThis].every(check => check())) navigator.mediaSession.metadata = new MediaMetadata({ title });
    if (job.preloaded) advance(value);
    pump(value); // First POST directly; no iframe, voices or health round-trips.
  }
  /** @param {SpeechSnapshot} snapshot @param {number} offset
   * @param {boolean} [playing] @param {boolean} [skipHistory] @param {boolean} [exact] @param {boolean} [announce] */
  function start(snapshot, offset, playing, skipHistory, exact, announce) {
    playing = playing !== false;
    skipHistory = !!skipHistory; exact = !!exact; announce = !!announce;
    if (checkSleep()) return;
    if (!loaded(snapshot, offset)) {
      const adapter = snapshot.adapter;
      void waitToStart(async () => {
        await adapter.ensure(offset + NEED);
        return Math.min(offset, snapshot.text.length);
      }, (found) => start(snapshot, found, playing, skipHistory, exact, announce), "正在载入正文…", () => orValue(adapter.progress?.(), ""));
      return;
    }
    startLoaded(snapshot, offset, playing, skipHistory, exact, announce);
  }
  /** @param {SpeechSnapshot} snapshot @param {number} offset @param {boolean} playing
   * @param {boolean} skipHistory @param {boolean} exact @param {boolean} announce */
  function startLoaded(snapshot, offset, playing, skipHistory, exact, announce) {
    cancelStart();
    if (!snapshot.text.trim()) { notice("这份文档没有可朗读的文字"); controls(); return; }
    const settings = playbackSettings();
    const { history, sameWindow } = sessionHistory(snapshot);
    const restored = choose(Boolean(skipHistory), undefined, history.find(batch => plan.partIndex(batch, offset) >= 0));
    const batch = restored || plan.batch(snapshot.text, offset, true, 0, exact);
    if (!batch) { notice("已到正文末尾"); controls(); return; }
    // Offsets are only meaningful inside the same adapter window.
    stop("正在准备首句…", false, sameWindow);
    if (announce) snapshot.adapter.onStart?.();
    createAudio();
    const { value, job } = newSession(snapshot, batch, offset, playing, history, restored);
    activateSession(value, job, settings);
  }
  /** @param {number | SpeechStartLocator} [offset] @param {boolean} [chosen] @param {boolean} [exact] @param {boolean} [sentenceStart] */
  function fromPreview(offset, chosen, exact, sentenceStart) {
    chosen = !!chosen; exact = !!exact; sentenceStart = !!sentenceStart;
    if (!preview) return;
    const activePreview = preview;
    // 听书 pressed on another article is that choice; other paths still ask.
    const currentOwner = /** @type {SpeechOwner} */ (owner);
    const cancel = [
      () => !chosen,
      () => !!currentOwner,
      () => currentOwner.snapshot.id !== activePreview.id,
      () => !confirm("切换到当前预览会停止原朗读，继续吗？")
    ].every(check => check());
    if (cancel) return;
    const id = activePreview.id, adapter = activePreview.adapter, locateTop = adapter.locateTop?.bind(adapter);
    /** @param {number} found */
    const ready = (found) => {
      // The locator may republish a rebased adapter for this same document.
      if ([() => preview?.id !== id, () => checkSleep()].some(check => check())) return;
      const snapshot = /** @type {NonNullable<typeof preview>} */ (preview).snapshot;
      const text = snapshot.text;
      const target = choose(sentenceStart, plan.sentence(text, found).start, plan.safe(text, found));
      const reuse = [
        () => Boolean(currentOwner),
        () => sameSource(currentOwner.snapshot, snapshot),
        () => seek(currentOwner, target, true)
      ].every(check => check());
      if (reuse) { /** @type {NonNullable<typeof preview>} */ (preview).adapter.onStart?.(); return; }
      start(snapshot, target, true, false, exact || sentenceStart, true);
    };
    locatePreviewOffset(adapter, locateTop, offset, ready);
  }
  /** @param {SpeechAdapter} adapter @param {SpeechStartLocator | undefined} locateTop
   * @param {number | SpeechStartLocator | undefined} offset @param {(offset: number) => void} ready */
  function locatePreviewOffset(adapter, locateTop, offset, ready) {
    const locator = choose(typeof offset === "function", offset, choose(offset === undefined, locateTop, undefined));
    if (locator) void waitToStart(/** @type {SpeechStartLocator} */ (locator), ready, "正在定位朗读位置…");
    else ready(/** @type {number} */ (choose(typeof offset === "number", offset, plan.safe(adapter.text, orValue(adapter.offsetAtTop?.(), 0)))));
  }
  /** @param {number | SpeechStartLocator} offset @param {SpeechReadOptions} [options] */
  function readFrom(offset, options) {
    const settings = options?.settings;
    if (settings) {
      speed.value = String(settings.rate); applyRate();
      timer.value = settings.timer;
      armSleep(settings.deadline); controls();
      if ([Boolean(settings.deadline), settings.deadline <= Date.now()].every(Boolean)) return;
    }
    const exact = !!options?.exact;
    fromPreview(offset, true, exact, !exact);
  }
  function resume() {
    if (checkSleep()) return;
    if (retryStart) { retryStart(); return; }
    if (!owner) { if (saved) start(saved.snapshot, saved.position); return; }
    if ([owner.blocked, owner.settingsChanged].some(Boolean)) { start(owner.snapshot, owner.position); return; }
    owner.wantsPlay = true; notice("正在继续…"); controls();
    if (owner.current) { playAudio(owner); armHandoff(owner); }
    advance(owner); pump(owner);
  }
  function startFromPanel() {
    // A host adapter resumes a stopped session only when it is the same
    // window; otherwise "听书" starts where the reader is looking now.
    const resumeSaved = [
      () => Boolean(saved),
      () => Boolean(preview),
      () => sameSource(/** @type {SpeechSaved} */ (saved).snapshot, /** @type {SpeechPreview} */ (preview).snapshot),
      () => !/** @type {SpeechPreview} */ (preview).adapter.locateTop
    ].every(check => check());
    if (resumeSaved) start(/** @type {SpeechSaved} */ (saved).snapshot, /** @type {SpeechSaved} */ (saved).position);
    else fromPreview();
  }
  /** @param {SpeechStartLocator | null} selection */
  function launch(selection) {
    if (selection) { readFrom(selection, { exact: true }); return; }
    if (!owner) { startFromPanel(); return; }
    const currentOwner = /** @type {SpeechOwner} */ (owner);
    if ([() => Boolean(preview), () => !sameSource(currentOwner.snapshot, /** @type {SpeechPreview} */ (preview).snapshot)].every(check => check())) {
      // 听书 on another article starts that article. It used to toggle the old
      // article's panel, so a press collapsed it and the next one showed it
      // again. The stopped article keeps its position for 继续.
      fromPreview(undefined, true);
    } else if (!panel.hidden) hide();
    else {
      show();
      const matching = [() => !currentOwner.wantsPlay, () => currentOwner.snapshot.id === preview?.id].every(check => check());
      if (matching) resume();
    }
  }
  /** @param {number} direction */
  function navigate(direction) {
    if (!owner) return;
    const currentOwner = /** @type {SpeechOwner} */ (owner);
    cancelStart();
    const sentence = plan.sentence(currentOwner.snapshot.text, currentOwner.position);
    const target = choose(direction > 0, sentence.end, plan.previousSentence(currentOwner.snapshot.text, currentOwner.position));
    const available = [() => target < currentOwner.snapshot.text.length, () => more(currentOwner.snapshot)].some(check => check());
    if (available && !seek(currentOwner, target, currentOwner.wantsPlay)) start(currentOwner.snapshot, target, currentOwner.wantsPlay);
  }
  /** @param {SpeechOwner} value @param {SpeechOwner['current']} current
   * @param {SpeechJob} job @param {number} index @param {boolean} playing */
  function seekPlayer(value, current, job, index, playing) {
    const player = /** @type {HTMLAudioElement} */ (audio);
    const target = /** @type {NonNullable<SpeechOwner['current']>} */ (current);
    const reusable = [
      () => current?.job === job,
      () => target.part.index === index,
      () => player.readyState >= 1,
      () => !player.error
    ].every(check => check());
    if (reusable) {
      player.currentTime = 0;
      if (playing) { playAudio(value); armHandoff(value); } else player.pause();
    } else {
      value.current = null; switching = true; clearPlayer(player);
      advance(value);
    }
  }
  /** @param {SpeechOwner} value @param {number} offset @param {boolean} playing */
  function seek(value, offset, playing) {
    if ([() => !live(value), () => value.settingsChanged, () => value.pitch !== Number(pitch.value)].some(check => check())) return false;
    const job = Array.from(value.jobs.values())
      .filter(item => !item.cancelled).filter(item => !item.blocked)
      .find(item => plan.partIndex(item.batch, offset) >= 0);
    if (!job) return false;
    const index = plan.partIndex(job.batch, offset), current = value.current;
    cancelStart(); playAttempt++; cancelHandoff();
    value.seekEpoch += 1; clearTimeout(value.timer); clearPreload();
    value.position = offset; value.batch = job.batch; value.part = index; value.wantsPlay = playing;
    value.blocked = false;
    // Do not let synthesis of a now irrelevant batch hold up the target job.
    discardUnready(value, playing);
    seekPlayer(value, current, job, index, playing);
    show(); mark(); controls();
    const messages = ["已选择句子，点击继续播放", "已选择句子，点击继续播放", "正在准备所选句…", "朗读中"];
    notice(/** @type {string} */ (messages[Number(Boolean(playing)) * 2 + Number(Boolean(value.current))]));
    pump(value);
    return true;
  }
  /** @param {SpeechPreviewInput} value */
  function previewLoaded(value) {
    clearMark();
    const {id, title, adapter, host, tools} = value;
    // Playback retains the adapter snapshot, not the preview controls.
    const snapshot = { id, title, adapter, get text() { return adapter.text; } };
    preview = { snapshot, id, adapter, host: host ?? null };
    if (tools && !tools.querySelector("[data-speech-toggle]")) {
      const button = document.createElement("button"); button.type = "button"; button.className = orValue(value.buttonClass, "icon-btn-sm preview-speech-btn");
      button.dataset.speechToggle = ""; button.setAttribute("aria-label", "朗读与设置"); button.setAttribute("aria-controls", "speech-panel");
      button.innerHTML = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>';
      tools.prepend(button);
    }
    arrangeToggle();
    if (!panel.hidden) show();
    mark(); controls();
    // Establish the TLS connection while reading the preview, not with an
    // expensive fixed-query/model warmup or speculative synthesis.
    if (!$("link[data-speech-connect]")) {
      const link = document.createElement("link"); link.rel = "preconnect"; link.href = ORIGIN; link.crossOrigin = "anonymous";
      link.dataset.speechConnect = ""; document.head.append(link);
    }
  }
  function previewClosed() { cancelStart(); clearMark(); preview = null; if (panel.parentElement !== document.body) document.body.append(panel); controls(); }
  function arrangeToggle() {
    const button = $("[data-speech-toggle]"), tools = button?.parentElement;
    if (!tools) return;
    if (document.body.classList.contains("mobile")) tools.append(button);
    else tools.prepend(button);
  }
  new MutationObserver(arrangeToggle).observe(document.body, { attributes: true, attributeFilter: ["class"] });
  // A tap can collapse a native selection before its click is dispatched.
  // Keyboard activation (detail === 0) instead reads the current DOM selection.
  /** @type {{button: Element, locate: SpeechStartLocator} | null} */
  let pressedSelection = null;
  document.addEventListener("pointerdown", event => {
    const target = /** @type {Element | null} */ (event.target);
    const button = target ? target.closest("[data-speech-toggle], #speech-visible") : null;
    const locate = button && preview?.adapter?.selectionStart?.();
    pressedSelection = [Boolean(button), Boolean(locate)].every(Boolean)
      ? {button: /** @type {Element} */ (button), locate: /** @type {SpeechStartLocator} */ (locate)} : null;
  }, { capture: true, passive: true });
  document.addEventListener("pointercancel", () => { pressedSelection = null; }, { capture: true });
  /** @param {MouseEvent} event @param {Element} button */
  function consumeSelection(event, button) {
    const locate = pressedSelection?.button === button && event.detail ? pressedSelection.locate : preview?.adapter?.selectionStart?.();
    pressedSelection = null;
    return locate ?? null;
  }
  document.addEventListener("click", event => {
    const target = /** @type {Element | null} */ (event.target);
    const button = target ? target.closest("[data-speech-toggle]") : null;
    if (button) launch(consumeSelection(event, button));
  });
  play.addEventListener("click", () => {
    const pausing = [Boolean(pendingStart), Boolean(owner?.wantsPlay)].some(Boolean);
    if (pausing) pause(); else resume();
  });
  previous.addEventListener("click", () => navigate(-1));
  next.addEventListener("click", () => navigate(1));
  visible.addEventListener("click", event => {
    const selection = consumeSelection(event, visible);
    if (selection) readFrom(selection, { exact: true }); else fromPreview();
  });
  locate.addEventListener("click", toggleLocate);
  collapse.addEventListener("click", hide);
  stopButton.addEventListener("click", () => { stop(); clearMark(); hide(); });
  pitch.addEventListener("input", controls);
  pitch.addEventListener("change", () => {
    if (!owner) return;
    if (owner.wantsPlay) start(owner.snapshot, owner.position);
    else { owner.settingsChanged = true; notice("音高已调整，点击继续后从当前句重新生成"); }
  });
  speed.addEventListener("input", () => {
    applyRate(); controls();
    const value = /** @type {SpeechOwner} */ (owner);
    const arm = [() => Boolean(value?.current), () => value.wantsPlay, () => !retiring].every(check => check());
    if (arm) armHandoff(value);
  });
  timer.addEventListener("change", () => armSleep());
  panel.addEventListener("keydown", event => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); hide(); } });
  window.addEventListener("pagehide", () => stop("已停止", true));
  document.addEventListener("visibilitychange", checkSleep);
  window.addEventListener("online", () => { if (owner?.wantsPlay) pump(owner); });
  if ("mediaSession" in navigator) {
    for (const [action, handler] of Object.entries({ play: resume, pause, stop: () => stop(), previoustrack: () => navigate(-1), nexttrack: () => navigate(1) })) {
      try { navigator.mediaSession.setActionHandler(/** @type {MediaSessionAction} */ (action), handler); } catch (_) { /* Optional. */ }
    }
  }
  function sessionLocation() {
    const value = owner || saved;
    const found = [owner && owner.snapshot.adapter, saved && saved.snapshot.adapter].find(Boolean);
    const adapter = choose(Boolean(found), found, null);
    return { adapter, position: choose(Boolean(value), value && value.position, null) };
  }
  function state() {
    return { active: [Boolean(owner), Boolean(retryStart)].some(Boolean), pending: pendingStart, playing: Boolean(owner?.wantsPlay),
      ...sessionLocation(), interrupted: [!owner, Boolean(saved?.interrupted)].every(Boolean),
      settings: choose([Boolean(owner), Boolean(pendingStart)].some(Boolean), playbackSettings(), saved?.settings) };
  }
  controls();
  // readFrom: a host adapter's double-click/selection starts at a source offset.
  return { previewLoaded, previewClosed, readFrom, pause,
    // Host hooks: show the playing sentence (no "回到原位置" toggle) and report
    // scrolling the player cannot observe itself (e.g. inside an iframe).
    reveal: () => { returnView = null; return locateSource().then(updateLocate); },
    viewChanged, state,
    stop: () => { stop("已停止", true); clearMark(); hide(); } };
  }
})();
