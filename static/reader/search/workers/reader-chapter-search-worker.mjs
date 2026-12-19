const PACKED_LIMIT = 64 * 1024 * 1024;
const TEXT_LIMIT = 256 * 1024 * 1024;
import {countMatches, resultPage, aborted, PAGE_SIZE} from "../reader-chapter-search-core.mjs";
import {isSearchIndexProxyURL} from "../reader-chapter-search-proxy-url.mjs";
import {validateIndex} from "../reader-chapter-search-index.mjs";

/** @param {AbortSignal} signal */
function assertSignalActive(signal) {
  if (signal.aborted) throw aborted();
}

/** @param {ReadableStream<Uint8Array<ArrayBuffer>> | null} stream @param {number} limit @param {AbortSignal} signal */
async function readBounded(stream, limit, signal) {
  if (!stream) throw new Error("全文搜索索引无效");
  const reader = stream.getReader(), chunks = [];
  let size = 0;
  const cancel = () => reader.cancel().catch(() => {});
  signal.addEventListener("abort", cancel, { once: true });
  try {
    while (true) {
      assertSignalActive(signal);
      const { value, done } = await reader.read();
      assertSignalActive(signal);
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new Error("全文搜索数据超过大小限制");
      chunks.push(value);
    }
    const result = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.length; }
    return result;
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}


/** @typedef {import('../reader-chapter-search-index.mjs').ExpectedChapter} ExpectedChapter */
/** @typedef {{url: string, bytes: number, sha256: string, text_profile?: string | undefined}} IndexReference */
/** @typedef {{index: IndexReference, chapters: ExpectedChapter[]}} Configuration */
/** @typedef {Awaited<ReturnType<typeof countMatches>> & {query: string, id: number}} SearchSession */
/** @typedef {{type: 'init', configuration: Configuration} | {type: 'cancel'} |
 * {type: 'search', id: number, query: unknown} | {type: 'page', id: number, session: number, offset: number}} ChapterMessage */
/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) { return value !== null && typeof value === 'object'; }
/** @param {unknown} value @param {Record<string, (field: unknown) => boolean>} checks */
function matchesRecord(value, checks) {
  if (!isRecord(value)) return false;
  return Object.entries(checks).every(([key, check]) => check(value[key]));
}
/** @type {Record<string, (value: unknown) => boolean>} */
const CHAPTER_SHAPE = {
  index: value => typeof value === 'number',
  path: value => typeof value === 'string'
};
/** @type {Record<string, (value: unknown) => boolean>} */
const INDEX_SHAPE = {
  url: value => typeof value === 'string',
  bytes: value => typeof value === 'number',
  sha256: value => typeof value === 'string',
  text_profile: value => value === undefined || typeof value === 'string'
};
/** @type {Record<string, (value: unknown) => boolean>} */
const CONFIGURATION_SHAPE = {
  index: value => matchesRecord(value, INDEX_SHAPE),
  chapters: value => Array.isArray(value) && value.every(chapter => matchesRecord(chapter, CHAPTER_SHAPE))
};
/** @param {unknown} value @returns {value is Configuration} */
function isConfiguration(value) {
  return matchesRecord(value, CONFIGURATION_SHAPE);
}
/**
 * @typedef {{postMessage(message: unknown): void}} WorkerScope
 * @typedef {{
 *   valid: (value: Record<string, unknown>) => boolean,
 *   handle: (value: Record<string, unknown>, scope: WorkerScope) => unknown
 * }} MessageType
 */
