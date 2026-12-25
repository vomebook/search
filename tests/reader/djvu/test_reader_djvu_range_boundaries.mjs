import assert from 'node:assert/strict';
import test from 'node:test';
import {openDjvuRange} from '../../../static/reader/pdf/reader-djvu-range.mjs';
import '../../../static/reader/core/reader-security.js';

const windowBytes = 65536;
const etag = '"contract-v1"';
const url = 'https://test/source';
const data = Uint8Array.from({length:3 * windowBytes + 11}, (_, i) => (i ^ (i >>> 8) ^ (i >>> 16)) & 255);
const open = (fetchResponse, options = {}) => openDjvuRange({
  url, signal:new AbortController().signal, windowBytes, maxCacheBytes:2 * windowBytes, fetchResponse, ...options
});
const rangeError = code => ({code, message:code});

function responseFor(options, {headers, body} = {}) {
  const [, begin, last] = /^bytes=(\d+)-(\d+)$/.exec(options.headers.Range);
  const end = Math.min(Number(last), data.length - 1);
  const bytes = data.slice(Number(begin), end + 1);
  return new Response(body ?? bytes, {status:206, headers:{ETag:etag,
    'Content-Range':`bytes ${begin}-${end}/${data.length}`, 'Content-Length':String(bytes.length), ...headers}});
}

function abortable(signal) {
  return new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), {once:true});
  });
}

function readTracked(call, read, order) {
  return read.then(bytes => { order.push(call); return bytes; });
}

test('reads reject invalid lengths and offsets without dispatching new windows', async () => {
  const bytes = Uint8Array.from({length: 70000}, (_, index) => index % 251);
  const requests = [];
  const range = await openDjvuRange({url:'https://test/source', signal:new AbortController().signal,
    windowBytes:65536, maxCacheBytes:131072, readBytes:async response=>new Uint8Array(await response.arrayBuffer()),
    fetchResponse:async (_url, options) => {
      requests.push(options.headers.Range);
      const [, first, last] = /^bytes=(\d+)-(\d+)$/.exec(options.headers.Range);
      const start = Number(first), end = Math.min(Number(last), bytes.length - 1);
      const body = bytes.slice(start, end + 1);
      return new Response(body, {status:206, headers:{ETag:'"stable"',
        'Content-Range':`bytes ${start}-${end}/${bytes.length}`, 'Content-Length':String(body.length)}});
    }});
  try {
    assert.equal(requests.length, 1);
    for (const [offset, length] of [[-1, 1], [0, 0], [0.5, 1], [0, 1.5], [0, 65537],
      [65535, 2], [bytes.length, 1], [bytes.length - 1, 2]]) {
      await assert.rejects(range.read(offset, length), /DJVU_RANGE_INVALID/, `${offset}:${length}`);
    }
    assert.equal(requests.length, 1, 'invalid reads must not dispatch');
    assert.deepEqual(await range.read(bytes.length - 1, 1), bytes.slice(-1));
    assert.equal(requests.length, 2);
  } finally { range.close(); }
});


test('default document bound admits one GiB totals and rejects larger totals', async () => {
  const oneGiB = 1024 * 1024 * 1024;
  for (const [total, accepted] of [[oneGiB, true], [oneGiB + 1, false]]) {
    let reads = 0;
    const opening = openDjvuRange({url, signal:new AbortController().signal, windowBytes, maxCacheBytes:windowBytes,
      readBytes:async response => { reads++; return new Uint8Array(await response.arrayBuffer()); },
      fetchResponse:async() => new Response(new Uint8Array(windowBytes), {status:206, headers:{ETag:etag,
        'Content-Range':`bytes 0-${windowBytes - 1}/${total}`, 'Content-Length':String(windowBytes)}})});
    if (accepted) {
      const range = await opening;
      try { assert.equal(range.total, total); assert.equal(reads, 1); }
      finally { range.close(); }
    } else {
      await assert.rejects(opening, rangeError('DJVU_RANGE_INVALID'));
      assert.equal(reads, 0);
    }
  }
});

