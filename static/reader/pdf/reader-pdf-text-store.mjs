const PDF_TEXT_STORE_LIMITS = Object.freeze({bytes:64*1024*1024, entries:4096, entryBytes:512*1024, ttl:30*86400000});
/** @param {{source: string, version: string, pageCount: number, engine: string}} identity */
export async function pdfTextStoreKey({source, version, pageCount, engine}) {
  if ([!version, !source, !Number.isSafeInteger(pageCount), pageCount < 1, !globalThis.crypto?.subtle].some(Boolean)) return null;
  const bytes = new TextEncoder().encode(JSON.stringify(["pdf-search-han-space-v1",source,version,pageCount,engine]));
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map(n=>n.toString(16).padStart(2,"0")).join("");
}

/** @param {string} key @param {{signal?: AbortSignal, limits?: typeof PDF_TEXT_STORE_LIMITS, now?: () => number}} [options] */
export function createPdfTextStore(key, options = {}) {
  const {signal, limits = PDF_TEXT_STORE_LIMITS, now = Date.now} = options;
  /** @type {IDBDatabase | null | undefined} */ let database;
  /** @type {Promise<IDBDatabase> | null | undefined} */ let opening;
  let disposed = false, writes = 0, pendingBytes = 0;
  const owners = new Set();
  const stats = {hits:0, misses:0, writes:0, skipped:0};
  const active = () => ![disposed, signal?.aborted, !/^[0-9a-f]{64}$/.test(key || "")].some(Boolean);
  function open() {
    if (opening) return opening;
    opening = new Promise((resolve, reject) => {
      let settled = false;
      const request = indexedDB.open("voiceofml-pdf-search-text", 1);
      /** @param {Error | DOMException | null} [error] */
      const finish = (error) => {
        if (settled) return;
        settled = true; clearTimeout(timer);
        if (error) reject(error); else resolve(request.result);
      };
      const timer = setTimeout(()=>finish(new Error("PDF text cache open timeout")),500);
      request.onupgradeneeded = () => {
        const db = request.result;
        db.createObjectStore("pages", {keyPath:"id"}).createIndex("savedAt","savedAt");
        db.createObjectStore("budget", {keyPath:"id"});
      };
      request.onblocked = () => finish(new Error("PDF text cache blocked"));
      request.onerror = () => finish(request.error);
      request.onsuccess = () => {
        if ([settled, !active()].some(Boolean)) { request.result.close(); finish(new Error("PDF text cache closed")); return; }
        database = request.result;
        database.onversionchange = () => { /** @type {IDBDatabase} */ (database).close(); database = null; opening = null; };
        finish();
      };
    }).catch(error => { opening = null; throw error; });
    return opening;
  }
  /** @template T @param {IDBTransactionMode} mode @param {number} budgetMs
   * @param {(tx: IDBTransaction, finish: (value: T) => void, fail: () => void) => void} work @returns {Promise<T | null>} */
  async function operation(mode, budgetMs, work) {
    if ([!active(), !globalThis.indexedDB].some(Boolean)) return null;
    const owner = new AbortController();
    owners.add(owner);
    /** @type {IDBTransaction | undefined} */ let tx;
    const timer = setTimeout(()=>owner.abort(),budgetMs);
    try {
      return await new Promise((resolve, reject) => {
        const abort = () => { try { tx?.abort(); } catch (_) {} resolve(null); };
        owner.signal.addEventListener("abort",abort,{once:true});
        open().then(db => {
          if ([!active(), owner.signal.aborted].some(Boolean)) return resolve(null);
          tx = db.transaction(["pages","budget"],mode);
          /** @type {T | null} */ let result = null;
          let failed = false;
          const fail = () => { failed = true; try { tx?.abort(); } catch (_) {} };
          tx.oncomplete = () => resolve(failed ? null : result);
          tx.onabort = () => resolve(null);
          // Uncancelled request errors abort by default. If already cancelled,
          // explicitly abort; await a terminal event to avoid early settlement.
          tx.onerror = event => { failed = true; if (event.defaultPrevented) fail(); };
          try { work(tx, value => { result = value; }, fail); } catch (_) { fail(); }
        }).catch(reject);
      });
    } catch (_) { return null; }
    finally { clearTimeout(timer); owners.delete(owner); }
  }
  /** @param {number} page */ const idFor = page => key+":"+page;
  /** @param {string} id @param {string} text */ const cost = (id,text) => (id.length+text.length)*2+64;
  /** @param {{schema: number, id: string, key: string, page: number, text: string, bytes: number, savedAt: number} | null} entry @param {number} page */
  function valid(entry, page) {
    if (!entry) return false;
    return [entry.schema === 1, entry.id === idFor(page),
      entry.key === key && entry.page === page && typeof entry.text === "string",
      entry.bytes === cost(entry.id,entry.text) && entry.bytes <= limits.entryBytes,
      Number.isFinite(entry.savedAt), entry.savedAt <= now() && now()-entry.savedAt < limits.ttl].every(Boolean);
  }
  /** @param {{schema: number, id: string, key: string, page: number, text: string, bytes: number, savedAt: number} | null} entry */
  function validStoredCost(entry) {
    if (!entry) return false;
    return [entry.schema === 1, typeof entry.id === "string", typeof entry.key === "string",
      Number.isSafeInteger(entry.page), entry.page > 0, entry.id === entry.key+":"+entry.page,
      typeof entry.text === "string", Number.isSafeInteger(entry.bytes),
      Number.isSafeInteger(entry.bytes), entry.bytes === cost(entry.id,entry.text)].every(Boolean);
  }
  /** @param {number} page */
  async function get(page) {
    if ([!Number.isSafeInteger(page), page < 1].some(Boolean)) return null;
    const text = await operation("readonly",150,(tx,finish) => {
      const request = tx.objectStore("pages").get(idFor(page));
      request.onsuccess = () => finish(valid(request.result,page) ? request.result.text : null);
    });
    if (text === null) stats.misses++; else stats.hits++;
    return text;
  }
  /** @param {number} page @param {string} text */
  async function put(page, text) {
    const id = idFor(page), bytes = typeof text === "string" ? cost(id,text) : Infinity;
    if ([!active(), !Number.isSafeInteger(page), page < 1, bytes > limits.entryBytes, bytes > limits.bytes,
        writes >= 2 || pendingBytes+bytes > 1024*1024].some(Boolean)) { stats.skipped++; return false; }
    writes++; pendingBytes += bytes;
    try {
      // Page bodies and the global budget are committed atomically across tabs.
      const saved = await operation("readwrite",2000,(tx,finish,fail) => {
        const pages = tx.objectStore("pages"), budgets = tx.objectStore("budget"), timestamp = now();
        const request = budgets.get("total");
        request.onsuccess = () => {
          let ledger = request.result, justReset = false;
          if (!ledger || !Number.isSafeInteger(ledger.bytes) || !Number.isSafeInteger(ledger.count) || ledger.bytes < 0 || ledger.count < 0) {
            pages.clear(); ledger = {id:"total",bytes:0,count:0,prunedAt:timestamp}; justReset = true;
          }
          const commit = () => {
            pages.put({schema:1,id,key,page,text,bytes,savedAt:timestamp});
            ledger.bytes += bytes; ledger.count++;
            budgets.put(ledger); finish(true);
          };
          const reset = () => {
            // A corrupt row makes the aggregate budget untrustworthy. Clear
            // both its records and counters in this transaction before reuse.
            pages.clear(); ledger = {id:"total",bytes:0,count:0,prunedAt:timestamp};
            commit();
          };
          const proceed = () => {
            const previous = pages.get(id);
            previous.onsuccess = () => {
              if (previous.result) {
                if (!validStoredCost(previous.result) || previous.result.bytes > ledger.bytes || ledger.count < 1) return reset();
                ledger.bytes -= previous.result.bytes;
                ledger.count--; pages.delete(id);
              }
              const full = () => ledger.bytes+bytes > limits.bytes || ledger.count >= limits.entries;
              const prune = timestamp-ledger.prunedAt >= 3600000;
              if (![full(), prune].some(Boolean)) return commit();
              const cursor = pages.index("savedAt").openCursor();
              cursor.onsuccess = () => {
                const row = cursor.result;
                if (row && [full(), prune && timestamp-row.value.savedAt >= limits.ttl].some(Boolean)) {
                  if (!validStoredCost(row.value) || row.value.bytes > ledger.bytes || ledger.count < 1) return reset();
                  ledger.bytes -= row.value.bytes;
                  ledger.count--;
                  row.delete(); row.continue(); return;
                }
                ledger.prunedAt = timestamp;
                // A corrupt, unindexed row can leave the budget full after the
                // cursor is exhausted. Roll back any previous deletions rather
                // than committing a partial replacement with a stale ledger.
                if (!full()) commit(); else tx.abort();
              };
            };
          };
          if ((ledger.bytes === 0) !== (ledger.count === 0)) return reset();
          if ([!justReset, ledger.bytes === 0, ledger.count === 0].every(Boolean)) {
            try {
              const count = pages.count();
              count.onsuccess = () => {
                try { if (count.result !== 0) reset(); else proceed(); }
                catch (_) { fail(); }
              };
            } catch (_) { fail(); }
          } else proceed();
        };
      });
      if (saved) stats.writes++; else stats.skipped++;
      return !!saved;
    } finally { writes--; pendingBytes -= bytes; }
  }
  function dispose() {
    disposed = true;
    for (const owner of owners) owner.abort();
    owners.clear(); database?.close(); database = null;
    signal?.removeEventListener("abort",dispose);
  }
  signal?.addEventListener("abort",dispose,{once:true});
  return Object.freeze({get,put,dispose,get stats(){return {...stats};}});
}
