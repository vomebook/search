import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createReaderFormatController } from "../../../static/reader/formats/reader-format-controller.mjs";
import { createReaderLifecycle } from "../../../static/reader/core/reader-lifecycle.mjs";
import { createReaderProgress } from "../../../static/reader/ui/reader-progress.mjs";

test("DjVu loader remains a separate module at the Pages runtime URL", async () => {
  const source = await readFile(new URL("../../../static/reader/formats/reader-format-controller.mjs", import.meta.url), "utf8");
  assert.match(source, /const loaderUrl = "\/search\/static\/reader\/pdf\/reader-djvu-loader\.mjs";/);
  assert.match(source, /import\(loaderUrl\)/);
  const loader = await readFile(new URL("../../../static/reader/pdf/reader-djvu-loader.mjs", import.meta.url), "utf8");
  assert.match(loader, /new URL\("\.\/reader-djvu-engine-worker\.mjs", import\.meta\.url\)/);
});

const savedReader = globalThis.VoiceOfMLReader;
afterEach(() => { globalThis.VoiceOfMLReader = savedReader; });

function fixture(metadata) {
  globalThis.VoiceOfMLReader = { capability: extension => ({ mode: extension }) };
  const context = {
    readerId: "id", sourceUrl: "", extension: "initial", cachedReaderData: metadata,
    setReaderStage() {}, assertReaderActive() {}, validSource: () => true,
    normalizeSourceUrl: url => url, readerContentUrl: url => url,
    readerRuntime: { negotiate: capability => capability, update() {} },
    pdfPrimarySource: () => false, applyReaderMetadata() {},
    localReaderData: null, resolvedReaderData: metadata,
    resolveReaderId: async () => { throw new Error("unexpected resolution"); }
  };
  return { context, controller: createReaderFormatController(context) };
}

const hostile = { toString() { throw new Error("unexpected coercion"); } };

test("resolution ignores non-string extensions and preserves the existing extension", async () => {
  for (const value of [null, hostile]) {
    const f = fixture({ url: "https://example.test/book", original_extension: value, extension: value });
    await f.controller.resolveReaderSource();
    assert.equal(f.context.extension, "initial");
    assert.equal(f.context.sourceUrl, "https://example.test/book");
  }
  const f = fixture({ url: "https://example.test/book", original_extension: hostile, extension: "PDF-PAGES" });
  await f.controller.resolveReaderSource();
  assert.equal(f.context.extension, "pdf-pages");
});

test("cached media metadata refreshes signed resolution and keeps cached fallback", async () => {
  const source = "https://example.test/audio.mp3";
  const image = "https://example.test/page.jpg";
  const fresh = { url: source, download: source, extension: "mp3",
    content_cdn: "https://us.aws.cdn.hf.co/signed/audio.mp3?Expires=9999999999" };
  const freshImage = { url: image, download: image, extension: "jpg",
    content_cdn: "https://us.aws.cdn.hf.co/signed/page.jpg?Expires=9999999999" };
  for (const [name, contextExtension, cached, result, resolves, expectedUrl] of [
    ["refresh", "audio", { url: source, extension: "mp3" }, fresh, 1, source],
    ["cached-extension", "", { url: source, original_extension: "MP4" }, fresh, 1, source],
    ["signed-cache", "mp3", { url: source, extension: "mp3", content_cdn: fresh.content_cdn }, fresh, 0, source],
    ["image-refresh", "jpg", { url: image, extension: "jpg" }, freshImage, 1, image],
    ["image-cached-extension", "", { url: image, original_extension: "JPG" }, freshImage, 1, image],
    ["image-signed-cache", "jpg", { url: image, extension: "jpg", content_cdn: freshImage.content_cdn }, freshImage, 0, image],
    ["image-pages-cache", "image-pages", { url: "https://example.test/manifest.json", extension: "image-pages" }, freshImage, 0, "https://example.test/manifest.json"],
    ["non-media-cache", "pdf", { url: "https://example.test/book.pdf", extension: "pdf" }, fresh, 0, "https://example.test/book.pdf"],
    ["fallback", "wav", { url: "https://example.test/cached.wav", extension: "wav" }, new Error("offline"), 1, "https://example.test/cached.wav"]
  ]) {
    const f = fixture(cached);
    f.context.extension = contextExtension;
    let calls = 0, applied;
    f.context.resolveReaderId = async () => { calls++; if (result instanceof Error) throw result; return result; };
    f.context.applyReaderMetadata = data => { applied = data; };
    await f.controller.resolveReaderSource();
    assert.equal(calls, resolves, name);
    assert.equal(f.context.sourceUrl, expectedUrl, name);
    if (name === "refresh") assert.equal(applied.content_cdn, fresh.content_cdn);
  }
});