test('Content-Range decimal coordinates are bounded and identity-pinned', async () => {
  const values = [
    ['bytes 0-15/16', true], ['bytes 00-00015/00016', true],
    ['bytes 0-15/15', false], ['bytes 1-15/16', false],
    ['bytes 0-16/16', false], ['bytes 0-15/17', false],
    ['bytes 0-15/9007199254740992', false], ['bytes 0-15/99999999999999999999999999', false],
    ['bytes -1-15/16', false], ['bytes 0-15/*', false], ['bytes 0-15/', false],
    ['bytes 0.0-15/16', false], ['bytes 0-15/16x', false], ['bytes 0-15/ 16', false]
  ];
  for (const [header, valid] of values) {
    let readCount = 0;
    const opening = openDjvuRange({url:'https://test/source',signal:new AbortController().signal,
      windowBytes:65536,maxCacheBytes:65536,
      readBytes:async response=>{readCount++;return new Uint8Array(await response.arrayBuffer());},
      fetchResponse:async()=>new Response(new Uint8Array(16), {status:206,headers:{
        ETag:'"stable"','Content-Range':header,'Content-Length':'16'}})});
    if (valid) {
      const range=await opening;
      try { assert.equal(range.total,16,header);assert.deepEqual(await range.read(0,1),new Uint8Array(1),header); }
      finally { range.close(); }
      assert.equal(readCount,1,header);
    } else {
      await assert.rejects(opening,/DJVU_RANGE_INVALID/,header);
      assert.equal(readCount,0,header);
    }
  }
});

test('invalid range configuration rejects before fetching', async () => {
  await assert.rejects(openDjvuRange(), {message:'DJVU_RANGE_CONFIG_INVALID'});
  for (const options of [
    {url:null}, {signal:null}, {windowBytes:65536.5}, {windowBytes:32768}, {windowBytes:33 * windowBytes},
    {maxCacheBytes:65536.5}, {maxCacheBytes:65535}, {windowBytes:65537},
    {maxDocumentBytes:16.5}, {maxDocumentBytes:15}, {timeoutMs:0.5}, {timeoutMs:0},
    {retries:0.5}, {retries:-1}, {retries:4}
  ]) {
    let calls = 0;
    await assert.rejects(open(() => { calls++; }, options), {message:'DJVU_RANGE_CONFIG_INVALID'});
    assert.equal(calls, 0);
  }
});

test('the first transport verdict precedes body consumption and retry', {timeout:3000}, async () => {
  const valid = {ETag:etag, 'Content-Range':'bytes 0-15/16', 'Content-Length':'16'};
  const invalid = 'DJVU_RANGE_INVALID', unsupported = 'DJVU_RANGE_UNSUPPORTED';
  for (const [label, status, overrides, expected] of [
    ['ignored Range', 200, {ETag:'invalid', 'Content-Encoding':'gzip'}, unsupported],
    ['non-range partial status', 201, {}, invalid],
    ['missing Content-Range', 206, {'Content-Range':null, ETag:''}, invalid],
    ['size exceeds document bound', 206, {'Content-Range':'bytes 0-15/17'}, invalid],
    ['compressed response before missing identity', 206, {ETag:'', 'Content-Encoding':'gzip'}, invalid],
    ['only a weak identity', 206, {ETag:'W/"v1"', 'Content-Length':'invalid'}, unsupported],
    ['malformed strong identity', 206, {ETag:'unquoted'}, invalid],
    ['invalid Content-Length', 206, {'Content-Length':'16, 16'}, invalid],
    ['mismatched Content-Length', 206, {'Content-Length':'15'}, invalid]
  ]) {
    const headers = new Headers({...valid, ...overrides});
    for (const name of Object.keys(overrides)) if (overrides[name] === null) headers.delete(name);
    let pulls = 0, cancels = 0, requests = 0, reads = 0;
    const body = new ReadableStream({
      pull() { pulls++; },
      cancel() { cancels++; return new Promise(() => {}); }
    }, {highWaterMark:0});
    await assert.rejects(open(() => { requests++; return new Response(body, {status, headers}); }, {
      maxDocumentBytes:16, readBytes() { reads++; throw new Error('body must not be read'); }
    }), rangeError(expected), label);
    assert.deepEqual({requests, reads, pulls, cancels}, {requests:1, reads:0, pulls:0, cancels:1}, label);
  }
  // HTTP failures and ignored Range can also arrive with no stream at all.
  await assert.rejects(open(() => new Response(null, {status:403})), {status:403, message:'DJVU_RANGE_HTTP_403'});
  await assert.rejects(open(() => new Response(null, {status:200})), rangeError(unsupported));
});

