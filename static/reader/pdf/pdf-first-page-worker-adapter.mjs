// Reader-only adapter for the pinned, uncompressed PDF.js 6.5.438 worker.
// The upstream bundle retains its Apache-2.0 license notice. Refuse to patch
// different bytes or unexpected source instead of weakening validation.
const MAX_BYTES = 3 * 1024 * 1024;

/** @template T @param {PromiseLike<T> | T} promise @param {AbortSignal} signal @returns {Promise<T>} */
function abortable(promise, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, {once:true});
    if (signal.aborted) abort();
    Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

/** @param {string} source @param {string} needle @param {string} replacement @param {string} label @returns {string} */
function replaceOnce(source, needle, replacement, label) {
  const first = source.indexOf(needle);
  if (first < 0 || source.indexOf(needle, first + needle.length) >= 0)
    throw new Error(`PDF_PREVIEW_WORKER_VERSION_MISMATCH:${label}`);
  return source.slice(0, first) + replacement + source.slice(first + needle.length);
}

/** @param {string} source */
export function makeFirstPageWorkerSource(source) {
  if (typeof source !== "string" || !source.includes('const workerVersion = "6.5.438";'))
    throw new Error("PDF_PREVIEW_WORKER_VERSION_MISMATCH:version");
  source = replaceOnce(source,
    `for (let last = kids.length - 1; last >= 0; last--) {
        const lastKid = kids[last];`,
    `// During the bounded validation message, request sibling dictionaries
      // together. Do not prefetch descendants or page image streams.
      if (this.readerValidationPrefetch && kids.length <= 4096) {
        for (const kid of kids) {
          if (kid instanceof Ref && !pageDictCache.has(kid)) {
            const pending = xref.fetchAsync(kid);
            pending.catch(() => {});
            this.readerValidationPromises.push(pending);
            pageDictCache.put(kid, pending);
          }
        }
      }
      for (let last = kids.length - 1; last >= 0; last--) {
        const lastKid = kids[last];`, "validation-prefetch");
  source = replaceOnce(source,
    `async initDocument(recoveryMode) {
    await this.ensureDoc("checkHeader");
    await this.ensureDoc("parseStartXRef");
    await this.ensureDoc("parse", [recoveryMode]);
    await this.ensureDoc("checkFirstPage", [recoveryMode]);
    await this.ensureDoc("checkLastPage", [recoveryMode]);
  }`,
    `async initDocument(recoveryMode, readerFirstPage = false) {
    await this.ensureDoc("checkHeader");
    await this.ensureDoc("parseStartXRef");
    await this.ensureDoc("parse", [recoveryMode]);
    if (!readerFirstPage) await this.ensureDoc("checkFirstPage", [recoveryMode]);
    if (!readerFirstPage) await this.ensureDoc("checkLastPage", [recoveryMode]);
  }`, "initialization");
  source = replaceOnce(source,
    `async checkLastPage(recoveryMode = false) {
    const {`,
    `async readerInstallPageTree(pagesTree, provisional = false) {
    const { catalog, pdfManager } = this;
    if (provisional && pdfManager.readerValidationCommitted) return;
    this.#pagePromises.clear();
    catalog.pageKidsCountCache.clear();
    catalog.pageIndexCache.clear();
    for (const [pageIndex, [pageDict, ref]] of pagesTree) {
      const page = pageDict instanceof Error ? null : new Page({
        pdfManager, xref: this.xref, pageIndex, pageDict, ref,
        globalIdFactory: this._globalIdFactory, fontCache: catalog.fontCache,
        builtInCMapCache: catalog.builtInCMapCache, standardFontDataCache: catalog.standardFontDataCache,
        globalColorSpaceCache: catalog.globalColorSpaceCache, globalImageCache: catalog.globalImageCache,
        systemFontCache: catalog.systemFontCache, nonBlendModesSet: catalog.nonBlendModesSet, xfaFactory: null
      });
      if (page && provisional && pageIndex === 0) page.readerOpeningResources = true;
      const promise = page ? Promise.resolve(page) : Promise.reject(pageDict);
      promise.catch(() => {});
      this.#pagePromises.set(pageIndex, promise);
      if (ref instanceof Ref) catalog.pageIndexCache.put(ref, pageIndex);
    }
    if (!provisional) {
      catalog.setActualNumPages(pagesTree.size);
      delete this.numPages;
    }
  }
  async checkLastPage(recoveryMode = false) {
    const {`, "install-page-tree");
  source = replaceOnce(source,
    `this.#pagePromises.clear();
    catalog.pageKidsCountCache.clear();`,
    `if (!provisional) {
      for (const [index, expected] of pagesTree) {
        const cached = this.#pagePromises.get(index);
        if (!cached) continue;
        const page = await cached;
        const ref = expected[1];
        if (!(page.ref instanceof Ref) || !(ref instanceof Ref) || page.ref.toString() !== ref.toString())
          throw new Error("PDF_PAGE_IDENTITY_CHANGED");
      }
    }
    this.#pagePromises.clear();
    catalog.pageKidsCountCache.clear();`, "page-identity-check");
  source = replaceOnce(source,
    `if (!provisional) {
      for (const [index, expected] of pagesTree) {`,
    `if (provisional && this.readerProvisionalRefs) {
      // Preserve pages already used by PDF.js while extending the ordered
      // prefix; replacing their page objects can break an in-flight render.
      for (const [index, [pageDict, ref]] of pagesTree) {
        const old = this.readerProvisionalRefs.get(index);
        if (old) {
          if (!(ref instanceof Ref) || old !== ref.toString()) throw new Error("PDF_PREFIX_CHANGED");
          continue;
        }
        const promise = Promise.resolve(new Page({
          pdfManager, xref: this.xref, pageIndex:index, pageDict, ref,
          globalIdFactory:this._globalIdFactory, fontCache:catalog.fontCache,
          builtInCMapCache:catalog.builtInCMapCache, standardFontDataCache:catalog.standardFontDataCache,
          globalColorSpaceCache:catalog.globalColorSpaceCache, globalImageCache:catalog.globalImageCache,
          systemFontCache:catalog.systemFontCache, nonBlendModesSet:catalog.nonBlendModesSet, xfaFactory:null
        }));
        this.#pagePromises.set(index, promise);
        this.readerProvisionalRefs.set(index, ref.toString());
        catalog.pageIndexCache.put(ref, index);
      }
      return;
    }
    if (provisional) this.readerProvisionalRefs = new Map(
      [...pagesTree].map(([index, [, ref]]) => [index, ref.toString()]));
    if (!provisional) {
      for (const [index, expected] of pagesTree) {`, "extend-page-prefix");
  source = replaceOnce(source,
    `async fetchAsync(ref, suppressEncryption) {
    try {`,
    `async readerFetchPrefixValue(read) {
    try { return read(); }
    catch (ex) {
      if (!(ex instanceof MissingDataException)) throw ex;
      this.pdfManager.streamManager?.msgHandler.send("ReaderPrioritizeRange", {begin:ex.begin,end:ex.end});
      await this.pdfManager.requestRange(ex.begin, ex.end);
      return this.readerFetchPrefixValue(read);
    }
  }
  async readerFetchPrefixAccess(ref) {
    return this.readerFetchPrefixValue(() => this.fetch(ref));
  }
  async fetchAsync(ref, suppressEncryption) {
    try {`, "prioritize-prefix-range");
  source = replaceOnce(source,
    `await this.xref.stream.manager.requestRanges(pendingRequests);`,
    `for (const range of pendingRequests.slice(0, 32))
        this.xref.pdfManager.streamManager?.msgHandler.send("ReaderPrioritizeRange", range);
      await this.xref.stream.manager.requestRanges(pendingRequests);`, "prioritize-page-resources");
  source = replaceOnce(source,
    `const resourcesPromise = this.loadResources(RESOURCES_KEYS_OPERATOR_LIST);`,
    `const resourcesPromise = this.readerOpeningResources
      ? this.readerLoadOpeningResources() : this.loadResources(RESOURCES_KEYS_OPERATOR_LIST);`, "opening-page-resources");
  source = replaceOnce(source,
    `async #getMergedResources(streamDict, keys) {`,
    `async readerLoadOpeningResources() {
    await (this.#resourcesPromise ??= this.pdfManager.ensure(this, "resources"));
    const keys = RESOURCES_KEYS_OPERATOR_LIST;
    // Font, color space and XObject can each uncover more ranges. Start the
    // same loader work independently, retaining the join before evaluation.
    // The existing ChunkedStreamManager owns deduplication and cancellation.
    const independent = ["ColorSpace", "Font", "XObject"].filter(key => this.resources.has(key));
    if (independent.length < 2) return ObjectLoader.load(this.resources, keys, this.xref);
    const groups = [keys.filter(key => !independent.includes(key)), ...independent.map(key => [key])];
    await Promise.all(groups.map(group => ObjectLoader.load(this.resources, group, this.xref)));
  }
  async #getMergedResources(streamDict, keys) {`, "parallel-opening-resource-groups");
  source = replaceOnce(source,
    'const workerHandlerName = docId + "_worker";\n    let handler = new MessageHandler(workerHandlerName, docId, port);',
    'const workerHandlerName = docId + "_worker";\n    let readerCountPending = false;\n    let handler = new MessageHandler(workerHandlerName, docId, port);', "document-state");
  source = replaceOnce(source,
    'await pdfManager.initDocument(recoveryMode);\n      const isPureXfa = await pdfManager.ensureDoc("isPureXfa");',
    `await pdfManager.initDocument(recoveryMode, !recoveryMode);
      readerCountPending = !recoveryMode;
      const isPureXfa = await pdfManager.ensureDoc("isPureXfa");
      const formInfo = await pdfManager.ensureDoc("formInfo");
      if ((isPureXfa || formInfo?.hasXfa) && !recoveryMode) {
        await pdfManager.ensureDoc("checkLastPage", [false]);
        readerCountPending = false;
      }`, "opening");
  source = replaceOnce(source,
    'function onSuccess(doc) {\n        ensureNotTerminated();\n        handler.send("GetDoc", {',
    `function onSuccess(doc) {
        ensureNotTerminated();
        if (readerCountPending) {
          doc.numPages = 1;
          doc.readerPageCountPending = true;
        }
        handler.send("GetDoc", {`, "document-result");
  source = replaceOnce(source,
    'handler.on("GetPage", async function ({\n      pageIndex\n    }) {',
    `let readerValidation = null, readerPrefix = null, readerPrefixWork = null, readerPrefixWalk = null;
    // Enumerate strictly from the left edge without using any subtree /Count.
    // Other siblings are not fetched, so this prefix can be used before full
    // validation. Pending UI must discard it if recovery changes identities.
    async function readerWalkPagePrefix(limit) {
      ensureNotTerminated();
      if (readerPrefix?.length >= limit) return readerPrefix.slice(0,limit).map(item => item.ref.toString());
      if (!Number.isInteger(limit) || limit < 1 || limit > 100000 || limit > (readerPrefix?.length || 0) + 2)
        throw new Error("PDF_PREFIX_LIMIT");
      const manager = pdfManager, catalog = manager.pdfDocument.catalog, xref = catalog.xref;
      if (!readerPrefixWalk) {
        const seenRefs = new Set(), root = catalog.readerPageTreeRootRef();
        if (root instanceof Ref) seenRefs.add(root.toString());
        readerPrefixWalk = {catalog, stack:[{value:catalog.toplevelPagesDict,ref:null}],
          seenRefs, seenDirect:new WeakSet(), pages:[], visited:0};
      }
      const walk = readerPrefixWalk, {stack,seenRefs,seenDirect,pages} = walk;
      if (walk.catalog !== catalog) throw new Error("PDF_PREFIX_CHANGED");
      while (stack.length && pages.length < limit) {
        ensureNotTerminated();
        if (++walk.visited > 200000) throw new Error("PDF_PREFIX_LIMIT");
        const {value, ref} = stack.pop();
        if (ref instanceof Ref) {
          if (seenRefs.has(ref.toString())) throw new Error("PDF_PAGE_TREE_CYCLE");
          seenRefs.add(ref.toString());
        }
        // Do not join validation's pending fetch promise: inspecting the same
        // ref synchronously lets us promote its precise missing range.
        const obj = value instanceof Ref ? await xref.readerFetchPrefixAccess(value) : value;
        if (!(obj instanceof Dict) || seenDirect.has(obj)) throw new Error("PDF_PAGE_TREE_INVALID");
        seenDirect.add(obj);
        let type = await xref.readerFetchPrefixValue(() => obj.getRaw("Type"));
        if (type instanceof Ref) type = await xref.readerFetchPrefixAccess(type);
        if (type != null && !isName(type, "Page") && !isName(type, "Pages")) throw new Error("PDF_PAGE_TREE_INVALID");
        if (isName(type, "Page") || !await xref.readerFetchPrefixValue(() => obj.has("Kids"))) {
          if (!(ref instanceof Ref)) throw new Error("PDF_PAGE_TREE_DIRECT_PAGE");
          pages.push({ref, dict:obj});
          continue;
        }
        let kids = await xref.readerFetchPrefixValue(() => obj.getRaw("Kids"));
        if (kids instanceof Ref) kids = await xref.readerFetchPrefixAccess(kids);
        if (!Array.isArray(kids) || kids.length > 100000) throw new Error("PDF_PAGE_TREE_INVALID");
        for (let index = kids.length - 1; index >= 0; index--) {
          const kid = kids[index]; stack.push({value:kid,ref:kid instanceof Ref ? kid : null});
        }
      }
      if (!pages.length) throw new Error("PDF_PAGE_TREE_EMPTY");
      if (manager.pdfDocument.catalog !== catalog) throw new Error("PDF_PREFIX_CHANGED");
      readerPrefix = pages;
      return pages.map(item => item.ref.toString());
    }
    function readerQueuePrefixWalk(limit, installFirst = false) {
      const previous = readerPrefixWork;
      readerPrefixWork = (async () => {
        if (previous) await previous;
        if (pdfManager.readerValidationCommitted) return null;
        const refs = await readerWalkPagePrefix(limit);
        if (pdfManager.readerValidationCommitted) return null;
        if (!installFirst) return refs;
        if (!Array.isArray(refs) || refs.length !== 1) throw new Error("PDF_PREFIX_INVALID");
        const installed = await readerQueuePrefixInstall(readerPrefix.slice(0, 1));
        if (installed.refs.length !== 1 || installed.refs[0] !== refs[0]) throw new Error("PDF_PREFIX_INVALID");
        return installed.refs;
      })();
      return readerPrefixWork;
    }
    handler.on("ReaderGetPagePrefix", ({limit}) => readerQueuePrefixWalk(limit));
    // Walk and publish the same provisional first page in one worker turn.
    // Validation must still compare its ref against the authoritative tree.
    handler.on("ReaderPrepareFirstPage", () => readerQueuePrefixWalk(1, true));
    // This concurrent walk never trusts /Count. Unsupported or corrupt trees
    // fail closed; PDF.js's normal recovery still runs for malformed xrefs.
    async function readerCollectPageTree(catalog) {
      const xref = catalog.xref, pending = [catalog.toplevelPagesDict];
      const fetchRef = async ref => {
        try { return await xref.fetchAsync(ref); }
        catch (reason) {
          if (reason instanceof MissingDataException || reason instanceof XRefEntryException || reason instanceof XRefParseException) throw reason;
          throw new Error("PDF_PAGE_TREE_INVALID");
        }
      };
      const seenRefs = new Set(), seenDirect = new WeakSet(), links = new WeakMap(), visitedDicts = [], ordered = [];
      const root = catalog.readerPageTreeRootRef();
      if (root instanceof Ref) seenRefs.add(root.toString());
      let nodes = 0;
      while (pending.length) {
        ensureNotTerminated();
        const level = pending.splice(0);
        for (const node of level) {
          if (!(node instanceof Dict) || seenDirect.has(node)) throw new Error("PDF_PAGE_TREE_INVALID");
          seenDirect.add(node);
          visitedDicts.push(node);
        }
        const children = await Promise.all(level.map(async node => {
          let kids = node.getRaw("Kids");
          if (kids instanceof Ref) kids = await fetchRef(kids);
          if (!Array.isArray(kids) || kids.length > 100000) throw new Error("PDF_PAGE_TREE_INVALID");
          const children = kids.map(kid => ({kid}));
          for (const child of children) {
            if (++nodes > 200000) throw new Error("PDF_PAGE_TREE_LIMIT");
            if (child.kid instanceof Ref) {
              const id = child.kid.toString();
              if (seenRefs.has(id)) throw new Error("PDF_PAGE_TREE_CYCLE");
              seenRefs.add(id);
            }
          }
          return children;
        }));
        const flat = children.flat();
        // Limit promises across the entire breadth level, not per branch.
        for (let start = 0; start < flat.length; start += 64) {
          ensureNotTerminated();
          await Promise.all(flat.slice(start,start+64).map(async item => {
              const kid = item.kid;
              const obj = kid instanceof Ref ? await fetchRef(kid) : kid;
              if (!(obj instanceof Dict)) throw new Error("PDF_PAGE_TREE_INVALID");
              let type = obj.getRaw("Type");
              if (type instanceof Ref) type = await fetchRef(type);
              if (type != null && !isName(type, "Page") && !isName(type, "Pages")) throw new Error("PDF_PAGE_TREE_INVALID");
              if (isName(type, "Page") || !obj.has("Kids")) {
                if (!(kid instanceof Ref)) throw new Error("PDF_PAGE_TREE_DIRECT_PAGE");
                item.page = [obj, kid];
                return;
              }
              item.branch = obj;
            }));
        }
        for (let i = 0; i < level.length; i++) {
          links.set(level[i], children[i]);
          for (const item of children[i]) {
            if (item.branch) pending.push(item.branch); else visitedDicts.push(item.page[0]);
          }
        }
      }
      const distinct = new WeakSet();
      for (const dict of visitedDicts) {
        if (distinct.has(dict)) throw new Error("PDF_PAGE_TREE_INVALID");
        distinct.add(dict);
      }
      const stack = [catalog.toplevelPagesDict];
      while (stack.length) {
        const item = stack.pop();
        if (item.page) { ordered.push(item.page); if (ordered.length > 100000) throw new Error("PDF_PAGE_TREE_LIMIT"); continue; }
        const children = links.get(item.branch || item);
        if (!children) throw new Error("PDF_PAGE_TREE_INVALID");
        for (let index = children.length - 1; index >= 0; index--) stack.push(children[index]);
      }
      if (!ordered.length) throw new Error("PDF_PAGE_TREE_EMPTY");
      return new Map(ordered.map((page, index) => [index, page]));
    }
    handler.on("ReaderValidatePageCount", function () {
      if (readerValidation) return readerValidation;
      readerValidation = (async () => {
        ensureNotTerminated();
        const manager = pdfManager;
        // Give direct page demand a short bounded scheduling head start.
        if (readerPrefix?.length > 1) await new Promise(resolve => setTimeout(resolve, 350));
        ensureNotTerminated();
        const catalog = manager.pdfDocument.catalog;
        catalog.readerValidationPromises = [];
        catalog.readerValidationPrefetch = true;
        try {
          try {
            await manager.ensureDoc("checkLastPage", [false]);
          } catch (reason) {
            if (!(reason instanceof XRefParseException)) throw reason;
            await manager.requestLoadedStream();
            ensureNotTerminated();
            await manager.initDocument(true);
          }
          const results = await Promise.allSettled(catalog.readerValidationPromises);
          const failed = results.find(result => result.status === "rejected");
          if (failed) throw failed.reason;
        } finally {
          catalog.readerValidationPrefetch = false;
          catalog.readerValidationPromises = null;
        }
        ensureNotTerminated();
        // Finish any prefix installation before committing the authoritative map.
        // A stalled look-ahead must not block the whole-tree validation.
        // A walk finishing after commit cannot be installed as a prefix.
        if (readerInstallPrefix) await readerInstallPrefix;
        const pagesTree = await readerCollectPageTree(manager.pdfDocument.catalog);
        manager.readerValidationCommitted = true;
        if (readerInstallPrefix) await readerInstallPrefix;
        const installedPrefix = manager.pdfDocument.readerProvisionalRefs;
        if (installedPrefix) {
          for (const [index, expected] of installedPrefix) {
            const ref = pagesTree.get(index)?.[1];
            if (!(ref instanceof Ref) || ref.toString() !== expected)
              throw new Error("PDF_PREFIX_CHANGED");
          }
        }
        await manager.pdfDocument.readerInstallPageTree(pagesTree);
        delete manager.pdfDocument.numPages;
        const count = await manager.ensureDoc("numPages");
        if (!Number.isSafeInteger(count) || count < 1) throw new Error("PDF_PAGE_COUNT_INVALID");
        return {count, refs:installedPrefix ? [...installedPrefix.values()] : []};
      })();
      return readerValidation;
    });
    let readerInstallPrefix = null;
    function readerQueuePrefixInstall(installing) {
      if (!installing?.length || pdfManager.readerValidationCommitted) return {refs:[]};
      const previous = readerInstallPrefix;
      readerInstallPrefix = (async () => {
        if (previous) await previous;
        const map = new Map(installing.map((item,index) => [index,[item.dict,item.ref]]));
        await pdfManager.pdfDocument.readerInstallPageTree(map, true);
        return {refs:installing.map(item => item.ref.toString())};
      })();
      return readerInstallPrefix;
    }
    handler.on("ReaderInstallPagePrefix", () => readerQueuePrefixInstall(readerPrefix?.slice()));
    handler.on("GetPage", async function ({
      pageIndex
    }) {`, "validation-message");
  source = replaceOnce(source,
    `async getPageDict(pageIndex) {
    const nodesToVisit`,
    `readerPageTreeRootRef() { return this.#catDict.getRaw("Pages"); }
  async getPageDict(pageIndex) {
    const nodesToVisit`, "catalog-root-ref");
  source = replaceOnce(source,
    `handler.on("ReaderValidatePageCount", function () {`,
    `async function readerRecoverAndCollect(manager, reason) {
      if (!(reason instanceof XRefParseException || reason instanceof XRefEntryException)) throw reason;
      await manager.requestLoadedStream();
      ensureNotTerminated();
      await manager.initDocument(true);
      return readerCollectPageTree(manager.pdfDocument.catalog);
    }
    handler.on("ReaderValidatePageCount", function () {`, "collect-recovery");
  source = replaceOnce(source,
    `const pagesTree = await readerCollectPageTree(manager.pdfDocument.catalog);`,
    `let pagesTree;
        try { pagesTree = await readerCollectPageTree(manager.pdfDocument.catalog); }
        catch (reason) { pagesTree = await readerRecoverAndCollect(manager, reason); }`, "collect-recovery-call");
  return source;
}

