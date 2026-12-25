import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import { isDeepStrictEqual } from "node:util";
import { pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const loadResources = root => require(path.join(root, "static/reader-resources.js"));
const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

const args = Object.fromEntries(
  process.argv
    .slice(2)
    .reduce(
      (items, value, index, all) =>
        value.startsWith("--")
          ? [...items, [value.slice(2), !all[index + 1] || all[index + 1].startsWith("--") ? true : all[index + 1]]]
          : items,
      []
    )
);
// The manual cross gate loads both inventories from the supplied roots, not cwd.
const resources = isMain && args.cross ? undefined : loadResources(process.cwd());
const sourceFiles = inventory => ["reader.html", ...inventory.readerFiles];
const sourceRequired = resources ? sourceFiles(resources) : [];
const required = sourceRequired;
const bundleOnly = new Set(resources?.bundleOnlyFiles);
// Source smoke assertions, not a substitute for runtime behavior tests.
const behavioral = [
  /\bVoiceOfMLReaderRuntime\s*\.\s*createReaderRuntime\s*\(/,
  /\bVoiceOfMLReaderAdapters\s*\.\s*createAdapterRegistry\s*\(/,
  /\bformatAdapters\s*\.\s*register\s*\(\s*mode\s*,/,
  /\bformatAdapters\s*\.\s*activate\s*\(\s*capability\s*\.\s*mode\s*\)/,
  /\bdisableStream\s*:\s*(?:true|false)\b/,
  /\bnextReaderGeneration\s*\(\s*["']navigation["']\s*\)/
];
const hash = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function staticRoot(root, artifact) {
  if (!artifact) return path.join(root, "static");
  return fs.existsSync(path.join(artifact, "static")) ? path.join(artifact, "static") : artifact;
}

function checkBehavior(root, inventory = resources) {
  const files = sourceFiles(inventory);
  const reader = ["reader.js", ...inventory.readerComponentFiles].map(file =>
    fs.readFileSync(path.join(root, "static", file), "utf8")).join("\n").replace(/\breaderContext\./g, "");
  for (const [, dependency] of reader.matchAll(/(?:\/static\/)([^"'\s]+\.(?:js|mjs))/g)) {
    assert(
      files.includes(dependency),
      `Reader dependency missing from inventory: ${dependency}`
    );
  }
  for (const marker of behavioral) {
    assert(marker.test(reader), `missing Reader source behavior in ${root}: ${marker}`);
  }
}

export function checkRuffleAssets(output) {
  const expected = {
    "ruffle.js": "3abfdeee9373e3ad654973d31cbb255d75dfdcbf44124d5d9882f026d99bc8b7",
    "ruffle_web_bg.QDRSAAAZ.wasm": "ab23c8d226603425f4f4b620aa035c64df46dba9e8149e7e33ef54e0a25547cb",
    "ruffle_web-wasm_mvp_bg.UMWKJ7EM.wasm": "070f9859d2ebe421388cc437ccf950fe98c344850ba91faf340730a00e14df44",
    "LICENSE_APACHE": "62c7a1e35f56406896d7aa7ca52d0cc0d272ac022b5d2796e7d6905db8a3636a",
    "LICENSE_MIT": "4de9338a7879c68e911742a7d691f0797ff1ef8d8a6fb978b0c711e258fe959c"
  };
  assert(JSON.stringify(Object.keys(expected)) === JSON.stringify(resources.ruffleArchive.files), "Ruffle inventory mismatch");
  for (const [file, digest] of Object.entries(expected)) {
    const target = path.join(output, resources.ruffleArchive.directory, file);
    assert(fs.existsSync(target) && fs.statSync(target).isFile() && hash(target) === digest,
      `Ruffle asset missing or integrity mismatch: ${target}`);
  }
}

function checkDjvuAssets(output) {
  const release = resources.djvuRelease;
  for (const [file, digest] of Object.entries(release.files))
    assert(hash(path.join(output, release.directory, file)) === digest,
      `DjVu decoder integrity mismatch: ${release.directory}/${file}`);
  const metadata = {
    "LICENSE.txt": "9b634d974fb7ccacccc877fa6b36016eb48884b09732485d7ad92b6294699163",
    "THIRD_PARTY_NOTICES-v1.0.0-rc.3.txt": "0c39a078075183d9a5706cc0cb7d0849658eaa1d37f961d4578c7f45aef968bd",
    "release-c8bf09e52729-dd9b02611c46/scalar/djvu_rs.d.ts": "e018b660bc21d4570d349d8616d21593295a71294042e953fb5ea01ff5dd0c45",
    "release-c8bf09e52729-dd9b02611c46/scalar/djvu_rs_bg.wasm.d.ts": "d6e009de429e1fac0f354d51d16e8380d19478318af452abbd6b24f7a0616c49",
    "release-c8bf09e52729-dd9b02611c46/simd128/djvu_rs.d.ts": "e018b660bc21d4570d349d8616d21593295a71294042e953fb5ea01ff5dd0c45",
    "release-c8bf09e52729-dd9b02611c46/simd128/djvu_rs_bg.wasm.d.ts": "d6e009de429e1fac0f354d51d16e8380d19478318af452abbd6b24f7a0616c49"
  };
  for (const [file, digest] of Object.entries(metadata))
    assert(hash(path.join(output, "vendor/djvu-rs-reader", file)) === digest,
      `DjVu metadata integrity mismatch: ${file}`);
  const noticePath = path.join(output, "vendor/djvu-rs-reader/NOTICE.txt");
  assert(fs.statSync(noticePath).isFile(), "missing DjVu decoder notice");
  const notice = fs.readFileSync(noticePath, "utf8");
  for (const marker of ["djvu-rs 1.0.0-rc.3", "729069df443749be408571294273bcb629163e2e",
    "range-source-v1.0.0-rc.3-large-pages-1g-r2.zip", "THIRD_PARTY_NOTICES-v1.0.0-rc.3.txt",
    "d34a187b4a5908ffd09727278cadb25a3185b61b8ad272cb77a830552757daee",
    ...Object.values(release.files)])
    assert(notice.includes(marker), `DjVu decoder notice missing marker: ${marker}`);
}

function checkVendorAssets(output) {
  for (const vendor of Object.values(resources.vendors)) {
    assert(
      hash(path.join(output, vendor.path)) === vendor.sha256,
      `vendor integrity mismatch: ${vendor.path}`
    );
  }
}

function initialAssetFiles(output, hashed, project) {
  return new Set([...required, "app.js"].filter(file => !hashed || !bundleOnly.has(file))
    .map(file => hashed ? currentAsset(output, file, project) : file));
}

function checkAssetReference(output, file, url, hashed, files, project) {
  const ref = url.split(/[?#]/)[0];
  if (!ref.startsWith("/") && !/\.(?:js|mjs|css|html)$/.test(ref)) return;
  const relative = ref.startsWith("/")
    ? ref.replace(/^\/(?:search\/)?static\//, "")
    : path.join(path.dirname(file), ref);
  const resolved = path.resolve(output, relative);
  assert(
    resolved.startsWith(`${path.resolve(output)}${path.sep}`),
    `invalid Reader asset: ${url}`
  );
  assert(fs.existsSync(resolved), `unresolved Reader reference in ${file}: ${url}`);
  if (ref.endsWith("/")) {
    assert(
      fs.statSync(resolved).isDirectory() && fs.readdirSync(resolved).length > 0,
      `empty or invalid Reader asset directory: ${url}`
    );
    return;
  }
  if (hashed && resources.buildFiles(project).includes(relative)) {
    throw new Error(`unversioned build dependency in ${file}: ${url}`);
  }
  files.add(relative);
}

function checkAssetFile(output, file, hashed, files, project) {
  const target = path.join(output, file);
  assert(fs.existsSync(target) && fs.statSync(target).isFile(), `missing Reader asset: ${file}`);
  const shortHash = path.basename(file).match(/\.([0-9a-f]{12})\.(?:js|mjs|css)$/)?.[1];
  if (shortHash) {
    assert(hash(target).startsWith(shortHash), `Reader asset hash mismatch: ${file}`);
  }
  // Vendor internals may contain optional paths; inspect our references to them only.
  if (file.split(path.sep).includes("vendor")) return;
  const content = fs.readFileSync(target, "utf8");
  const refs = content.matchAll(/(["'])((?:\/(?:search\/)?static\/|\.\.?\/)[^"'\s]+)\1/g);
  for (const [, , url] of refs) checkAssetReference(output, file, url, hashed, files, project);
}

function checkVendorDirectories(output) {
  for (const directory of ["vendor/cmaps", "vendor/standard_fonts", "vendor/wasm"]) {
    const target = path.join(output, directory);
    assert(
      fs.existsSync(target) &&
        fs.statSync(target).isDirectory() &&
        fs.readdirSync(target).length > 0,
      `missing or empty Reader vendor directory: ${directory}`
    );
  }
}

function checkAssets(output, hashed = false, project) {
  checkRuffleAssets(output);
  checkDjvuAssets(output);
  checkVendorAssets(output);
  const files = initialAssetFiles(output, hashed, project);
  for (const file of files) checkAssetFile(output, file, hashed, files, project);
  checkVendorDirectories(output);
}

function currentAsset(output, filename, project) {
  if (!resources.buildFiles(project).includes(filename)) return filename;
  assert(!fs.existsSync(path.join(output, filename)), `obsolete asset alias: ${filename}`);
  const directory = path.dirname(filename), basename = path.basename(filename);
  const extension = path.extname(basename), stem = basename.slice(0, -extension.length);
  const matches = fs.readdirSync(path.join(output, directory)).filter(file => file.startsWith(stem + ".") &&
    file.endsWith(extension) && /^[0-9a-f]{12}$/.test(file.slice(stem.length + 1, -extension.length)));
  assert(matches.length === 1, `expected one current asset: ${filename}`);
  return path.join(directory, matches[0]);
}

// The app must warm the entire current Reader shell, not just have a valid
// content-addressed filename (even an empty file has a valid SHA-256).
export function assertReaderShellWarmed(app, project, current = file => file) {
  const staticBase = project === "github" ? "/search/static/" : "/static/";
  const shellAssets = resources.shellAssets(staticBase).map(url =>
    staticBase + current(url.slice(staticBase.length)).split(path.sep).join("/"));
  assert(app.includes(JSON.stringify(shellAssets)), "missing versioned Reader shell warming inventory");
}

function checkSourceFiles(source) {
  for (const file of sourceRequired) {
    const target = path.join(source, file);
    assert(
      fs.existsSync(target) && fs.statSync(target).isFile(),
      `missing source Reader file: ${file}`
    );
  }
}

function isPublishedBundleName(name, basename, stem, extension) {
  return name === basename || (name.startsWith(stem) && name.endsWith(extension) &&
    /^[0-9a-f]{12}$/.test(name.slice(stem.length, -extension.length)));
}

function checkBundledScriptsNotPublished(output) {
  for (const file of bundleOnly) {
    const target = path.join(output, file), directory = path.dirname(target);
    const extension = path.extname(target), stem = path.basename(target, extension) + ".";
    const basename = path.basename(target);
    assert(!fs.existsSync(directory) || !fs.readdirSync(directory).some(name =>
      isPublishedBundleName(name, basename, stem, extension)),
    `bundled script published separately: ${file}`);
  }
}

function checkReaderModulePreload(output, readerEntry, readerBundle, readerShell, staticBase) {
  const visibleShell = readerShell.replace(/<!--[\s\S]*?-->/g, "");
  const preload = [...visibleShell.matchAll(/<link\b[^>]*\brel=["']modulepreload["'][^>]*>/gi)].map(([tag]) => {
    assert(!/\bcrossorigin\b/i.test(tag), "Reader modulepreload must use the module's default credentials mode");
    return tag.match(/\bhref=(["'])([^"']+)\1/i)?.[2];
  });
  const expectedPreload = new Set([staticBase + readerEntry]);
  const visited = new Set([readerEntry]);
  const pending = [[readerEntry, readerBundle]];
  while (pending.length) {
    const [file, text] = pending.pop();
    for (const [, specifier] of text.matchAll(
      /\b(?:from|import)[ \t]*"((?:\.\.?\/|\/(?:search\/)?static\/)[^"\s]+\.(?:js|mjs))"/g)) {
      const target = new URL(specifier, "https://reader.invalid" + staticBase + file);
      assert(target.origin === "https://reader.invalid" && target.pathname.startsWith(staticBase),
        `Reader static import escaped the local static graph: ${specifier}`);
      const dependency = target.pathname.slice(staticBase.length);
      expectedPreload.add(staticBase + dependency);
      if (visited.has(dependency)) continue;
      visited.add(dependency);
      const dependencyPath = path.join(output, dependency);
      assert(fs.existsSync(dependencyPath), `missing Reader static dependency: ${dependency}`);
      pending.push([dependency, fs.readFileSync(dependencyPath, "utf8")]);
    }
  }
  assert(preload.length === expectedPreload.size &&
    new Set(preload).size === preload.length && preload.every(url => expectedPreload.has(url)),
    "Reader shell must preload exactly the hashed entry and all of its static imports");
}

function checkSearchShell(output, project, staticBase) {
  const shellPath = fs.existsSync(path.join(output, "index.html"))
    ? path.join(output, "index.html") : path.join(output, "../index.html");
  const shell = fs.readFileSync(shellPath, "utf8");
  const scripts = [...shell.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/g)].map(match => match[1]);
  assert(scripts.length === 1 && /\/app\.[0-9a-f]{12}\.js$/.test(scripts[0]),
    "search shell must load one hashed app bundle");
  const app = fs.readFileSync(path.join(output, currentAsset(output, "app.js", project)), "utf8");
  assertReaderShellWarmed(app, project, file => currentAsset(output, file, project));
  return app;
}

function verifyPrecachedModule(output, staticBase, precache, file, visited) {
  if (visited.has(file)) return;
  visited.add(file);
  assert(precache.includes(staticBase + file), `Reader boot module is not precached: ${file}`);
  const text = fs.readFileSync(path.join(output, file), "utf8");
  for (const [, dep] of text.matchAll(/\b(?:from|import)[ \t]*"((?:\.\.?\/|\/(?:search\/)?static\/)[^"\s]+\.(?:js|mjs))"/g)) {
    const target = new URL(dep, "https://reader.invalid" + staticBase + file);
    assert(target.origin === "https://reader.invalid" && target.pathname.startsWith(staticBase),
      `Reader boot dependency escaped the local static graph: ${dep}`);
    verifyPrecachedModule(output, staticBase, precache, target.pathname.slice(staticBase.length), visited);
  }
}

function checkServiceWorker(output, staticBase, readerEntry, app) {
  const swPath = fs.existsSync(path.join(output, "sw.js"))
    ? path.join(output, "sw.js")
    : path.join(output, "../sw.js");
  const sw = fs.readFileSync(swPath, "utf8");
  const precache = JSON.parse(sw.match(/\bREADER_SHELL_ASSETS\s*=\s*(\[[^\]]*\])/)?.[1] || "[]");
  verifyPrecachedModule(output, staticBase, precache, readerEntry, new Set());
  assert(
    !/VoiceOfMLReaderResources\.(?:shellAssets|engineAssets)\(/.test(app),
    "unexpanded Reader warming inventory"
  );
  assert(
    !/VoiceOfMLReaderResources\.runtimePaths\(/.test(sw),
    "unexpanded Reader cache inventory"
  );
}

function checkArtifact(output, root, project) {
  assert(!fs.existsSync(path.join(output, "foliate-reader")), "obsolete Foliate runtime in release");
  for (const file of resources.releaseFiles(project)) currentAsset(output, file, project);
  checkBundledScriptsNotPublished(output);
  const readerEntry = currentAsset(output, "reader.js", project);
  const readerBundle = fs.readFileSync(path.join(output, readerEntry), "utf8");
  const readerShell = fs.readFileSync(path.join(output, "reader.html"), "utf8");
  const staticBase = project === "github" ? "/search/static/" : "/static/";
  checkReaderModulePreload(output, readerEntry, readerBundle, readerShell, staticBase);
  const app = checkSearchShell(output, project, staticBase);
  checkServiceWorker(output, staticBase, readerEntry, app);
}

function checkProject(root, artifact) {
  const project = args.project || (fs.existsSync(path.join(root, "Dockerfile")) ? "hf" : "github");
  const source = path.join(root, "static");
  checkSourceFiles(source);
  checkBehavior(root);
  const output = staticRoot(root, artifact);
  checkAssets(output, !!artifact, project);
  if (artifact) checkArtifact(output, root, project);
  const manifest = sourceRequired.map(file => `${file}:${hash(path.join(source, file))}`).join("\n");
  return crypto.createHash("sha256").update(manifest).digest("hex");
}

// Intentional site-only host files: Pages ships its own controls, scheduling,
// warming, scrollbar and corpus modules; HF ships its own quick-scroll,
// download warming and snapshot geometry modules. Shared host order and
// membership still fail closed below.
const pagesHostFiles = [
  "search/positions/presentation/controls.js",
  "search/reader-assets/infrastructure/scheduling.js",
  "search/reader-assets/application/intent-warming.js",
  "search/results/virtual/presentation/scrollbar.js",
  "search/corpus/application/client.js"
];
const hfHostFiles = [
  "search/results/virtual/presentation/quick-scroll.js",
  "search/downloads/presentation/intent-warming.js",
  "search/results/snapshots/application/geometry.js"
];
const pagesAppFiles = [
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
  "search/app/interactions.js"
];
const hfAppFiles = [
  "search/app/snapshots.js",
  "search/app/state.js",
  "search/app/positions.js",
  "search/app/requests.js",
  "search/app/dom.js",
  "search/app/status.js",
  "search/app/reader.js",
  "search/app/links.js",
  "search/app/catalog.js",
  "search/app/routing.js",
  "search/app/sidebar.js",
  "search/app/results-render.js",
  "search/app/virtual-results.js",
  "search/app/paging.js",
  "search/app/filters.js",
  "search/app/discovery.js",
  "search/app/scroll-paging.js",
  "search/app/shell.js",
  "search/app/keyboard.js",
  "search/app/result-interactions.js"
];
const pagesSiteFiles = [
  ...pagesHostFiles,
  ...pagesAppFiles
];
const hfSiteFiles = [
  ...hfHostFiles,
  ...hfAppFiles
];
const pagesWorkerFiles = [
  "search/worker/domain/text.js",
  "search/worker/domain/intersection.js",
  "search/index-worker.js"
];

// Existing site adapters and type differences; their behavior is covered by
// the per-site gates. New differences in shared host files still fail closed.
const siteVariants = new Set([
  "reader/core/reader-security.js", // HF validates the image-page proxy manifest.
  "search/bootstrap/application/controller.js",
  "search/catalog/application/client.js", "search/catalog/domain/record-path.js",
  "search/discovery/application/random.js",
  "search/downloads/application/batch.js", "search/downloads/application/controller.js",
  "search/downloads/presentation/queue.js",
  "search/execution/application/controller.js", "search/execution/domain/policy.js",
  "search/positions/application/persistence.js", "search/positions/application/restoration.js",
  "search/positions/domain/policy.js", "search/positions/domain/view-key.js",
  "search/reader-assets/application/snapshot.js", "search/reader-assets/infrastructure/sidecar.js",
  "search/reader-host/application/host.js", "search/reader-host/application/navigation.js",
  "search/requests/application/prefetch-controller.js", "search/requests/application/response-store.js",
  "search/requests/infrastructure/shared-transport.js",
  "search/results/application/interactions.js", "search/results/presentation/row.js",
  "search/results/virtual/application/controller.js", "search/results/virtual/presentation/rows.js",
  "search/results/window/application/page-loader.js", "search/results/window/domain/page.js",
  "search/results/window/presentation/status.js",
  "search/routing/application/router.js", "search/routing/domain/route.js",
  "search/sidebar/application/directory.js", "search/sidebar/application/filters.js",
  "search/sidebar/presentation/directory.js", "search/sidebar/presentation/markup.js"
]);

const equal = (actual, expected, message) => assert(isDeepStrictEqual(actual, expected), message);

function checkSiteInventory(github, hf) {
  const without = (files, removed) => files.filter(file => !removed.includes(file));
  const expectOnly = (files, only, message) => equal(files.filter(file => only.includes(file)).sort(),
    [...only].sort(), message);

  expectOnly(github.searchHostFiles, pagesSiteFiles, "Pages-only app host inventory mismatch");
  expectOnly(hf.searchHostFiles, hfSiteFiles, "HF-only app host inventory mismatch");
  equal(without(github.searchHostFiles, pagesSiteFiles), without(hf.searchHostFiles, hfSiteFiles),
    "cross-project drift: app host order or membership");
  equal(without(github.bundleOnlyFiles, pagesSiteFiles), without(hf.bundleOnlyFiles, hfSiteFiles),
    "cross-project drift: bundle-only inventory");
  for (const key of ["readerFiles", "readerComponentFiles", "vendors", "pdfArchive", "ruffleArchive"]) {
    equal(hf[key], github[key], `cross-project drift: Reader resources ${key}`);
  }
  const resourceApi = (inventory, base) => ({
    runtime: inventory.runtimePaths(base), shell: inventory.shellAssets(base),
    ruffle: inventory.ruffleAssets(base), pdfSupport: inventory.pdfSupportAssets(base),
    djvuRelease: inventory.djvuRelease,
    djvu: inventory.djvuDecoderAssets(base), selectedDjvu: inventory.djvuSelectedAssets(base),
    simd: inventory.djvuSupportsSIMD(),
    vendorUrls: Object.keys(inventory.vendors).map(name => inventory.vendorUrl(name, base)),
    engines: ["pdf", "djvu", "djv", "md", "markdown", "html", "htm", "txt"].map(ext => inventory.engineAssets(ext, base)),
    customPdfWorker: inventory.engineAssets("pdf", base, base + "custom-wrapper.mjs"),
    bundle: inventory.bundleArguments("reader.js"), appBundle: inventory.bundleArguments("app.js")
  });
  for (const base of ["/search/static/", "/static/"]) {
    equal(resourceApi(hf, base), resourceApi(github, base), `cross-project drift: Reader resource API (${base})`);
  }

  const githubBuild = github.buildFiles("github");
  const githubRelease = github.releaseFiles("github");
  expectOnly(githubBuild, pagesWorkerFiles, "Pages-only Worker build inventory mismatch");
  expectOnly(githubRelease, pagesWorkerFiles, "Pages-only Worker release inventory mismatch");
  assert(pagesWorkerFiles.every(file => !github.searchHostFiles.includes(file)), "Pages Worker must stay outside the app bundle");
  equal(without(hf.buildFiles("hf"), hfSiteFiles), without(githubBuild, [...pagesSiteFiles, ...pagesWorkerFiles]),
    "cross-project drift: build inventory outside site-only assets");
  equal(hf.releaseFiles("hf"), without(githubRelease, pagesWorkerFiles),
    "cross-project drift: release inventory outside Pages-only Worker assets");
}

async function checkCompose(root, inventory, base) {
  const cwd = process.cwd();
  let compose;
  // The composer resolves its resources relative to cwd. Import each site's
  // module separately without running the CLI or writing build output.
  try {
    process.chdir(root);
    compose = await import(pathToFileURL(path.join(root, "scripts/build/compose_app.mjs")).href);
  } finally {
    process.chdir(cwd);
  }
  const dependencies = ["reader-resources.js", "reader/core/reader-contract.js", ...inventory.searchHostFiles];
  equal(compose.APP_DEPENDENCIES, dependencies, `app composition inventory mismatch: ${root}`);
  const script = file => `<script src="${base}${file}"></script>`;
  const retained = [...pagesWorkerFiles, "app.js"].map(script).join("");
  equal(compose.stripBundledScripts(dependencies.map(script).join("") + retained), retained,
    `app composition script stripping mismatch: ${root}`);

}

function checkHostOnlyFiles(root, otherRoot, files, site) {
  for (const file of files) {
    const target = path.join(root, "static", file);
    assert(fs.existsSync(target) && fs.statSync(target).isFile(), `missing ${site}-only source asset: ${file}`);
    assert(!fs.existsSync(path.join(otherRoot, "static", file)), `unexpected ${site}-only source asset in ${path.basename(otherRoot)}: ${file}`);
  }
}

async function crossCheck(githubRoot, hfRoot) {
  assert(fs.realpathSync(githubRoot) !== fs.realpathSync(hfRoot), "cross gate requires two different project roots");
  const github = loadResources(githubRoot), hf = loadResources(hfRoot);
  checkSiteInventory(github, hf);
  checkHostOnlyFiles(githubRoot, hfRoot, [...pagesHostFiles, ...pagesWorkerFiles], "Pages");
  checkHostOnlyFiles(hfRoot, githubRoot, hfHostFiles, "HF");
  await checkCompose(githubRoot, github, "/search/static/");
  await checkCompose(hfRoot, hf, "/static/");
  const exact = [
    "reader/core/reader-store.js",
    "reader/pdf/reader-pdf-text.js",
    "reader/pdf/reader-pdf-range-cache.mjs",
    "reader/pdf/reader-pdf-range-hints.mjs",
    "reader/pdf/reader-pdf-text-store.mjs",
    "reader/search/reader-search-abort.mjs",
    "reader/search/reader-chapter-search-core.mjs",
    "reader/search/reader-chapter-search-proxy-url.mjs",
    "reader/search/reader-chapter-search-index.mjs",
    "reader/search/reader-pdf-search-stream.mjs",
    "reader/search/reader-pdf-search-decode.mjs",
    "reader/search/reader-pdf-partition-shape.mjs",
    "reader/search/reader-pdf-partition-config.mjs",
    "reader/search/reader-pdf-partition-policy.mjs",
    "reader/search/reader-pdf-partition-page.mjs",
    "reader/search/reader-pdf-partition-requests.mjs",
    "reader/search/reader-pdf-book-compact.mjs",
    "reader/search/reader-pdf-book-validate.mjs",
    "reader/search/workers/reader-pdf-book-search-worker.mjs",
    "reader/search/reader-pdf-book-search.mjs",
    "reader.css",
    "reader/core/reader-request-manager.js",
    "reader/formats/reader-chapter-repository.js",
    "reader/ui/reader-scroll-anchor.js",
    "reader/formats/reader-section-virtualizer.js",
    "reader/core/reader-runtime.js",
    "reader/formats/reader-format-adapters.js",
    "reader/pdf/reader-v3.mjs", "reader/pdf/reader-djvu-engine-worker.mjs", "reader/pdf/reader-djvu-worker.mjs", "reader/pdf/reader-djvu-scheduler.mjs",
    "reader/pdf/reader-djvu-adapter.mjs", "reader/pdf/reader-djvu-identity.mjs",
    "vendor/djvu-rs-reader/LICENSE.txt", "vendor/djvu-rs-reader/NOTICE.txt",
    "vendor/djvu-rs-reader/THIRD_PARTY_NOTICES-v1.0.0-rc.3.txt",
    "vendor/djvu-rs-reader/release-c8bf09e52729-dd9b02611c46/scalar/djvu_rs.d.ts",
    "vendor/djvu-rs-reader/release-c8bf09e52729-dd9b02611c46/scalar/djvu_rs_bg.wasm.d.ts",
    "vendor/djvu-rs-reader/release-c8bf09e52729-dd9b02611c46/simd128/djvu_rs.d.ts",
    "vendor/djvu-rs-reader/release-c8bf09e52729-dd9b02611c46/simd128/djvu_rs_bg.wasm.d.ts",
    "reader/search/reader-search-controller.mjs",
    "reader/search/reader-dom-search.mjs",
    "reader/formats/reader-image-loader.mjs",
    "reader/reader-components.mjs",
    "reader/ui/reader-document-styles.mjs",
    "reader/core/reader-diagnostics.mjs", "reader/core/reader-lifecycle.mjs", "reader/ui/reader-bookmarks.mjs",
    "reader/formats/reader-media-format.mjs", "reader/core/reader-document-loader.mjs", "reader/formats/reader-html-format.mjs",
    "reader/formats/reader-text-format.mjs",
    "reader/pdf/pdf-worker-wrapper.mjs", "reader/pdf/pdf-first-page-worker-adapter.mjs",
    "reader/ui/reader-speech.mjs", "tts-client.js"
  ];
  const chapterFormat = "reader/formats/reader-chapter-format.mjs";
  const chapterSource = root => fs.readFileSync(path.join(root, "static", chapterFormat), "utf8");
  const githubChapter = chapterSource(githubRoot), hfChapter = chapterSource(hfRoot);
  assert(!githubChapter.includes("export function chapterOptionalText(") &&
    !hfChapter.includes("export function chapterOptionalText("), "chapter helper must remain private");
  equal(githubChapter, hfChapter, `cross-project drift: ${chapterFormat}`);

  const sharedHostFiles = hf.searchHostFiles.filter(file => !siteVariants.has(file))
    .filter(file => !hfSiteFiles.includes(file) && !pagesSiteFiles.includes(file));
  const files = new Set([
    ...[...exact, ...sharedHostFiles].map(file => `static/${file}`),
    "scripts/build/copy_reader_vendor.mjs",
    "scripts/build/check_reader_release.mjs",
    "tests/support/reader-contract-vectors.json"
  ]);
  for (const file of files) {
    assert(hash(path.join(githubRoot, file)) === hash(path.join(hfRoot, file)), `cross-project drift: ${file}`);
  }
  for (const file of siteVariants) {
    for (const root of [githubRoot, hfRoot]) {
      assert(fs.statSync(path.join(root, "static", file)).isFile(), `missing site variant: ${root}/static/${file}`);
    }
  }
  checkBehavior(githubRoot, github);
  checkBehavior(hfRoot, hf);
}

if (isMain) try {
  if (args.cross) {
    assert(typeof args["github-root"] === "string" && typeof args["hf-root"] === "string",
      "--cross requires --github-root and --hf-root");
    await crossCheck(path.resolve(args["github-root"]), path.resolve(args["hf-root"]));
    console.log("reader cross-project release gate ok");
  } else {
    const root = path.resolve(args.root || ".");
    const identity = checkProject(
      root,
      args["artifact-root"] ? path.resolve(args["artifact-root"]) : null
    );
    console.log(`reader release gate ok ${identity}`);
  }
} catch (error) {
  console.error(`reader release gate failed: ${error.message}`);
  process.exitCode = 1;
}