/** @param {unknown} data @param {WorkerScope} scope */
function dispatchMessage(data, scope) {
  if (!isRecord(data)) return;
  const entry = MESSAGE_TYPES.get(/** @type {string} */ (data.type));
  if (entry && entry.valid(data)) return entry.handle(data, scope);
  if (data.type === 'init') configuration = undefined;
  if (typeof data.id === 'number') scope.postMessage({id:data.id,error:'全文搜索索引无效'});
  return undefined;
}
/** @type {Configuration | undefined} */
let configuration;
/** @type {Promise<import('../reader-chapter-search-core.mjs').SearchChapter[]> | undefined} */
let indexPromise;
/** @type {import('../reader-chapter-search-core.mjs').SearchChapter[] | undefined} */
let chapters;
/** @type {SearchSession | null} */
let session = null;
/** @type {AbortController | null} */
let loadController = null;
let active = 0;
/** @param {IndexReference} index @param {URL} url */
function validateIndexReference(index,url) {
  const valid = [
    isSearchIndexProxyURL(url, "https://voiceofml-search.hf.space"),
    Number.isSafeInteger(index.bytes),
    index.bytes > 0,
    index.bytes <= PACKED_LIMIT,
    /^[0-9a-f]{64}$/.test(index.sha256)
  ].every(Boolean);
  if (!valid) throw new Error("全文搜索索引无效");
}
/** @param {AbortController} controller @returns {Promise<import('../reader-chapter-search-core.mjs').SearchChapter[]>} */
async function fetchIndex(controller) {
  if (!configuration) throw new Error("全文搜索索引无效");
  const { index, chapters: expected } = configuration;
  const url = new URL(index.url, self.location.origin);
  validateIndexReference(index,url);
  const response = await fetch(url, { signal: controller.signal, credentials: "omit" });
  if (!response.ok) throw new Error(`全文搜索加载失败（HTTP ${response.status}），请重试`);
  const bytes = await readBounded(response.body, PACKED_LIMIT, controller.signal);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const sha = [...digest].map(value => value.toString(16).padStart(2, "0")).join("");
  if (![bytes.length === index.bytes, sha === index.sha256].every(Boolean)) throw new Error("全文搜索索引校验失败，请重试");
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  const text = await readBounded(stream, TEXT_LIMIT, controller.signal);
  /** @type {unknown} */
  const raw = JSON.parse(new TextDecoder().decode(text));
  const loaded = validateIndex(raw, expected, index.text_profile);
  if (controller.signal.aborted) throw aborted();
  chapters = loaded;
  return loaded;
}
async function loadIndex() {
  if (chapters) return chapters;
  if (indexPromise) return indexPromise;
  const controller = new AbortController();
  loadController = controller;
  const timer = setTimeout(() => controller.abort(), 60000);
  indexPromise = fetchIndex(controller).finally(() => {
    clearTimeout(timer);
    indexPromise = undefined;
    if (loadController === controller) loadController = null;
  });
  return indexPromise;
}
/** @param {string} query @param {number} id @param {() => boolean} current @param {{postMessage(message: unknown): void}} scope */
async function beginSearch(query,id,current,scope) {
  session = null;
  query = String(query || "").trim().replace(/\s+/gu, " ");
  if (![query.length > 0, query.length <= 2048].every(Boolean)) throw new Error("请输入 1–2048 个字符");
  if (loadController?.signal.aborted) await indexPromise?.catch(() => {});
  const book=await loadIndex();
  if (!current()) return;
  const counts=await countMatches(book,query,current,async partial=>{
    if (current()) scope.postMessage({id,progress:true,total:partial.total,scanned:partial.scanned,
      chapters:book.length,offset:0,pageSize:PAGE_SIZE,results:partial.firstPage.slice()});
  });
  session={...counts,query,id};
}
/** @param {number} requested @param {number} expected */
function pageOffset(requested,expected) {
  if (!session || expected !== session.id) throw aborted();
  return Math.max(0,Math.min(Math.floor(requested/PAGE_SIZE)*PAGE_SIZE,
    Math.max(0,Math.ceil(session.total/PAGE_SIZE)-1)*PAGE_SIZE));
}

/** @param {unknown} error */
function requestError(error) {
  const detail=error instanceof Error ? error : new Error(String(error));
  return detail.name === "AbortError" ? "全文搜索已取消或加载超时，请重试" : detail.message;
}
/** @param {Extract<ChapterMessage,{type:'search'|'page'}>} data @param {{postMessage(message: unknown): void}} scope */
async function handleRequest(data,scope) {
  const token=++active,current=()=>token===active;
  try {
    let offset=0;
    if (data.type === "search") {
      await beginSearch(String(data.query || ""),data.id,current,scope);
      if (!current()) return;
    } else offset=pageOffset(data.offset,data.session);
    const activeSession = session, activeChapters = chapters;
    if ([!activeSession, !activeChapters].some(Boolean)) throw aborted();
    const loadedSession = /** @type {SearchSession} */ (activeSession);
    const loadedChapters = /** @type {import('../reader-chapter-search-core.mjs').SearchChapter[]} */ (activeChapters);
    const result=offset ? await resultPage(loadedChapters,loadedSession.query,loadedSession.counts,offset,current,loadedSession.checkpoints) : loadedSession.firstPage.slice();
    if (current()) scope.postMessage({id:data.id,session:loadedSession.id,total:loadedSession.total,
      offset,pageSize:PAGE_SIZE,results:result});
  } catch (error) {
    if (current()) scope.postMessage({id:data.id,error:requestError(error)});
  }
}
/** @type {ReadonlyArray<[string, MessageType]>} */
const MESSAGE_ENTRIES = [
  ["init", { valid: value => isConfiguration(value.configuration),
    handle: value => { configuration = /** @type {Configuration} */ (value.configuration); } }],
  ["cancel", { valid: () => true, handle: () => { active++; session = null; loadController?.abort(); } }],
  ["search", { valid: value => typeof value.id === 'number',
    handle: (value, scope) => handleRequest(/** @type {Extract<ChapterMessage,{type:'search'|'page'}>} */ (value), scope) }],
  ["page", { valid: value => [typeof value.id === 'number', typeof value.session === 'number', typeof value.offset === 'number'].every(Boolean),
    handle: (value, scope) => handleRequest(/** @type {Extract<ChapterMessage,{type:'search'|'page'}>} */ (value), scope) }]
];
const MESSAGE_TYPES = new Map(MESSAGE_ENTRIES);
if (typeof self !== "undefined" && typeof self.postMessage === "function") {
  const scope = self;
  scope.onmessage = event => {
    /** @type {unknown} */
    const data=event.data;
    return dispatchMessage(data, scope);
  };
}