test('bounded body reads reject both underflow and overflow, never caching partial bytes', async () => {
  for (const [size, expected] of [[10, 'DJVU_RANGE_INVALID'], [12, 'READER_RESOURCE_LIMIT']]) {
    let calls = 0;
    const range = await open((_url, options) => {
      if (++calls === 1) return responseFor(options);
      const start = 3 * windowBytes;
      return new Response(new Uint8Array(size), {status:206, headers:{ETag:etag,
        'Content-Range':`bytes ${start}-${data.length - 1}/${data.length}`}});
    });
    try {
      await assert.rejects(range.read(data.length - 1, 1), rangeError(expected));
      await assert.rejects(range.read(0, 1), error => error === range.failure);
      assert.deepEqual(range.stats(), {requests:2, transferred:windowBytes, retained:0, windows:0});
      assert.equal(calls, 2);
    } finally { range.close(); }
  }
  let limit;
  await assert.rejects(open((_url, options) => responseFor(options), {
    async readBytes(response, length) {
      limit = length;
      return response.arrayBuffer(); // A custom reader must return Uint8Array, not its buffer.
    }
  }), rangeError('DJVU_RANGE_INVALID'));
  assert.equal(limit, windowBytes);
});

test('one flight survives body backpressure, returns independent slices in order, and refreshes LRU', {timeout:3000}, async () => {
  const calls = [], order = [];
  const pulled = Promise.withResolvers(), release = Promise.withResolvers();
  let held = false;
  const range = await open((address, options) => {
    assert.equal(address, url);
    assert.equal(options.cache, 'no-store');
    calls.push(options.headers);
    if (!held && options.headers.Range === `bytes=${windowBytes}-${2 * windowBytes - 1}`) {
      held = true;
      const body = new ReadableStream({async pull(controller) {
        controller.enqueue(data.slice(windowBytes, windowBytes + 19));
        pulled.resolve();
        await release.promise;
        controller.enqueue(data.slice(windowBytes + 19, 2 * windowBytes));
        controller.close();
      }}, {highWaterMark:0});
      return responseFor(options, {body});
    }
    return responseFor(options);
  });
  const stats = (requests, transferred, retained, windows) =>
    assert.deepEqual(range.stats(), {requests, transferred, retained, windows});
  try {
    assert.equal(range.total, data.length);
    assert.equal(range.etag, etag);
    assert.equal(range.ownedReads, true);
    assert.ok(Object.isFrozen(range));
    const first = readTracked('first', range.read(windowBytes + 11, 32), order);
    await pulled.promise;
    const duplicate = readTracked('second', range.read(windowBytes + 11, 32), order);
    assert.deepEqual(await range.read(0, 1), data.slice(0, 1));
    assert.deepEqual(order, []);
    stats(2, windowBytes, windowBytes, 1);
    release.resolve();
    const [a, b] = await Promise.all([first, duplicate]);
    assert.deepEqual(order, ['first', 'second']);
    assert.deepEqual(a, data.slice(windowBytes + 11, windowBytes + 43));
    a.fill(0);
    assert.deepEqual(b, data.slice(windowBytes + 11, windowBytes + 43));
    stats(2, 2 * windowBytes, 2 * windowBytes, 2);
    await range.read(0, 1); // Keep the original window hot; the second window should be evicted.
    assert.deepEqual(await range.read(data.length - 11, 11), data.slice(-11));
    stats(3, 2 * windowBytes + 11, windowBytes + 11, 2);
    await range.read(0, 1);
    assert.deepEqual(await range.read(windowBytes, 2), data.slice(windowBytes, windowBytes + 2));
    stats(4, 3 * windowBytes + 11, 2 * windowBytes, 2);
    assert.deepEqual(calls, [
      {Range:`bytes=0-${windowBytes - 1}`},
      {Range:`bytes=${windowBytes}-${2 * windowBytes - 1}`, 'If-Range':etag},
      {Range:`bytes=${3 * windowBytes}-${data.length - 1}`, 'If-Range':etag},
      {Range:`bytes=${windowBytes}-${2 * windowBytes - 1}`, 'If-Range':etag}
    ]);
  } finally {
    release.resolve();
    range.close();
  }
  stats(4, 3 * windowBytes + 11, 0, 0);
});