test("uncached media resolution falls back to local metadata or reports the lookup error", async () => {
  for (const local of [null, { url: "https://example.test/local.wav" }]) {
    const f = fixture(null);
    f.context.extension = "wav";
    f.context.localReaderData = local;
    f.context.resolveReaderId = async () => { throw new Error("offline"); };
    if (local) {
      await f.controller.resolveReaderSource();
      assert.equal(f.context.sourceUrl, local.url);
    } else await assert.rejects(f.controller.resolveReaderSource(), /offline/);
  }
});

test("explicit PDF and page-manifest modes follow the resolved extension", async () => {
  const url = "https://example.test/api/reader-bucket-resource?path=objects%2Fpage-manifest.json";
  for (const [extension, mode] of [["PDF-PAGES", "pdf-pages"], ["PDF", "pdf"], ["IMAGE-PAGES", "image-pages"]]) {
    const f = fixture({ url, extension });
    await f.controller.resolveReaderSource();
    assert.equal(f.context.sourceUrl, url);
    assert.equal(f.context.extension, mode);
    assert.equal(f.context.capability.mode, mode);
  }
});

test("resolution keeps the resolved source and lowercases string extensions", async () => {
  const f = fixture({ url: "https://example.test/book.djvu", download: "https://example.test/book.djvu",
    original_extension: ".DjVu", extension: "DjVu" });
  await f.controller.resolveReaderSource();
  assert.equal(f.context.sourceUrl, "https://example.test/book.djvu");
  assert.equal(f.context.extension, "djvu");
});

test("classification is narrowed at the fail boundary without coercion", async () => {
  for (const mode of ["text", "epub-chapters"]) {
    for (const value of ["READER_RESTORE", undefined, 42, Symbol("code"), hostile]) {
      const f = fixture({});
      let calls = 0, failure;
      const error = new Error("failure");
      Object.assign(f.context, {
        readerId: "", sourceUrl: "https://example.test/book", downloadUrl: "https://example.test/book",
        capability: { mode }, readerRuntime: { currentGeneration: () => 0 },
        measurePdf: promise => promise, resolveReaderSource: async () => {}, syncCapabilityControls() {},
        downloadButton: {}, documentState: { title: "book" }, readerDownloadUrl: () => "download",
        formatAdapters: { activate() {}, active: { open: async () => { throw error; } } },
        readerResources: new Set(), loadReaderRestoration: async () => null, awaitReader: promise => promise,
        readerAbortController: new AbortController(),
        classifyReaderError: (received, fallback) => {
          calls++;
          assert.equal(received, error);
          assert.equal(fallback, "READER_PARSE");
          return value;
        },
        fail: (message, code) => { failure = [message, code]; }
      });
      globalThis.VoiceOfMLReader.ReaderMode = { UNSUPPORTED: "unsupported" };
      const savedError = console.error;
      try { console.error = () => {}; await f.controller.start(); } finally { console.error = savedError; }
      assert.equal(calls, 1);
      assert.deepEqual(failure, ["failure", typeof value === "string" ? value : "READER_PARSE"]);
    }
  }
});

test("dynamic lifecycle code remains uncoerced and is narrowed by the controller", async () => {
  const f = fixture({});
  let reads = 0, failure;
  const error = { message: "failure", get code() {
    reads++;
    return reads === 3 ? "READER_RESTORE" : reads === 4 ? 42 : "other";
  } };
  Object.assign(f.context, {
    readerId: "", sourceUrl: "https://example.test/book", downloadUrl: "https://example.test/book",
    capability: { mode: "text" }, readerRuntime: { currentGeneration: () => 0 },
    measurePdf: promise => promise, resolveReaderSource: async () => {}, syncCapabilityControls() {},
    downloadButton: {}, documentState: { title: "book" }, readerDownloadUrl: () => "download",
    formatAdapters: { activate() {}, active: { open: async () => { throw error; } } },
    readerResources: new Set(), loadReaderRestoration: async () => null, awaitReader: promise => promise,
    readerAbortController: new AbortController(),
    classifyReaderError: createReaderLifecycle({}).classifyReaderError,
    fail: (message, code) => { failure = [message, code]; }
  });
  globalThis.VoiceOfMLReader.ReaderMode = { UNSUPPORTED: "unsupported" };
  const savedError = console.error;
  try { console.error = () => {}; await f.controller.start(); } finally { console.error = savedError; }
  assert.equal(reads, 4);
  assert.deepEqual(failure, ["failure", "READER_PARSE"]);
});

