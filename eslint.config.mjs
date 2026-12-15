import globals from "globals";
import js from "@eslint/js";

// Project JS includes classic-script globals, ES modules, workers and Node
// tools. Model those environments separately; never lint vendored sources.

const rules = Object.fromEntries([
  "no-undef", "no-unreachable", "no-constant-binary-expression", "no-duplicate-case",
  "no-dupe-args", "no-dupe-keys", "no-unsafe-finally", "no-self-assign",
  "no-unexpected-multiline", "use-isnan", "valid-typeof"
].map(name => [name, "error"]));

export default [
  // ESLint's global ignore also prevents parsing third-party minified files.
  { ignores: ["**/vendor/**", "**/node_modules/**"] },
  {
    files: ["static/**/*.{js,mjs}"],
    languageOptions: {
      ecmaVersion: "latest",
      globals: { ...globals.browser, ...globals.serviceworker, ...globals.worker,
        module: "readonly", require: "readonly",
        ...Object.fromEntries(["VoiceOfMLReaderSecurity", "VoiceOfMLReader", "VoiceOfMLReaderResources",
          "VoiceOfMLSearchHeightIndex", "VoiceOfMLVirtualHeights", "VoiceOfMLVirtualRows", "VoiceOfMLVirtualResults", "VoiceOfMLReaderAssets", "VoiceOfMLReaderAssetScheduling", "VoiceOfMLReaderAssetTransport", "VoiceOfMLInitialPayload", "VoiceOfMLSearchBootstrap", "VoiceOfMLRoute", "VoiceOfMLRouter", "VoiceOfMLShell", "VoiceOfMLShellView", "VoiceOfMLReaderStore", "VoiceOfMLReaderChapters", "VoiceOfMLReaderVirtual", "VoiceOfMLReaderNavigation", "VoiceOfMLReaderHost", "VoiceOfMLReaderReturn",
          "VoiceOfMLDownloadController", "VoiceOfMLDownloadBatch", "VoiceOfMLDownloadQueue", "VoiceOfMLSearchSession", "VoiceOfMLPositionPolicy", "VoiceOfMLPositionStorage", "VoiceOfMLSearchPositions", "VoiceOfMLPositionRestoration", "VoiceOfMLResultRows", "VoiceOfMLResultInteractions", "VoiceOfMLRandomDiscovery", "VoiceOfMLSearchHistoryStore", "VoiceOfMLSearchHistory", "VoiceOfMLQuotation", "VoiceOfMLCorpusClient", "VoiceOfMLSnapshotPolicy", "VoiceOfMLResultSnapshots", "VoiceOfMLSearchWindowPage", "VoiceOfMLReaderRequests", "VoiceOfMLReaderRuntime",
          "VoiceOfMLReaderAdapters", "VoiceOfMLReaderScroll", "VoiceOfMLSearchSidebarRender", "DOMPurify", "marked"]
          .map(name => [name, "readonly"])) }
    },
    rules: { ...js.configs.recommended.rules, ...rules,
      // Classic hosts/tests intentionally expose globals; security filters use
      // control-character regexes. These noisy rules are not zero-baselined yet.
      "no-unused-vars": "off", "no-useless-assignment": "off", "no-control-regex": "off",
      "no-useless-escape": "off", "preserve-caught-error": "off", "no-ex-assign": "off",
      "no-empty": ["error", { allowEmptyCatch: true }],
      "no-constant-condition": ["error", { checkLoops: false }]
    }
  },
  { files: ["static/**/*.js"], languageOptions: { sourceType: "script" } },
  {
    // TypeScript leaves classic script globals unchecked for unused bindings.
    files: ["static/search/index-worker.js", "static/search/worker/domain/{text,intersection}.js"],
    rules: { "no-unused-vars": ["error", { vars: "all", args: "all", caughtErrors: "all" }] }
  },
  { files: ["static/search/results/domain/result-identity.js"], languageOptions: { globals: { buildRecordRelativePath: "readonly" } } },
  { files: ["static/search/catalog/application/client.js"], languageOptions: { globals: { BoundedResponseCache: "readonly", VoiceOfMLCatalogSidebarPayload: "readonly" } } },
  { files: ["static/search/requests/application/response-store.js"], languageOptions: { globals: { BoundedResponseCache: "readonly" } } },
  { files: ["static/app.js"], languageOptions: { globals: {
    bytesToDisplay: "readonly", fmtSizeUrl: "readonly", parseSizeStr: "readonly", formatSize: "readonly",
    buildRecordRelativePath: "readonly", encodeRecordPath: "readonly",
    VoiceOfMLReaderIntentWarming: "readonly", VoiceOfMLSearchPositionControls: "readonly", VoiceOfMLSearchScrollbar: "readonly",
    escapeHTML: "readonly", getHighlightRegex: "readonly", highlightText: "readonly", BoundedResponseCache: "readonly", VoiceOfMLSearchFileTypes: "readonly", VoiceOfMLSearchValidation: "readonly", VoiceOfMLSearchIdentity: "readonly",
    VoiceOfMLSidebarFilterList: "readonly", VoiceOfMLSidebarFolderTree: "readonly", VoiceOfMLSidebarFilters: "readonly", VoiceOfMLSidebarScroll: "readonly", VoiceOfMLSidebarDirectoryView: "readonly", VoiceOfMLSidebarDirectory: "readonly", VoiceOfMLSearchFolderSelection: "readonly", VoiceOfMLSearchHeightIndex: "readonly", VoiceOfMLSearchCanonical: "readonly", VoiceOfMLSearchViewKey: "readonly", VoiceOfMLSearchRecovery: "readonly", VoiceOfMLSearchWindowPage: "readonly", VoiceOfMLSearchSidebarRender: "readonly", VoiceOfMLSearchInput: "readonly", VoiceOfMLSearchInputOwnership: "readonly", VoiceOfMLPagingPolicy: "readonly", VoiceOfMLPagingController: "readonly", VoiceOfMLPagingStatus: "readonly", VoiceOfMLSearchTransport: "readonly", VoiceOfMLSearchPrefetch: "readonly", VoiceOfMLSearchResponseStore: "readonly", VoiceOfMLCatalogClient: "readonly", VoiceOfMLSearchExecution: "readonly", VoiceOfMLSearchExecutionPolicy: "readonly", VoiceOfMLResultWindowLoader: "readonly", VoiceOfMLResultWindowStatus: "readonly"
  } } },
  { files: ["static/**/*.mjs", "static/**/reader.js", "static/**/reader-pdf-text.js", "static/**/reader-book-text.js"],
    languageOptions: { sourceType: "module" } },
  { files: ["static/**/tts-client.js"], languageOptions: { globals: { CCRDSpeechPlan: "readonly" } } },
  {
    files: ["{scripts,tests}/**/*.{js,mjs}"],
    languageOptions: { ecmaVersion: "latest", globals: { ...globals.node } },
    rules: { ...js.configs.recommended.rules, ...rules,
      "no-unused-vars": "off", "no-useless-assignment": "off", "no-control-regex": "off",
      "no-useless-escape": "off", "preserve-caught-error": "off", "no-ex-assign": "off",
      "no-regex-spaces": "off", "no-empty": ["error", { allowEmptyCatch: true }],
      "no-constant-condition": ["error", { checkLoops: false }]
    }
  },
  { files: ["{scripts,tests}/**/*.js"], languageOptions: { sourceType: "commonjs" } },
  { files: ["tests/reader/djvu/test_reader_djvu_only.mjs"], languageOptions: { globals: { VoiceOfMLReader: "readonly" } } },
  { files: ["tests/reader/djvu/test_reader_djvu_png.mjs"], languageOptions: { globals: { VoiceOfMLReaderSecurity: "readonly" } } },
  { files: ["tests/reader/images/test_reader_image_memory.mjs"], languageOptions: { globals: { window: "readonly" } } },
  { files: ["tests/reader/layout/test_reader_pdf_scroll_scheduling.mjs"], languageOptions: { globals: { document: "readonly" } } }
];