test('a malformed late response wins over sibling aborts and discards all cached bytes', {timeout:3000}, async () => {
  const bad = Promise.withResolvers();
  let siblingSignal, calls = 0;
  const range = await open((_url, options) => {
    calls++;
    if (calls === 1) return responseFor(options);
    assert.equal(options.headers['If-Range'], etag);
    if (calls === 2) return bad.promise;
    siblingSignal = options.signal;
    return abortable(siblingSignal);
  });
  try {
    const results = Promise.allSettled([range.read(windowBytes, 1), range.read(2 * windowBytes, 1), range.read(windowBytes, 2)]);
    const invalid = responseFor({headers:{Range:`bytes=${windowBytes}-${2 * windowBytes - 1}`}}, {headers:{ETag:'W/"weak"'}});
    bad.resolve(invalid);
    const settled = await results;
    assert.equal(range.failure?.code, 'DJVU_RANGE_INVALID');
    await assert.rejects(range.read(0, 1), error => error === range.failure);
    for (const {status, reason} of settled) {
      assert.equal(status, 'rejected');
      assert.equal(reason, range.failure);
    }
    assert.equal(siblingSignal.reason, range.failure);
    assert.deepEqual(range.stats(), {requests:3, transferred:windowBytes, retained:0, windows:0});
  } finally { range.close(); }
});

test('a reversed tail cannot be mistaken for a changed total', async () => {
  let calls = 0;
  const range = await open((_url, options) => {
    if (++calls === 1) return responseFor(options);
    return new Response(null, {status:206, headers:{ETag:etag,
      'Content-Range':`bytes ${windowBytes}-${windowBytes - 1}/${windowBytes}`}});
  });
  try {
    await assert.rejects(range.read(windowBytes, 1), rangeError('DJVU_RANGE_INVALID'));
    assert.deepEqual(range.stats(), {requests:2, transferred:windowBytes, retained:0, windows:0});
  } finally { range.close(); }
});

test('cancelling before open or while a body read is pending never commits its bytes', {timeout:3000}, async () => {
  const already = AbortSignal.abort(new DOMException('before open', 'AbortError'));
  let attempted = 0;
  await assert.rejects(open(() => { attempted++; }, {signal:already}), error => error === already.reason);
  assert.equal(attempted, 0);
  for (const method of ['close', 'abort']) {
    const owner = new AbortController();
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    let readSignal;
    const range = await open((_url, options) => {
      readSignal = options.signal;
      return responseFor(options);
    }, {signal:owner.signal, async readBytes(response, limit) {
      const bytes = new Uint8Array(await response.arrayBuffer());
      assert.equal(bytes.length, limit);
      if (response.headers.get('Content-Range').startsWith('bytes 0-')) return bytes;
      entered.resolve();
      await release.promise; // Even if a custom reader ignores abort, the final check must reject.
      return bytes;
    }});
    const outcome = range.read(windowBytes, 1);
    const rejected = assert.rejects(outcome, {name:'AbortError'});
    await entered.promise;
    if (method === 'abort') owner.abort(null); // A falsy reason gets the transport's AbortError.
    else range.close();
    assert.equal(readSignal.reason.name, 'AbortError');
    release.resolve();
    await rejected;
    assert.deepEqual(range.stats(), {requests:2, transferred:windowBytes, retained:0, windows:0});
    range.close();
  }
});

