const fs = require('fs')
const path = require('path')
const assert = require('assert')
const vm = require('vm')

const root = path.resolve(__dirname, '../../..')

// Runtime feature matrices must stay identical across contract and runtime.
const sandbox = { self: {} }
sandbox.self = sandbox
function loadExports(file, name) {
  vm.runInNewContext(fs.readFileSync(path.join(root, 'static', file), 'utf8'), sandbox)
  return sandbox[name]
}
const contractFeatures = loadExports('reader/core/reader-contract.js', 'VoiceOfMLReader').features
const runtimeMatrix = loadExports('reader/core/reader-runtime.js', 'VoiceOfMLReaderRuntime').FEATURE_MATRIX
assert.strictEqual(runtimeMatrix, contractFeatures)
for (const mode of Object.keys(contractFeatures)) {
  assert.strictEqual(JSON.stringify(runtimeMatrix[mode]), JSON.stringify(contractFeatures[mode]), mode)
}
assert.strictEqual(JSON.stringify(runtimeMatrix.unsupported),
  JSON.stringify({ toc: false, search: false, zoom: false, bookmarks: false, pagination: false, media: false }))

// Pure PDF priority helpers are evaluated directly without a browser shell.
const rendererSource = fs.readFileSync(path.join(root, 'static/reader/pdf/reader-pdf-renderer.mjs'), 'utf8')
const priorityMatch = rendererSource.match(
  /function pdfPageIntersectsViewport\([^)]*\) \{[\s\S]*?\n  \}(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*)+function normalizePdfPriority\([^)]*\) \{[\s\S]*?\n  \}/)
assert.ok(priorityMatch, 'PDF page priority functions')
const priorityContext = {
  readerContext: {
    viewport: { getBoundingClientRect: () => ({ top: 0, bottom: 100 }) },
    PDF_PREFETCH_MARGIN: 2400,
  },
}
vm.runInNewContext(priorityMatch[0], priorityContext)
for (const [top, bottom, expected] of [[10, 90, 3], [70, 160, 2], [110, 190, 1], [2600, 2800, 0]]) {
  assert.strictEqual(priorityContext.pdfPagePriority({ getBoundingClientRect: () => ({ top, bottom }) }), expected)
}
assert.strictEqual(priorityContext.normalizePdfPriority(true), 3)
assert.strictEqual(priorityContext.normalizePdfPriority(-1), 0)
assert.strictEqual(priorityContext.normalizePdfPriority(9), 3)

// Markdown front matter is stripped by the real helper before rendering.
const htmlSource = fs.readFileSync(path.join(root, 'static/reader/formats/reader-html-format.mjs'), 'utf8')
const frontMatterStart = htmlSource.indexOf('function stripMarkdownFrontMatter')
const frontMatterEnd = htmlSource.indexOf('\n}\n', frontMatterStart)
assert.ok(frontMatterStart >= 0 && frontMatterEnd > frontMatterStart, 'Markdown front matter helper')
const frontMatterContext = {}
vm.runInNewContext(
  htmlSource.slice(frontMatterStart, frontMatterEnd + 3) + ';this.stripMarkdownFrontMatter = stripMarkdownFrontMatter;',
  frontMatterContext
)
const stripFrontMatter = frontMatterContext.stripMarkdownFrontMatter
for (const [input, expected] of [
  ['---\ntitle: "标题"\nauthor: "作者"\nsection: "分类"\ndate: "日期"\nsource: "https://example.invalid"\nsource_path: "chinese/a.htm"\n---\n# 正文\n', '# 正文\n'],
  ['\uFEFF---\r\ntitle: "T"\r\n---\r\n正文', '正文'],
  ['---\ntitle: "T"\n---', ''],
  ['---\n\n---\n# Body', '---\n\n---\n# Body'],
  ['# Body\n---\n', '# Body\n---\n'],
  ['---\ntitle: "T"\n', '---\ntitle: "T"\n'],
]) assert.strictEqual(stripFrontMatter(input), expected)

// Evaluate the owning registry with identifiable loaders/renderers, so comments
// or dead dispatch functions cannot satisfy the format wiring contract.
const controllerSource = fs.readFileSync(path.join(root, 'static/reader/formats/reader-format-controller.mjs'), 'utf8')
  .replace(/^  /gm, '').replace(/\breaderContext\./g, '')
const registry = controllerSource.match(/function\s+registerReaderFormatAdapters\s*\(\)\s*\{[\s\S]*?\n\}/)
assert.ok(registry, 'format adapter registry')
const expected = {
  image: ['loadImageDocument', 'renderImageDocument'],
  text: ['loadTextDocument', 'renderTextDocument'],
  markdown: ['loadMarkdownDocument', 'renderMarkdownDocument'],
  html: ['loadHtmlDocument', 'renderHtml'],
  'epub-chapters': ['loadChapterManifestDocument', 'renderChapterManifest'],
  swf: ['loadSwfDocument', 'renderSwf'],
}
const registered = new Map(), calls = []
const registryContext = { extension: 'pdf', formatAdapters: { register: (mode, adapter) => registered.set(mode, adapter) } }
for (const name of [...new Set(Object.values(expected).flat()), 'loadPdfDocument', 'renderPdf', 'fetchReaderResponse',
  'renderPdfPages', 'renderImagePages', 'renderMedia', 'restoreFormat', 'disposeFormatResources']) {
  registryContext[name] = (...args) => calls.push([name, ...args])
}
vm.runInNewContext(registry[0] + '; registerReaderFormatAdapters();', registryContext)
assert.deepStrictEqual([...registered.keys()].sort(),
  [...Object.keys(expected), 'pdf', 'pdf-pages', 'image-pages', 'audio', 'video'].sort())
registered.get('pdf').open()
assert.deepStrictEqual(calls.splice(0), [['loadPdfDocument']], 'ordinary PDF uses PDF.js loader')
const preparedDocument = { pages: 2 }
registered.get('pdf').render(preparedDocument)
assert.deepStrictEqual(calls.splice(0), [['renderPdf', preparedDocument]], 'PDF render forwards the prepared document')
for (const [mode, [open, render]] of Object.entries(expected)) {
  assert.strictEqual(registered.get(mode).open, registryContext[open], mode + ' loader')
  registered.get(mode).render(preparedDocument)
  assert.deepStrictEqual(calls.splice(0), [[render, preparedDocument]], mode + ' renderer forwards the prepared document')
}
for (const mode of ['pdf-pages', 'image-pages']) {
  registered.get(mode).open()
  assert.deepStrictEqual(calls.splice(0), [['fetchReaderResponse']])
}
registered.get('pdf-pages').render(preparedDocument)
assert.deepStrictEqual(calls.splice(0), [['renderPdfPages', preparedDocument]])
registered.get('image-pages').render(preparedDocument)
assert.deepStrictEqual(calls.splice(0), [['renderImagePages', preparedDocument]])
for (const mode of ['audio', 'video']) {
  assert.strictEqual(registered.get(mode).open(), null, mode + ' has no separate preparation')
  registered.get(mode).render()
  assert.deepStrictEqual(calls.splice(0), [['renderMedia', mode]])
}
for (const [mode, adapter] of registered) {
  const entry = { page: 2 }
  adapter.restore(entry, 17)
  adapter.dispose()
  assert.deepStrictEqual(calls.splice(0), [['restoreFormat', mode, entry, 17], ['disposeFormatResources', mode]])
}
assert.ok(registered.has('pdf'), 'PDF adapter remains registered')
console.log('reader architecture contracts passed')
