(function (root) {
  "use strict";
  const LEGACY_API_ORIGIN = "https://voiceofml-search.hf.space";
  /** @param {unknown} value @returns {string} */
  function absoluteHttpOrigin(value) {
    if (typeof value !== "string" || !value.trim()) return "";
    try {
      const parsed = new URL(value);
      return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.origin : "";
    } catch (_) {
      const match = /^(https?):\/\/([^/?#@\s]+)(?:[/?#]|$)/i.exec(value.trim());
      if (!match) return "";
      const protocol = (match[1] || "").toLowerCase(), host = (match[2] || "").toLowerCase();
      return protocol && host ? protocol + "://" + host : "";
    }
  }
  /** @returns {string} */
  function apiOrigin() {
    const globalRoot = /** @type {{__VOICEOFML_API_ORIGIN__?: unknown}} */ (
      typeof globalThis === "undefined" ? root : globalThis
    );
    const override = absoluteHttpOrigin(globalRoot.__VOICEOFML_API_ORIGIN__);
    if (override) return override;
    if (typeof document !== "undefined" && document && typeof document.querySelector === "function") {
      try {
        const meta = /** @type {HTMLMetaElement | null} */ (document.querySelector('meta[name="voiceofml-api-origin"]'));
        const content = meta && (typeof meta.content === "string" ? meta.content : meta.getAttribute("content"));
        const metaOrigin = absoluteHttpOrigin(content);
        if (metaOrigin) return metaOrigin;
      } catch (_) {}
    }
    const locationValue = typeof location === "undefined" ? null : location;
    if (locationValue) {
      const protocol = typeof locationValue.protocol === "string" ? locationValue.protocol : "";
      if (protocol && protocol !== "http:" && protocol !== "https:") return LEGACY_API_ORIGIN;
      const href = typeof locationValue.href === "string" ? locationValue.href : "";
      const origin = absoluteHttpOrigin(href || locationValue.origin || "");
      if (origin) {
        let hostname = typeof locationValue.hostname === "string" ? locationValue.hostname : "";
        if (!hostname) {
          try { hostname = new URL(origin).hostname; } catch (_) {
            hostname = origin.replace(/^https?:\/\//i, "").split(/[/:?#]/)[0] || "";
          }
        }
        if (hostname === "localhost" || hostname === "127.0.0.1" || hostname.endsWith(".github.io"))
          return LEGACY_API_ORIGIN;
        return origin;
      }
    }
    return LEGACY_API_ORIGIN;
  }
  /** @param {string} path @returns {string} */
  function apiUrl(path) {
    if (/^https?:\/\//i.test(path)) return path;
    return apiOrigin() + path;
  }
  // Canonical resource inventory for runtime, warming, caching and static builds.
  /** @type {Record<string, {url: string, file: string, sha256: string, path?: string}>} */
  const vendors = {
    pdf: {
      url: "https://cdn.jsdelivr.net/npm/pdfjs-dist@6.5.438/build/pdf.min.mjs",
      file: "pdf.min.mjs",
      sha256: "3a88402882cfa3e7e72c2c9b5149f52f0f88baf1c5b62aa11a41abdbc2072440"
    },
    pdfWorker: {
      url: "https://cdn.jsdelivr.net/npm/pdfjs-dist@6.5.438/build/pdf.worker.min.mjs",
      file: "pdf.worker.min.mjs",
      sha256: "1e64c8240e54735ec5913b37acd5134747799cb8c6bb3777c70adbc01232d2aa"
    },
    pdfWorkerSource: {
      url: "https://cdn.jsdelivr.net/npm/pdfjs-dist@6.5.438/build/pdf.worker.mjs",
      file: "pdf.worker.mjs",
      sha256: "43710009ea26bfbcb615524946e46e3aaf8ad927514f5e465e8ff6d18044ffe9"
    },
    marked: {
      url: "https://cdn.jsdelivr.net/npm/marked@18.4.2/lib/marked.umd.js",
      file: "marked.min.js",
      sha256: "ea991c98719f156fce04f95081916679f274f1e5c54ae37f33df69daf162b70e"
    },
    purify: {
      url: "https://cdn.jsdelivr.net/npm/dompurify@3.5.1/dist/purify.min.js",
      file: "purify.min.js",
      sha256: "a13be6d8a4a810f42894a3112b219d642e403146100afee22d923a0ae9476d64"
    }
  };
  for (const vendor of Object.values(vendors)) {
    const dot = vendor.file.lastIndexOf(".");
    vendor.path =
      "vendor/" +
      vendor.file.slice(0, dot) +
      "." +
      vendor.sha256.slice(0, 12) +
      vendor.file.slice(dot);
    Object.freeze(vendor);
  }
  // Keep the upstream filenames together: Ruffle resolves its WASM binaries
  // relative to ruffle.js, not relative to the page.
  const ruffleArchive = Object.freeze({
    url: "https://registry.npmjs.org/@ruffle-rs/ruffle/-/ruffle-0.8.0.tgz",
    sha256: "33e36db218a69723bf9263ccaddcabf2a8cf59d4634e28fa89a60d6969357363",
    directory: "vendor/ruffle/release-33e36db218a6",
    files: Object.freeze([
      "ruffle.js", "ruffle_web_bg.QDRSAAAZ.wasm",
      "ruffle_web-wasm_mvp_bg.UMWKJ7EM.wasm", "LICENSE_APACHE", "LICENSE_MIT"
    ])
  });
  /** @param {string} base */
  const ruffleAssets = (base) => ruffleArchive.files.slice(0, 3).map(file => base + ruffleArchive.directory + "/" + file);
  const pdfArchive = Object.freeze({
    url: "https://registry.npmjs.org/pdfjs-dist/-/pdfjs-dist-6.5.438.tgz",
    sha256: "7461aefcd27c4ef0dd76f9ca5760f09466eb6b3f934432670c12132e7b3d6faa"
  });
  const readerComponentFiles = Object.freeze([
    "reader/ui/reader-document-styles.mjs",
    "reader/core/reader-shared-content.mjs", "reader/core/reader-diagnostics.mjs", "reader/core/reader-lifecycle.mjs", "reader/core/reader-source.mjs", "reader/ui/reader-ui.mjs",
    "reader/ui/reader-toc.mjs", "reader/search/reader-search-backends.mjs", "reader/pdf/reader-pdf-scheduler.mjs", "reader/ui/reader-navigation.mjs",
    "reader/ui/reader-progress.mjs", "reader/ui/reader-bookmarks.mjs", "reader/formats/reader-media-format.mjs",
    "reader/core/reader-document-loader.mjs", "reader/pdf/reader-pdf-page-window.mjs", "reader/pdf/reader-pdf-text-runtime.mjs",
    "reader/core/reader-bindings.mjs", "reader/formats/reader-html-format.mjs", "reader/pdf/reader-pdf-renderer.mjs", "reader/formats/reader-text-format.mjs",
    "reader/formats/reader-chapter-format.mjs", "reader/formats/reader-format-controller.mjs",
    "reader/pdf/reader-pdf-engine.mjs", "reader/pdf/reader-pdf-search.mjs"
  ]);
  const readerFiles = Object.freeze([
    "reader-resources.js",
    "reader/pdf/pdf-first-page-worker-adapter.mjs",
    "reader/pdf/pdf-worker-wrapper.mjs",
    "reader/search/reader-search-abort.mjs",
    "reader/search/reader-chapter-search-core.mjs",
    "reader/search/reader-chapter-search-proxy-url.mjs",
    "reader/search/reader-chapter-search-index.mjs",
    "reader/search/workers/reader-chapter-search-worker.mjs",
    "reader/search/reader-chapter-search.mjs",
    "reader/core/reader-contract.js",
    "reader/core/reader-store.js",
    "reader/core/reader-request-manager.js",
    "reader/formats/reader-chapter-repository.js",

    "reader/ui/reader-scroll-anchor.js",
    "reader/formats/reader-section-virtualizer.js",
    "reader/core/reader-runtime.js",
    "reader/formats/reader-format-adapters.js",
    "reader/core/reader-security.js",
    "reader/pdf/reader-djvu-engine-worker.mjs",
    "reader/pdf/reader-djvu-worker.mjs",
    "reader/pdf/reader-djvu-scheduler.mjs",
    "reader/pdf/reader-djvu-adapter.mjs",
    "reader/pdf/reader-djvu-range.mjs",
    "reader/pdf/reader-djvu-identity.mjs",
    "reader/pdf/reader-djvu-loader.mjs",
    "reader/pdf/reader-engine-preload.js",
    "reader/search/reader-search-controller.mjs",
    "reader/search/reader-dom-search.mjs",
    "reader/formats/reader-image-loader.mjs",
    "reader/pdf/reader-pdf-text.js",
    "reader/pdf/reader-v3.mjs",
    "reader/search/reader-pdf-book-validate.mjs",
    "reader/search/reader-pdf-hit-projection.mjs",
    "reader/search/reader-book-text.js",
    "reader/search/reader-pdf-book-url.mjs",
    "reader/search/reader-pdf-search-stream.mjs",
    "reader/search/reader-pdf-search-decode.mjs",
    "reader/search/reader-pdf-partition-shape.mjs",
    "reader/search/reader-pdf-partition-config.mjs",
    "reader/search/reader-pdf-partition-policy.mjs",
    "reader/search/reader-pdf-partition-page.mjs",
    "reader/search/reader-pdf-partition-requests.mjs",
    "reader/search/reader-pdf-book-compact.mjs",
    "reader/search/workers/reader-pdf-book-search-worker.mjs",
    "reader/search/reader-pdf-book-search.mjs",
    "reader/pdf/reader-pdf-range-cache.mjs",
    "reader/pdf/reader-pdf-range-hints.mjs",
    "reader/pdf/reader-pdf-network.mjs",
    "reader/pdf/reader-pdf-text-store.mjs",
    "tts-client.js",
    "reader.css",
    ...readerComponentFiles,
    "reader/ui/reader-speech.mjs",
    "reader/reader-components.mjs",
    "reader.js"
  ]);
  const lazyFiles = new Set([
    "tts-client.js",
    "reader/ui/reader-speech.mjs",
    ...readerComponentFiles,
    "reader/reader-components.mjs",
    "reader/pdf/reader-pdf-text-store.mjs",
    "reader/pdf/reader-djvu-engine-worker.mjs",
    "reader/pdf/reader-djvu-worker.mjs",
    "reader/pdf/reader-djvu-scheduler.mjs",
    "reader/pdf/reader-djvu-adapter.mjs",
    "reader/pdf/reader-djvu-loader.mjs",
    "reader/pdf/reader-djvu-identity.mjs",
    "reader/pdf/reader-djvu-range.mjs",
    "reader/search/reader-chapter-search-core.mjs",
    "reader/search/reader-chapter-search-proxy-url.mjs",
    "reader/search/reader-chapter-search-index.mjs",
    "reader/search/workers/reader-chapter-search-worker.mjs",
    "reader/search/reader-chapter-search.mjs",
    "reader/search/reader-pdf-book-url.mjs",
    "reader/search/reader-pdf-search-stream.mjs",
    "reader/search/reader-pdf-search-decode.mjs",
    "reader/search/reader-pdf-partition-shape.mjs",
    "reader/search/reader-pdf-partition-config.mjs",
    "reader/search/reader-pdf-partition-policy.mjs",
    "reader/search/reader-pdf-partition-page.mjs",
    "reader/search/reader-pdf-partition-requests.mjs",
    "reader/search/reader-pdf-book-compact.mjs",
    "reader/search/workers/reader-pdf-book-search-worker.mjs",
    "reader/search/reader-pdf-book-search.mjs",
    "reader/pdf/pdf-first-page-worker-adapter.mjs",
    "reader/pdf/pdf-worker-wrapper.mjs"
  ]);
  /** @param {string} name @param {string} base */
  const vendorUrl = (name, base) => {
    const vendor = vendors[name];
    if (!vendor) throw new Error(`Unknown Reader vendor: ${name}`);
    return base + vendor.path;
  };
  /** @param {string} base */
  const runtimePaths = (base) => readerFiles.map((file) => base + file);
  /** @param {string} base */
  const shellAssets = (base) =>
    ["reader.html", ...readerFiles.filter((file) => !lazyFiles.has(file))].map((file) => base + file);
  // Extracted unchanged from the checksum-pinned PDF.js archive above.
  /** @param {string} base */
  const pdfSupportAssets = (base) => [base + "vendor/wasm/qcms_bg.wasm"];
  // This is the decoder worker's exact SIMD probe. Warming must select the
  // same variant at runtime, never the architecture of the static build host.
  function djvuSupportsSIMD() {
    return typeof WebAssembly !== "undefined" && WebAssembly.validate(new Uint8Array([
      0,97,115,109,1,0,0,0,1,5,1,96,0,1,123,3,2,1,0,10,22,1,20,0,253,12,
      0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,11
    ]));
  }
  /** @param {string} base */
  const djvuSelectedAssets = (base) => {
    const offset = djvuSupportsSIMD() ? 2 : 0;
    // Only fetch bytes with the worker's fetch identity. Module preload maps
    // are document-owned; do not speculate on cross-worker glue reuse.
    return djvuDecoderAssets(base).slice(offset + 1, offset + 2);
  };
  // Downloaded into the static build from the public bucket; never committed.
  const djvuRelease = Object.freeze({
    url: "https://huggingface.co/buckets/vomebook/search-static/resolve/",
    directory: "vendor/djvu-rs-reader/release-0df58f4a5abf-0786239a8a67",
    files: Object.freeze({
      "scalar/djvu_rs.js": "402148001e7d5ad9336eef18ddc4665b60748552375ef03bfd1ee5e8d2adf65d",
      "scalar/djvu_rs_bg.wasm": "0df58f4a5abf6d47fe986c40f68e1a29c5190905606b45f11f5a50405dcd7846",
      "simd128/djvu_rs.js": "402148001e7d5ad9336eef18ddc4665b60748552375ef03bfd1ee5e8d2adf65d",
      "simd128/djvu_rs_bg.wasm": "0786239a8a671ded3a5e063602e9f2366727ece9949b6569e773d04ac2f6a2b7"
    })
  });
  /** @param {string} base */
  const djvuDecoderAssets = (base) => Object.keys(djvuRelease.files).map(file =>
    base + djvuRelease.directory + "/" + file);
  /** @param {string} extension @param {string} base @param {string} [workerWrapper] @returns {string[]} */
  function engineAssets(extension, base, workerWrapper = base + "reader/pdf/pdf-worker-wrapper.mjs") {
    if (extension === "pdf")
      return [
        vendorUrl("pdf", base),
        workerWrapper,
        vendorUrl("pdfWorker", base),
        ...pdfSupportAssets(base)
      ];
    if (["djvu", "djv"].includes(extension)) return djvuSelectedAssets(base);
    if (["md", "markdown"].includes(extension))
      return [vendorUrl("marked", base), vendorUrl("purify", base)];
    if (["html", "htm"].includes(extension)) return [vendorUrl("purify", base)];
    return [];
  }
  // Classic host modules in app composition order. Reader neither imports nor warms them.
  const searchHostFiles = Object.freeze([
      "search/reader-host/application/navigation.js",
      "search/reader-host/presentation/return-position.js", "search/reader-host/application/host.js",
      "search/positions/domain/policy.js", "search/positions/infrastructure/indexed-db.js", "search/positions/application/persistence.js", "search/positions/application/restoration.js",
      "search/positions/presentation/controls.js",
      "search/results/presentation/row.js", "search/results/application/interactions.js",
      "search/discovery/application/random.js",
      "search/shell/presentation/view.js", "search/shell/application/controller.js",
      "search/bootstrap/domain/initial-payload.js", "search/bootstrap/application/controller.js",
      "search/reader-assets/infrastructure/scheduling.js", "search/reader-assets/infrastructure/sidecar.js", "search/reader-assets/application/snapshot.js",
      "search/reader-assets/application/intent-warming.js",
      "search/results/virtual/domain/heights.js", "search/results/virtual/presentation/rows.js", "search/results/virtual/application/controller.js",
      "search/results/virtual/presentation/scrollbar.js",
      "search/routing/domain/route.js", "search/routing/application/router.js",
      "search/history/infrastructure/store.js",
      "search/history/application/controller.js",
      "search/ambient/application/quotation.js",
      "search/corpus/application/client.js",
      "search/results/snapshots/domain/copy-budget.js", "search/results/snapshots/application/store.js",
      "search/execution/domain/policy.js",
      "search/execution/application/controller.js",
      "search/execution/application/session.js",
      "search/downloads/application/controller.js",
      "search/downloads/application/batch.js",
      "search/downloads/presentation/queue.js",
      "search/results/presentation/size-format.js",
      "search/catalog/domain/record-path.js",
      "search/results/presentation/highlight.js",
      "search/requests/infrastructure/response-cache.js",
      "search/catalog/domain/file-types.js",
      "search/requests/domain/response-validation.js",
      "search/results/domain/result-identity.js",
      "search/input/domain/ownership.js",
      "search/input/application/controller.js",
      "search/requests/infrastructure/shared-transport.js",
      "search/requests/application/prefetch-controller.js",
      "search/requests/application/response-store.js",
      "search/catalog/domain/sidebar-payload.js",
      "search/catalog/application/client.js",
      "search/results/window/application/page-loader.js",
      "search/results/window/presentation/status.js",
      "search/results/domain/paging-policy.js",
      "search/results/application/paging-controller.js",
      "search/results/presentation/paging-status.js",
      "search/sidebar/domain/folder-selection.js",
      "search/results/virtual/domain/height-index.js",
      "search/shared/domain/stable-stringify.js",
      "search/positions/domain/view-key.js",
      "search/results/domain/recovery.js",
      "search/results/window/domain/page.js",
      "search/sidebar/presentation/markup.js",
      "search/sidebar/presentation/filter-list.js",
      "search/sidebar/presentation/folder-tree.js",
      "search/sidebar/application/filters.js",
      "search/sidebar/infrastructure/scroll.js",
      "search/sidebar/presentation/directory.js",
      "search/sidebar/application/directory.js",
      "search/app/core.js",
      "search/app/state.js",
      "search/app/routing.js",
      "search/app/reader.js",
      "search/app/corpus.js",
      "search/app/query.js",
      "search/app/execution.js",
      "search/app/snapshots.js",
      "search/app/positions.js",
      "search/app/results.js",
      "search/app/virtual-results.js",
      "search/app/status.js",
      "search/app/sidebar.js",
      "search/app/paging.js",
      "search/app/shell.js",
      "search/app/interactions.js",
  ]);
  /** @param {string} project */
  function buildFiles(project) {
    return [
      ...readerFiles,
      ...searchHostFiles,
      "style.css",
      ...(project === "github" ? ["search/worker/domain/text.js", "search/worker/domain/intersection.js", "search/index-worker.js"] : []),
      "app.js"
    ];
  }
  // Reader components ship inside reader.js. Speech loads independently and still
  // imports the text formatter, so that formatter also needs its own release URL.
  const bundleOnlyFiles = Object.freeze([...searchHostFiles, "reader/reader-components.mjs",
    ...readerComponentFiles.filter(file => file !== "reader/formats/reader-text-format.mjs")]);
  /** @param {string} project */
  function releaseFiles(project) {
    const bundled = new Set(bundleOnlyFiles);
    return buildFiles(project).filter(file => !bundled.has(file));
  }
  /** @param {string} filename */
  function bundleArguments(filename) {
    if (filename !== "reader.js") return [];
    const external = readerFiles.filter(file => !readerComponentFiles.includes(file) &&
      !["reader.js", "reader/reader-components.mjs"].includes(file) && /\.(?:js|mjs)$/.test(file));
    return ["--bundle", "--format=esm", "--external:/static/*", "--external:/search/static/*",
      ...external.map(file => "--external:./" + file)];
  }
  const resources = Object.freeze({
    vendors: Object.freeze(vendors),
    pdfArchive,
    ruffleArchive,
    ruffleAssets,
    readerFiles,
    readerComponentFiles,
    apiOrigin,
    apiUrl,
    vendorUrl,
    runtimePaths,
    shellAssets,
    pdfSupportAssets,
    djvuRelease,
    djvuDecoderAssets,
    djvuSupportsSIMD,
    djvuSelectedAssets,
    engineAssets,
    searchHostFiles,
    bundleOnlyFiles,
    buildFiles,
    releaseFiles,
    bundleArguments
  });
  if (typeof module !== "undefined" && module.exports) module.exports = resources;
  else root.VoiceOfMLReaderResources = resources;
})(typeof self !== "undefined" ? self : globalThis);
