import { createHash } from "node:crypto";
import { existsSync, readdirSync, renameSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, extname, join, relative } from "node:path";
import { createRequire } from "node:module";
import { stripBundledScripts } from "./compose_app.mjs";
const resources = createRequire(import.meta.url)(join(process.cwd(), "static/reader-resources.js"));

const root = process.env.STATIC_OUTPUT_DIR || "_site";
const replacements = new Map();
const bundleOnlyFiles = new Set(resources.bundleOnlyFiles);
const currentVendorAssets = new Set(Object.values(resources.vendors).map(vendor => "/search/static/" + vendor.path));
function stampSearchDataGeneration(content) {
  const marker = /<meta name="search-data-generation" content="development">/g;
  const occurrences = content.match(marker) || [];
  if (!occurrences.length) return content;
  if (occurrences.length !== 1) throw new Error("Duplicate search data generation marker");
  let generation = process.env.STATIC_SEARCH_DATA_GENERATION || "";
  if (!generation) {
    const manifest = join(root, "data/generation-manifest.json");
    if (existsSync(manifest)) {
      try {
        const value = JSON.parse(readFileSync(manifest, "utf8"));
        if (value && typeof value.generation === "string") generation = value.generation;
      } catch (_) {}
    }
  }
  if (!/^[a-f0-9]{64}$/.test(generation)) throw new Error("Missing verified search data generation");
  return content.replace(marker, `<meta name="search-data-generation" content="${generation}">`);
}
const rewrite = (text, filename) => {
  text = text.replace(/(["'])(\.\.?\/[^"'\s]+)\1/g, (match, quote, url) => {
    const target = join(dirname(filename), url);
    const versioned = replacements.get(`static/${target}`);
    if (!versioned) return match;
    let pinned = relative(dirname(filename), versioned.slice("static/".length));
    if (!pinned.startsWith(".")) pinned = "./" + pinned;
    return quote + pinned + quote;
  });
  text = text.replace(/VoiceOfMLReaderResources\.engineAssets\(([\w$]+),\s*"(\/search\/static\/)"\)/g,
    // DjVu selection belongs to the browser, never the build host. Its vendor
    // URLs are release-pinned; the other formats still need graph hash rewrites.
    (_, extension, base) => `(["djvu","djv"].includes(${extension})?VoiceOfMLReaderResources.djvuSelectedAssets(${JSON.stringify(base)}):` + JSON.stringify(Object.fromEntries(["pdf", "md", "markdown", "html", "htm"].map(ext => [ext, resources.engineAssets(ext, base)]))) + `[${extension}]||[])`);
  text = text.replace(/VoiceOfMLReaderResources\.(shellAssets|runtimePaths)\("(\/search\/static\/)"\)/g,
    (_, method, base) => JSON.stringify(resources[method](base).filter(url => !bundleOnlyFiles.has(url.slice(base.length)))));
  for (const [original, versioned] of replacements) text = text.split(original).join(versioned);
  return text;
};
// Dependencies precede their consumers so a build pins the entire app/Worker
// pair and Reader module graph. Publish only the current content-addressed files.
for (const filename of resources.releaseFiles("github")) {
  const source = join(root, "static", filename);
  const content = rewrite(readFileSync(source, "utf8"), filename);
  for (const match of content.matchAll(/(?:\/(?:search\/)?static\/|\.\/)vendor\/([A-Za-z0-9._-]+\.[0-9a-f]{12}\.(?:js|mjs|css))/g))
    currentVendorAssets.add("/search/static/vendor/" + match[1]);
  writeFileSync(source, content);
  const hash = createHash("sha256").update(content).digest("hex").slice(0, 12);
  const extension = extname(filename);
  const versioned = `${filename.slice(0, -extension.length)}.${hash}${extension}`;
  renameSync(source, join(root, "static", versioned));
  replacements.set(`static/${filename}`, `static/${versioned}`);
  replacements.set(`./${filename}`, `./${versioned}`);
}
for (const filename of ["index.html", "static/reader.html", "sw.js"]) {
  const target = join(root, filename);
  let content = readFileSync(target, "utf8");
  if (filename === "index.html") content = stripBundledScripts(content);
  content = rewrite(content, filename === "static/reader.html" ? "reader.html" : filename);
  if (filename === "index.html") content = stampSearchDataGeneration(content);
  if (filename === "sw.js") {
    content = content.replace(/CURRENT_HASHED_ASSETS\s*=\s*\[\]/,
      "CURRENT_HASHED_ASSETS=" + JSON.stringify([...replacements.values()].filter(url => url.startsWith("static/")).map(url => "/search/" + url).concat([...currentVendorAssets], resources.djvuDecoderAssets("/search/static/"), resources.ruffleAssets("/search/static/"))));
    for (const [constant, shell] of [["READER_SHELL_INTEGRITY", "static/reader.html"], ["SEARCH_SHELL_INTEGRITY", "index.html"]]) {
      const marker = new RegExp(`\\b${constant}\\s*=\\s*(["'])development\\1`, "g");
      if ([...content.matchAll(marker)].length !== 1) throw new Error(`Missing or duplicate ${constant} marker`);
      const digest = createHash("sha256").update(readFileSync(join(root, shell))).digest("base64");
      content = content.replace(marker, `${constant}="sha256-${digest}"`);
    }
    const integrity = path => "sha256-" + createHash("sha256").update(readFileSync(join(root, path))).digest("base64");
    if (existsSync(join(root, "data/search_data.json.gz"))) {
      content = content.replace(/\bCORPUS_INTEGRITY\s*=\s*"development"/,
        `CORPUS_INTEGRITY=${JSON.stringify(integrity("data/search_data.json.gz"))}`);
    }
    const pdfSupport = Object.fromEntries(["cmaps", "standard_fonts", "wasm"].flatMap(dir => {
      const parent = `static/vendor/${dir}`;
      return !existsSync(join(root, parent)) ? [] : readdirSync(join(root, parent), { withFileTypes: true })
        .filter(entry => entry.isFile()).map(({ name }) => `${parent}/${name}`).sort()
        .map(path => [`/search/${path}`, integrity(path)]);
    }));
    content = content.replace(/\bPDF_SUPPORT_INTEGRITY\s*=\s*\{\}/,
      `PDF_SUPPORT_INTEGRITY=${JSON.stringify(pdfSupport)}`);
  }
  writeFileSync(target, content);
}

function stampCacheVersion(outputDir, readerShell) {
  // Hash the rewritten graph and shells, with the version still a fixed marker
  // (including the resulting digest itself would make the hash self-referential).
  const workerPath = join(outputDir, "sw.js");
  const worker = readFileSync(workerPath, "utf8");
  const versionMarker = /\bCACHE_VERSION\s*=\s*(["'])development\1/g;
  if ([...worker.matchAll(versionMarker)].length !== 1) {
    throw new Error("sw.js must contain exactly one CACHE_VERSION = 'development' marker");
  }
  const cacheHash = createHash("sha256");
  function hashFile(filename) {
    const content = readFileSync(join(outputDir, filename));
    cacheHash.update(JSON.stringify([filename, content.length]) + "\n").update(content);
  }
  function hashIcons(directory) {
    if (!existsSync(join(outputDir, directory))) return;
    for (const entry of readdirSync(join(outputDir, directory), { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
      const filename = directory + "/" + entry.name;
      if (entry.isDirectory()) hashIcons(filename);
      else if (entry.isFile()) hashFile(filename);
    }
  }

  for (const filename of ["sw.js", "index.html", readerShell]) hashFile(filename);
  // Bootstrap data and icons are not content-addressed. Only use build output.
  for (const filename of ["manifest.json", "data/generation-manifest.json", "data/reader_assets.json.gz",
    "data/initial/manifest.json", "data/initial/global.json", "data/sidebar/manifest.json", "data/sidebar/global.json"]) {
    if (existsSync(join(outputDir, filename))) hashFile(filename);
  }
  hashIcons("icons");
  writeFileSync(workerPath, worker.replace(versionMarker, "CACHE_VERSION=" + JSON.stringify(cacheHash.digest("hex"))));
}

stampCacheVersion(root, "static/reader.html");
