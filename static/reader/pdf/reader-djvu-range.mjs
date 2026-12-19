// Bounded, identity-pinned byte ranges for a single immutable DjVu source.
// Only the initial probe may report that Range or strong identity is unsupported.
// Bad/mismatched responses never become image data.
/** @param {number} windowBytes @param {number} maxCacheBytes @param {number} maxDocumentBytes */
function invalidSizeLimits(windowBytes, maxCacheBytes, maxDocumentBytes) {
  return [!Number.isSafeInteger(windowBytes), windowBytes < 65536, windowBytes > 2 * 1024 * 1024,
    !Number.isSafeInteger(maxCacheBytes), maxCacheBytes < windowBytes, windowBytes % 65536 !== 0,
    !Number.isSafeInteger(maxDocumentBytes), maxDocumentBytes < 16].some(Boolean);
}

/** @param {string | undefined} url @param {AbortSignal | undefined} signal
 * @param {number} windowBytes @param {number} maxCacheBytes @param {number} maxDocumentBytes
 * @param {number} timeoutMs @param {number} retries */
function checkConfig(url, signal, windowBytes, maxCacheBytes, maxDocumentBytes, timeoutMs, retries) {
  if ([typeof url !== 'string', !signal, invalidSizeLimits(windowBytes, maxCacheBytes, maxDocumentBytes),
      !Number.isSafeInteger(timeoutMs), timeoutMs < 1,
      !Number.isSafeInteger(retries), retries < 0, retries > 3].some(Boolean)) throw new Error('DJVU_RANGE_CONFIG_INVALID');
}

const invalid = () => Object.assign(new Error('DJVU_RANGE_INVALID'), {code:'DJVU_RANGE_INVALID'});
const unsupported = () => Object.assign(new Error('DJVU_RANGE_UNSUPPORTED'), {code:'DJVU_RANGE_UNSUPPORTED'});

/** @param {Response | undefined} response */
function discardBody(response) {
  // Cancellation may reject (e.g. a locked body), or never settle. Neither
  // outcome should delay the transport verdict or start reading the body.
  void response?.body?.cancel().catch(() => {});
}

/** @param {Response} response @param {boolean} first */
function checkStatus(response, first) {
  if ([!!first, response.status === 200].every(Boolean)) {
    discardBody(response);
    throw unsupported();
  }
  if (!response.ok) throw Object.assign(new Error(`DJVU_RANGE_HTTP_${response.status}`), {
    status:response.status, retryable:[408,429,500,502,503,504].includes(response.status)
  });
  if ([!first, response.status === 200].every(Boolean)) throw new Error('DJVU_SOURCE_CHANGED');
}

/** @param {Response} response @param {number} start @param {number} end @param {number} maxDocumentBytes */
function responseBounds(response, start, end, maxDocumentBytes) {
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(String(response.headers.get('Content-Range')));
  if ([response.status !== 206, !match].some(Boolean)) throw invalid();
  const contentRange = /** @type {RegExpExecArray} */ (match);
  const begin = Number(contentRange[1]), last = Number(contentRange[2]), size = Number(contentRange[3]);
  if ([![begin,last,size].every(Number.isSafeInteger), size < 16, size > maxDocumentBytes,
      begin !== start, last !== Math.min(end,size-1), last < begin].some(Boolean)) throw invalid();
  return {length:last-begin+1, size};
}