test('retryable fetch failures keep their window and timeout aborts only their own attempt', {timeout:3000}, async () => {
  const requests = [];
  const range = await open((_url, options) => {
    requests.push(options);
    if (requests.length === 1) return abortable(options.signal);
    if (requests.length === 2) throw new TypeError('fetch dropped');
    return responseFor(options);
  }, {timeoutMs:20});
  try {
    assert.equal(requests.length, 3);
    assert.equal(requests[0].signal.reason.name, 'TimeoutError');
    assert.equal(requests[1].signal.aborted, false);
    assert.equal(requests[2].signal.aborted, false);
    for (const request of requests) assert.deepEqual(request.headers, {Range:`bytes=0-${windowBytes - 1}`});
    assert.deepEqual(await range.read(1, 4), data.slice(1, 5));
    assert.deepEqual(range.stats(), {requests:3, transferred:windowBytes, retained:windowBytes, windows:1});
  } finally { range.close(); }
});

test('a synchronous transport re-entry cannot double-count a retained window', async () => {
  let range, nested;
  let dispatched = 0;
  range = await open((_url, options) => {
    dispatched++;
    // An injected transport may synchronously ask for the same window while
    // the outer flight is starting. Regardless of transfer count, keep it once.
    if (dispatched === 2) nested = range.read(windowBytes + 1, 2);
    return responseFor(options);
  });
  try {
    const outside = range.read(windowBytes, 2);
    const [a, b] = await Promise.all([outside, nested]);
    assert.deepEqual(a, data.slice(windowBytes, windowBytes + 2));
    assert.deepEqual(b, data.slice(windowBytes + 1, windowBytes + 3));
    assert.deepEqual(range.stats(), {requests:dispatched, transferred:dispatched * windowBytes,
      retained:2 * windowBytes, windows:2});
    const count = dispatched;
    assert.deepEqual(await range.read(0, 2), data.slice(0, 2));
    assert.equal(dispatched, count, 'replacement must not evict the first window');
  } finally { range.close(); }
});

test('cancellation during retry classification reaches the next attempt before it can fetch', async () => {
  const owner = new AbortController();
  const reason = new DOMException('transport disposed', 'AbortError');
  const retryHint = Object.defineProperty(new Error('try again'), 'retryable', {
    get() { owner.abort(reason); return true; }
  });
  const sent = [];
  // Deliver disposal from the injected transport's retry hint, not from a
  // timer; this puts it exactly between the catch check and retry setup.
  await assert.rejects(open((_url, options) => {
    options.signal.throwIfAborted();
    sent.push(options.headers.Range);
    throw retryHint;
  }, {signal:owner.signal}), error => error === reason);
  assert.deepEqual(sent, [`bytes=0-${windowBytes - 1}`]);
});

test('body interruption and an external timeout are transient without being retried', async () => {
  for (const [reason, message] of [
    [new DOMException('upstream timed out', 'TimeoutError'), 'upstream timed out'],
    [Object.assign(new Error(), {code:'READER_BODY_INTERRUPTED'}), 'DJVU_RANGE_TRANSIENT']
  ]) {
    let reads = 0;
    await assert.rejects(open((_url, options) => responseFor(options), {async readBytes() { reads++; throw reason; }}),
      {code:'DJVU_RANGE_TRANSIENT', message, cause:reason});
    assert.equal(reads, 1);
  }
});