/** @param {Response} response */
function readFirstPageWorkerDeclaredSize(response) {
  const encoded = response.headers.get("Content-Encoding");
  return encoded && encoded !== "identity" ? 0 : Number(response.headers.get("Content-Length") || 0);
}

/** @param {number} declared */
function isValidFirstPageWorkerDeclaredSize(declared) {
  return Number.isSafeInteger(declared) && declared >= 0 && declared <= MAX_BYTES;
}

/** @param {{chunks: Uint8Array[], size: number}} stream @param {Uint8Array | undefined} value @param {number} maximum */
function appendFirstPageWorkerChunk(stream, value, maximum) {
  if (!value?.byteLength) return;
  stream.size += value.byteLength;
  if (stream.size > maximum) throw new Error("PDF_PREVIEW_WORKER_SIZE");
  stream.chunks.push(value);
}

/** @param {Response} response @param {AbortSignal} active @param {number} declared */
async function readFirstPageWorkerBytes(response, active, declared) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("PDF_PREVIEW_WORKER_STREAM");
  /** @type {{chunks: Uint8Array[], size: number}} */ const stream = {chunks: [], size: 0};
  try {
    while (true) {
      const {value, done} = await abortable(reader.read(), active);
      active.throwIfAborted();
      if (done) break;
      appendFirstPageWorkerChunk(stream, value, MAX_BYTES);
    }
  } catch (error) {
    await reader.cancel(error).catch(() => {});
    throw error;
  } finally { reader.releaseLock(); }
  if (!stream.size || (declared && declared !== stream.size)) throw new Error("PDF_PREVIEW_WORKER_SIZE");
  const bytes = new Uint8Array(stream.size);
  let offset = 0;
  for (const chunk of stream.chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}