test("early media placeholder is discarded unless its mode matches resolution", async () => {
  const oldWindow = globalThis.window;
  try {
    for (const [mode, keep] of [["audio", true], ["video", true], ["text", false]]) {
      const f = fixture({});
      const events = [];
      const entry = {mode, adopted: false, media: {
        pause: () => events.push("pause"), removeAttribute: name => events.push(["removeAttribute", name]), remove: () => events.push("remove")}};
      globalThis.window = {__VOICE_READER_EARLY_MEDIA__: entry};
      Object.assign(f.context, {
        readerId: "", sourceUrl: "https://example.test/book", downloadUrl: "https://example.test/book",
        capability: {mode}, readerRuntime: {currentGeneration: () => 0, negotiate: capability => capability, update() {}},
        measurePdf: promise => promise, resolveReaderSource: async () => {}, syncCapabilityControls() {},
        downloadButton: {}, documentState: {title: "book"}, readerDownloadUrl: () => "download",
        formatAdapters: {activate() {}, active: {open: async () => null, render: async () => {}}},
        readerResources: new Set(), loadReaderRestoration: async () => null, awaitReader: promise => promise,
        waitForReader: () => new Promise(() => {}), readerLifecycle: {disposed: false},
        readerAbortController: new AbortController(), applyReaderMetadata() {},
        classifyReaderError: () => "READER_PARSE", fail() {}, setReaderPhase: () => true,
        syncHeadingLocation() {}, schedulePdfBookSearchPrefetch() {}, updateProgressTools() {},
        fullSearchInput: {value: ""}, scheduleSave() {}, updateDocumentState() {}
      });
      globalThis.VoiceOfMLReader = {capability: extension => ({mode: extension}), ReaderMode: {UNSUPPORTED: "unsupported"}};
      await f.controller.start();
      assert.equal(entry.adopted, !keep, mode);
      assert.equal(globalThis.window.__VOICE_READER_EARLY_MEDIA__ === undefined, !keep, mode);
      assert.deepEqual(events, keep ? [] : ["pause", ["removeAttribute", "src"], "remove"], mode);
    }
  } finally {
    if (oldWindow === undefined) delete globalThis.window; else globalThis.window = oldWindow;
  }
});

test("image fallback only accepts a string original extension", async () => {
  for (const [original, shouldRender, mode, sameSource] of [[null, false, "image-pages", false], [hostile, false, "image-pages", false], ["JpG", true, "image-pages", false], ["jpg", true, "image", false], ["jpg", false, "image", true], ["tiff", false, "image", false]]) {
    const f = fixture({ url: "https://example.test/pages" });
    const error = new Error("page loading failed");
    let rendered = false, failure, applied = false;
    const saved = { page: 4, pageCount: 12, pageOffset: 300, id: 'bookmark' };
    Object.assign(f.context, {
      readerId: "", sourceUrl: sameSource ? "https://example.test/book.jpg" : "https://example.test/pages", downloadUrl: "https://example.test/book.jpg",
      capability: { mode }, resolvedReaderData: { original_extension: original },
      readerRuntime: { currentGeneration: () => 0, negotiate: capability => capability, update() {} },
      measurePdf: promise => promise, resolveReaderSource: async () => {}, syncCapabilityControls() {},
      downloadButton: {}, documentState: { title: "book" }, readerDownloadUrl: () => "download",
      formatAdapters: { active: { open: async () => { throw error; } }, activate() {}, dispose() {} },
      readerResources: new Set(), loadReaderRestoration: async () => saved, awaitReader: promise => promise,
      waitForReader: () => new Promise(() => {}),
      content: { replaceChildren() {} }, updateDocumentState(patch) { Object.assign(this.documentState, patch); },
      loadImageDocument: async () => "image", renderImageDocument: async () => { rendered = true; },
      markReaderContentReady() {},
      applyInitialRestoration: async entry => { assert.equal(entry, saved); applied = true; },
      setReaderPhase: () => true, syncHeadingLocation() {}, schedulePdfBookSearchPrefetch() {}, updateProgressTools() {},
      fullSearchInput: { value: '' }, scheduleSave() {}, readerLifecycle: { disposed: false },
      readerAbortController: new AbortController(), classifyReaderError: () => "parse",
      fail: message => { failure = message; }
    });
    globalThis.VoiceOfMLReader.ReaderMode = { UNSUPPORTED: "unsupported" };
    const savedError = console.error;
    try {
      console.error = () => {};
      await f.controller.start();
    } finally { console.error = savedError; }
    assert.equal(rendered, shouldRender);
    assert.equal(failure, shouldRender ? undefined : error.message);
    if (shouldRender) {
      assert.equal(f.context.extension, "jpg");
      assert.equal(applied, mode !== 'image-pages');
      assert.equal(f.context.documentState.restorationReady, mode !== 'image-pages');
      if (mode === 'image-pages') {
        const { captureProgressEntry } = createReaderProgress(f.context);
        assert.equal(captureProgressEntry(), undefined, 'Back cannot post incompatible original-image progress');
        assert.equal(captureProgressEntry(new Event('pagehide')), undefined, 'pagehide cannot save it either');
      }
    }
  }
});
