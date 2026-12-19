(function (root) {
  "use strict";

  /**
   * @typedef {{ controller: AbortController, timeout: number | null,
   *   promise: Promise<Response> | null, responseClaimed: boolean, settled: boolean,
   *   abortBody: ((reason: unknown) => void) | null, clearAttempt?: () => void,
   *   removeCallerAbort?: () => void }} RequestRecord
   */
  /** @param {ReaderRequestManagerOptions} [options] @returns {Readonly<ReaderRequestManager>} */
  function createReaderRequestManager(options = {}) {
    const fetchImpl = options.fetchImpl || root.fetch.bind(root);
    const AbortControllerImpl = options.AbortControllerImpl || root.AbortController;
    const setTimer = options.setTimer || root.setTimeout.bind(root);
    const clearTimer = options.clearTimer || root.clearTimeout.bind(root);
    const initialIdleMs = /** @type {number} */ ([options.initialIdleMs, 10000].find(Boolean));
    /** @type {Map<string | object, RequestRecord>} */
    const pending = new Map();
    /** @type {Set<RequestRecord>} */
    const active = new Set();
    let disposed = false;

    /** @param {RequestRecord} record */
    function settle(record) {
      if (record.settled) return;
      record.settled = true;
      clearTimer(/** @type {number} */ (record.timeout));
      [record.clearAttempt, record.removeCallerAbort].forEach((cleanup) => cleanup?.());
      active.delete(record);
    }

    /** @param {RequestRecord} record @param {unknown} reason */
    function abort(record, reason) {
      if (record.settled) return;
      record.controller.abort(reason);
      record.abortBody?.(reason);
      settle(record);
    }

    /** @param {RequestRecord} record */
    function responseForCaller(record) {
      // Called only after request installs the promise in the pending record.
      return /** @type {Promise<Response>} */ (record.promise).then((response) => {
        if (!record.responseClaimed) {
          record.responseClaimed = true;
          return response;
        }
        return typeof response?.clone === "function" ? response.clone() : response;
      });
    }

    /** @param {RequestRecord} record @param {Response} response
     * @param {ReadableStreamDefaultReader<Uint8Array> | null} sourceReader
     * @param {ReadableStreamReadResult<Uint8Array> | null} firstChunk */
    function wrapResponse(record, response, sourceReader, firstChunk) {
      const ResponseImpl = root.Response;
      const ReadableStreamImpl = root.ReadableStream;
      const unavailable = [!response?.body?.getReader, !ResponseImpl, !ReadableStreamImpl];
      if (unavailable.includes(true)) {
        settle(record);
        return response;
      }
      const reader = sourceReader || /** @type {ReadableStream<Uint8Array>} */ (response.body).getReader();
      let publishedBytes = false;
      /** @param {unknown} cause */
      const interrupted = (cause) => Object.assign(new Error("Reader response interrupted", {cause}), {
        code: "READER_BODY_INTERRUPTED",
        name: /** @type {{name?: string} | null | undefined} */ (cause)?.name || "Error"
      });
      const stream = new ReadableStreamImpl({
        start(controller) {
          record.abortBody = (reason) => {
            const timeout = /** @type {{name?: string} | null | undefined} */ (reason)?.name === "TimeoutError";
            controller.error([reason, interrupted(reason)][Number(publishedBytes) * Number(timeout)]);
            reader.cancel(reason).catch(() => {});
          };
        },
        async pull(controller) {
          try {
            const result = firstChunk || await reader.read();
            firstChunk = null;
            if (record.settled) return;
            if (result.done) {
              settle(record);
              controller.close();
            } else {
              controller.enqueue(result.value);
              publishedBytes ||= result.value.byteLength > 0;
            }
          } catch (error) {
            if (record.settled) return;
            settle(record);
            // Once bytes have escaped this attempt, never restart this body.
            controller.error([error, interrupted(error)][Number(publishedBytes)]);
          }
        },
        cancel(reason) {
          settle(record);
          return reader.cancel(reason);
        }
      });
      return new ResponseImpl(stream, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers
      });
    }

    /** @param {Response} response @returns {response is Response & {body: ReadableStream<Uint8Array>}} */
    function hasSuccessfulBody(response) {
      return [response.ok, Boolean(response.body?.getReader)].every(Boolean);
    }

    /** @param {Response & {body: ReadableStream<Uint8Array>}} response @param {number} limit */
    function createResponseBuffer(response, limit) {
      const tooLarge = () => Object.assign(new Error("READER_RESOURCE_LIMIT"), { code: "READER_RESOURCE_LIMIT" });
      if (Number(response.headers.get("Content-Length")) > limit) {
        response.body.cancel().catch(() => {});
        throw tooLarge();
      }
      /** @type {Uint8Array[]} */
      const chunks = [];
      let length = 0;
      return {
        /** @param {Uint8Array} bytes */
        append(bytes) {
          length += bytes.byteLength;
          if (length > limit) throw tooLarge();
          chunks.push(bytes);
        },
        finish() {
          const bytes = new Uint8Array(length);
          let offset = 0;
          for (const chunk of chunks) {
            bytes.set(chunk, offset);
            offset += chunk.byteLength;
          }
          return new root.Response(bytes, {
            status: response.status, statusText: response.statusText, headers: response.headers
          });
        }
      };
    }

    /** @param {RequestRecord} record @param {AbortController} transport
     * @param {ReadableStreamDefaultReader<Uint8Array> | null} reader @param {unknown} error */
    function discardAttempt(record, transport, reader, error) {
      /** @type {() => void} */ (record.clearAttempt)();
      transport.abort(error);
      if (reader) reader.cancel(error).catch(() => {}).finally(() => reader.releaseLock());
      record.controller.signal.throwIfAborted();
    }

    /** @param {boolean} recoverInitial @param {number} attempt @param {unknown} error */
    function canRetryInitialFailure(recoverInitial, attempt, error) {
      return recoverInitial && !attempt && ["TimeoutError", "TypeError"].includes(
        /** @type {{name: string}} */ (error)?.name);
    }

    /** @param {RequestInfo | URL} url @param {number} timeoutMs @param {ReaderRequestInit} [requestInit]
     * @param {number | null} [bufferLimit] @returns {Promise<Response>} */
    function request(url, timeoutMs, requestInit = {}, bufferLimit = null) {
      if (disposed) return Promise.reject(new DOMException("Reader disposed", "AbortError"));
      const callerSignal = requestInit.signal;
      if (callerSignal?.aborted) return Promise.reject(callerSignal.reason);
      // Share plain GETs only. Other options can change the body, validators,
      // range or cancellation owner even when the URL is identical.
      const shareable = [typeof url === "string", Object.keys(requestInit).every((key) => key === "priority")].every(Boolean);
      const key = /** @type {object | string} */ ([{}, JSON.stringify([String(url), timeoutMs, bufferLimit])][Number(shareable)]);
      if (pending.has(key)) return responseForCaller(/** @type {RequestRecord} */ (pending.get(key)));
      const controller = new AbortControllerImpl();
      const recoverInitial = [
        typeof url === "string",
        timeoutMs > initialIdleMs * 2,
        Object.keys(requestInit).every(key => ["priority", "signal"].includes(key))
      ].every(Boolean);
      /** @type {RequestRecord} */
      const record = {
        controller,
        timeout: null,
        promise: null,
        responseClaimed: false,
        settled: false,
        abortBody: null
      };
      async function open() {
        for (let attempt = 0; ; attempt++) {
          controller.signal.throwIfAborted();
          const transport = new AbortControllerImpl();
          /** @type {number | undefined} */
          let idle;
          /** @type {ReadableStreamDefaultReader<Uint8Array> | null} */
          let sourceReader = null;
          const cancel = () => transport.abort(controller.signal.reason);
          controller.signal.addEventListener("abort", cancel, { once: true });
          record.clearAttempt = () => {
            clearTimer(idle);
            controller.signal.removeEventListener("abort", cancel);
          };
          const arm = () => {
            clearTimer(idle);
            if ([recoverInitial, attempt === 0].every(Boolean)) idle = setTimer(() => transport.abort(
              new DOMException("Reader initial response stalled", "TimeoutError")
            ), initialIdleMs);
          };
          /** @template T @param {PromiseLike<T>} promise @param {(value: T) => void} [onLate] @returns {Promise<T>} */
          const owned = (promise, onLate) => new Promise((resolve, reject) => {
            const signal = transport.signal;
            const aborted = () => reject(signal.reason);
            signal.addEventListener("abort", aborted, { once: true });
            if (signal.aborted) aborted();
            Promise.resolve(promise).then(value => {
              if (signal.aborted) onLate?.(value);
              else resolve(value);
            }, reject).finally(() => signal.removeEventListener("abort", aborted));
          });
          try {
            arm();
            const cacheOptions = /** @type {Array<{cache: RequestCache} | null>} */ ([null, { cache: "reload" }]);
            const cacheInit = /** @type {{cache: RequestCache} | null} */ (cacheOptions[Number(Boolean(attempt))]);
            const response = await owned(fetchImpl(url, { ...requestInit, ...cacheInit, signal: transport.signal }),
              response => response.body?.cancel(transport.signal.reason).catch(() => {}));
            let firstChunk = null;
            // Bounded metadata is unpublished until EOF, so a failed body can
            // be replaced in full without replaying any caller-visible bytes.
            if (bufferLimit !== null && hasSuccessfulBody(response)) {
              const buffer = createResponseBuffer(response, bufferLimit);
              sourceReader = response.body.getReader();
              while (true) {
                arm();
                const chunk = await owned(sourceReader.read());
                if (chunk.done) break;
                buffer.append(chunk.value);
              }
              controller.signal.throwIfAborted();
              sourceReader.releaseLock();
              sourceReader = null;
              const complete = buffer.finish();
              settle(record);
              return complete;
            }
            // Do not publish headers from a stalled attempt: a restart can then
            // replace the entire response without mixing versions or body bytes.
            if (recoverInitial && hasSuccessfulBody(response)) {
              sourceReader = response.body.getReader();
              arm();
              firstChunk = await owned(sourceReader.read());
            }
            clearTimer(idle);
            controller.signal.throwIfAborted();
            return wrapResponse(record, response, sourceReader, firstChunk);
          } catch (error) {
            discardAttempt(record, transport, sourceReader, error);
            if (!canRetryInitialFailure(recoverInitial, attempt, error)) throw error;
          }
        }
      }
      if (callerSignal) {
        const onAbort = () => abort(record, callerSignal.reason);
        callerSignal.addEventListener("abort", onAbort, { once: true });
        record.removeCallerAbort = () => callerSignal.removeEventListener("abort", onAbort);
      }
      record.timeout = setTimer(
        () => abort(record, new DOMException("Reader request timed out", "TimeoutError")),
        timeoutMs
      );
      active.add(record);
      record.promise = Promise.resolve()
        .then(open)
        .catch((error) => {
          settle(record);
          controller.signal.throwIfAborted();
          throw error;
        })
        .finally(() => {
          if (pending.get(key) === record) pending.delete(key);
        });
      pending.set(key, record);
      return responseForCaller(record);
    }

    function dispose() {
      if (disposed) return;
      disposed = true;
      for (const record of active) abort(record, new DOMException("Reader disposed", "AbortError"));
      pending.clear();
    }

    return Object.freeze({
      request,
      /** @param {RequestInfo | URL} url @param {number} timeoutMs @param {number} limit
       * @param {ReaderRequestInit} [requestInit] @returns {Promise<Response>} */
      requestBuffered(url, timeoutMs, limit, requestInit = {}) {
        if ([!Number.isSafeInteger(limit), limit < 0].some(Boolean)) return Promise.reject(new RangeError("Invalid response limit"));
        return request(url, timeoutMs, requestInit, limit);
      },
      dispose,
      get pendingCount() {
        return pending.size;
      },
      get activeCount() {
        return active.size;
      },
      get disposed() {
        return disposed;
      }
    });
  }

  root.VoiceOfMLReaderRequests = Object.freeze({ createReaderRequestManager });
})(typeof self !== "undefined" ? self : globalThis);