/** @param {Response} response */
async function rejectInvalidFirstPageWorkerSize(response) {
  await response.body?.cancel().catch(() => {});
  throw new Error("PDF_PREVIEW_WORKER_SIZE");
}

/** @param {Uint8Array<ArrayBuffer>} bytes @param {string} expectedDigest */
async function verifyFirstPageWorkerDigest(bytes, expectedDigest) {
  const digest = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
    .map(value => value.toString(16).padStart(2, "0")).join("");
  if (!/^[0-9a-f]{64}$/.test(expectedDigest || "") || digest !== expectedDigest)
    throw new Error("PDF_PREVIEW_WORKER_INTEGRITY");
}

/** @param {string} blob */
async function importFirstPageWorker(blob) {
  try {
    const module = await import(blob);
    if (!module.WorkerMessageHandler) throw new Error("PDF_PREVIEW_WORKER_UNAVAILABLE");
    return module.WorkerMessageHandler;
  } finally { URL.revokeObjectURL(blob); }
}

/** @param {RequestInfo | URL} url @param {string} expectedDigest @param {{signal?: AbortSignal | undefined, response?: Promise<Response> | undefined}} [options] */
export async function installFirstPageWorker(url, expectedDigest, options = {}) {
  const {signal, response:pendingResponse} = options;
  const owner = new AbortController(), active = signal ? AbortSignal.any([signal, owner.signal]) : owner.signal;
  const timer = setTimeout(() => owner.abort(), 20000);
  try {
    active.throwIfAborted();
    const response = await abortable(pendingResponse ||
      fetch(url, {signal:active, credentials:"same-origin", cache:"force-cache"}), active);
    if (active.aborted) { await response.body?.cancel().catch(() => {}); throw active.reason; }
    if (!response.ok) { await response.body?.cancel().catch(() => {}); throw new Error(`PDF_PREVIEW_WORKER_HTTP_${response.status}`); }
    const declared = readFirstPageWorkerDeclaredSize(response);
    if (!isValidFirstPageWorkerDeclaredSize(declared)) await rejectInvalidFirstPageWorkerSize(response);
    const bytes = await readFirstPageWorkerBytes(response, active, declared);
    await verifyFirstPageWorkerDigest(bytes, expectedDigest);
    active.throwIfAborted();
    const source = makeFirstPageWorkerSource(new TextDecoder().decode(bytes));
    const blob = URL.createObjectURL(new Blob([source], {type:"text/javascript"}));
    return await importFirstPageWorker(blob);
  } finally { clearTimeout(timer); }
}