/** @param {Response} response @param {boolean} first */
function responseIdentity(response, first) {
  const identity = response.headers.get('ETag') || '', encoding = response.headers.get('Content-Encoding');
  if ([!!encoding, encoding !== 'identity'].every(Boolean)) throw invalid();
  if (!/^"[^"\r\n]{1,250}"$/.test(identity)) {
    if ([!!first, [!identity, /^W\/"[^"\r\n]{1,250}"$/.test(identity)].some(Boolean)].every(Boolean)) throw unsupported();
    throw invalid();
  }
  return identity;
}

/** @typedef {{retryable?: boolean, name?: string, code?: string, status?: number, message?: string} | null | undefined} TransportError */
/** @param {TransportError} detail @param {AbortSignal} signal */
function canRetry(detail, signal) {
  const timedOut = [!!signal.aborted, signal.reason?.name === 'TimeoutError'].every(Boolean);
  return [!!detail?.retryable, detail?.name === 'TypeError', timedOut].some(Boolean);
}

/** @param {unknown} error @param {AbortSignal} signal @param {number} attempt @param {number} retries */
function retryOrThrow(error, signal, attempt, retries) {
  const detail = /** @type {TransportError} */ (error);
  const retryable = canRetry(detail, signal);
  if ([attempt < retries, !!retryable].every(Boolean)) return;
  // Carry the transport verdict outside the decoder, without making
  // malformed ranges or identity changes eligible for reopening UI.
  if ([!!retryable, detail?.name === 'TimeoutError', detail?.code === 'READER_BODY_INTERRUPTED'].some(Boolean)) {
    const detailMessage = detail?.message;
    const message = ['DJVU_RANGE_TRANSIENT', detailMessage][Number(!!detailMessage)];
    throw Object.assign(new Error(message, {cause:error}), {
      code:'DJVU_RANGE_TRANSIENT', status:detail?.status
    });
  }
  throw error;
}

const DJVU_RANGE_DEFAULTS = {
  windowBytes: 1024 * 1024, maxCacheBytes: 4 * 1024 * 1024,
  maxDocumentBytes: 512 * 1024 * 1024, timeoutMs: 60000, retries: 2
};

/** @param {Response} response @param {number} limit */
function defaultDjvuReadBytes(response, limit) {
  return VoiceOfMLReaderSecurity.readBytes(response, limit);
}

/** @param {{url?: string, signal?: AbortSignal, fetchResponse?: typeof fetch,
 * readBytes?: (response: Response, limit: number) => Promise<Uint8Array>, windowBytes?: number,
 * maxCacheBytes?: number, maxDocumentBytes?: number, timeoutMs?: number, retries?: number}} options */
export async function openDjvuRange({url, signal, ...values} = {}) {
  const settings = {...DJVU_RANGE_DEFAULTS};
  const overrides = /** @type {Partial<Record<keyof typeof DJVU_RANGE_DEFAULTS, number | undefined>>} */ (values);
  for (const key of /** @type {(keyof typeof DJVU_RANGE_DEFAULTS)[]} */ (Object.keys(settings))) {
    const value = overrides[key];
    if (value !== undefined) settings[key] = value;
  }
  const {windowBytes, maxCacheBytes, maxDocumentBytes, timeoutMs, retries} = settings;
  const fetchResponse = /** @type {typeof fetch} */ ([fetch, values.fetchResponse][Number(values.fetchResponse !== undefined)]);
  const readBytes = /** @type {(response: Response, limit: number) => Promise<Uint8Array>} */ (
    [defaultDjvuReadBytes, values.readBytes][Number(values.readBytes !== undefined)]);
  checkConfig(url, signal, windowBytes, maxCacheBytes, maxDocumentBytes, timeoutMs, retries);
  const abortSignal = /** @type {AbortSignal} */ (signal), address = /** @type {string} */ (url);
  const owner = new AbortController(), cache = new Map(), active = new Map();
  let total = 0, etag = '', retained = 0, closed = false, transferred = 0, requests = 0;
  /** @type {unknown} */
  let failure = null;
  const cancelled = () => abortSignal.reason || new DOMException('DjVu range cancelled', 'AbortError');
  const stop = () => { owner.abort(cancelled()); cache.clear(); retained = 0; closed = true; };
  abortSignal.addEventListener('abort', stop, {once:true});
  if (abortSignal.aborted) stop();
  function check() {
    if ([abortSignal.aborted, closed].some(Boolean)) {
      const fallback = [new DOMException('DjVu range closed','AbortError'), cancelled()][Number(abortSignal.aborted)];
      throw [fallback, failure][Number(!!failure)];
    }
  }
  /** @param {unknown} error */
  function fail(error) {
    if (!failure) failure = error;
    owner.abort(failure); cache.clear(); retained = 0; closed = true;
    abortSignal.removeEventListener('abort', stop);
    return failure;
  }
  /** @param {Response} response @param {number} start @param {number} end @param {boolean} first */
  function checkResponse(response, start, end, first) {
    checkStatus(response, first);
    const {length, size} = responseBounds(response, start, end, maxDocumentBytes);
    const identity = responseIdentity(response, first);
    if ([!first, [size !== total, identity !== etag].some(Boolean)].every(Boolean)) throw new Error('DJVU_SOURCE_CHANGED');
    const declared = response.headers.get('Content-Length');
    if ([declared !== null, [!String(declared).match(/^\d+$/), Number(declared) !== length].some(Boolean)].every(Boolean)) throw invalid();
    return {length, size, identity};
  }
  /** @param {number} start @param {number} end @param {boolean} [first] */
  async function request(start, end, first) {
    check();
    for (let attempt = 0; ; attempt++) {
      const controller = new AbortController(), abort = () => controller.abort(owner.signal.reason);
      let timer = 0, response;
      owner.signal.addEventListener('abort', abort, {once:true});
      if (owner.signal.aborted) abort();
      try {
        timer = setTimeout(() => controller.abort(new DOMException('DjVu range timed out','TimeoutError')), timeoutMs);
        requests++;
        response = await fetchResponse(address, {headers:{Range:`bytes=${start}-${end}`, ...[{}, {'If-Range':etag}][Number(!first)]}, signal:controller.signal, cache:'no-store'});
        const {length, size, identity} = checkResponse(response, start, end, !!first);
        const bytes = await readBytes(response,length);
        if (!(bytes instanceof Uint8Array) || bytes.byteLength !== length) throw invalid();
        check();transferred += bytes.byteLength;
        return {bytes,total:size,etag:identity};
      } catch (error) {
        discardBody(response);
        if ([abortSignal.aborted, closed].some(Boolean)) throw [cancelled(), failure][Number(!!failure)];
        retryOrThrow(error, controller.signal, attempt, retries);
      } finally {
        clearTimeout(timer);owner.signal.removeEventListener('abort',abort);
      }
    }
  }
  /** @param {number} start @param {Uint8Array} bytes */
  function keep(start, bytes) {
    const previous=cache.get(start);if(previous)retained-=previous.byteLength;
    cache.delete(start);cache.set(start,bytes);retained+=bytes.byteLength;
    while(retained>maxCacheBytes){const key=cache.keys().next().value;retained-=cache.get(key).byteLength;cache.delete(key);}
  }
  try {
    const first=await request(0,windowBytes-1,true);
    total=first.total;etag=first.etag;keep(0,first.bytes);
  } catch (error) { fail(error);throw error; }
  /** @param {number} offset @param {number} length */
  async function read(offset,length) {
    check();
    if ([!Number.isSafeInteger(offset), !Number.isSafeInteger(length), offset < 0, length < 1,
        offset+length > total, length > windowBytes].some(Boolean)) throw invalid();
    const start=Math.floor(offset/windowBytes)*windowBytes,end=Math.min(total,start+windowBytes);
    if (offset+length > end) throw invalid();
    let bytes=cache.get(start);
    if (!bytes) {
      if (!active.has(start)) active.set(start,request(start,end-1,false).then(result=>{
        check();keep(start,result.bytes);return result.bytes;
      }).catch(error=>{throw fail(error)}).finally(()=>active.delete(start)));
      bytes=await active.get(start);
    } else { cache.delete(start);cache.set(start,bytes); }
    check();return bytes.slice(offset-start,offset-start+length);
  }
  return Object.freeze({read,ownedReads:true,total,etag,close(){if(!closed)stop();abortSignal.removeEventListener('abort',stop);},
    get failure(){return failure;},stats:()=>({requests,transferred,retained,windows:cache.size})});
}
