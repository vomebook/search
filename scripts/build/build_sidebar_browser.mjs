import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";

const staticDir = process.argv[2] || "_site/static";
const dataDir = process.argv[3] || "_site/data";
const browserSource = join(dataDir, "folder_browser.json.gz");
if (!existsSync(browserSource)) {
  console.warn(`sidebar static source not found: ${browserSource}`);
  process.exit(0);
}
const treeSource = join(dataDir, "folder_tree.json.gz");
if (!existsSync(treeSource)) throw new Error(`Missing folder tree source: ${treeSource}`);

/** @param {string} path @param {string} label */
function readGzipJson(path, label) {
  const value = JSON.parse(gunzipSync(readFileSync(path)).toString("utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`Invalid ${label} payload`);
  return value;
}
const browser = readGzipJson(browserSource, "folder browser");
const tree = readGzipJson(treeSource, "folder tree");

let generation = "static";
const manifestPath = join(dataDir, "generation-manifest.json");
if (existsSync(manifestPath)) {
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (!manifest || typeof manifest !== "object" || typeof manifest.generation !== "string" || !manifest.generation ||
      !/^[A-Za-z0-9._-]+$/.test(manifest.generation)) {
    throw new Error("Invalid sidebar static generation manifest");
  }
  generation = manifest.generation;
}

// Preserve corpus order on each directory listing so empty-query folder
// filters can read the selected static directories without the full corpus.
let unmatched = 0;
const searchSource = join(dataDir, "search_data.json.gz");
if (existsSync(searchSource)) {
  const search = readGzipJson(searchSource, "search data");
  const repos = Array.isArray(search.rp) ? search.rp : [];
  const folders = Array.isArray(search.fd) ? search.fd : [];
  const records = Array.isArray(search.rc) ? search.rc : [];
  /** @type {Map<string, Map<string, Map<string, number[]>>>} */
  const orders = new Map();
  for (let order = 0; order < records.length; order++) {
    const item = records[order];
    if (!Array.isArray(item) || item.length < 6) continue;
    const repo = repos[item[0]];
    if (!repo) continue;
    const folder = folders[item[3]];
    const folderPath = Array.isArray(folder) ? folder.join("/") : "";
    const key = JSON.stringify([item[1], item[2], !!item[5], item[4], item[6] || ""]);
    let repoOrders = orders.get(repo);
    if (!repoOrders) orders.set(repo, repoOrders = new Map());
    let folderOrders = repoOrders.get(folderPath);
    if (!folderOrders) repoOrders.set(folderPath, folderOrders = new Map());
    let queue = folderOrders.get(key);
    if (!queue) folderOrders.set(key, queue = []);
    queue.push(order);
  }
  for (const [repo, entries] of Object.entries(browser)) {
    if (!entries || typeof entries !== "object" || Array.isArray(entries)) continue;
    const repoOrders = orders.get(repo);
    for (const [path, entry] of Object.entries(entries)) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const files = Array.isArray(entry.f) ? entry.f : [];
      const folderOrders = repoOrders?.get(path);
      for (const file of files) {
        if (!file || typeof file !== "object") continue;
        const key = JSON.stringify([file.n, file.e, !!file.t, file.s, file.p || ""]);
        const queue = folderOrders?.get(key);
        if (queue && queue.length) file.o = queue.shift();
        else unmatched++;
      }
    }
  }
  if (unmatched) console.warn(`sidebar static entries without search order: ${unmatched}`);
} else {
  console.warn(`sidebar static search order source not found: ${searchSource}`);
}

/** @param {Record<string, unknown>} source @param {string} parentPath @param {boolean} isRoot */
function decodeTreeNode(source, parentPath, isRoot) {
  const name = String(source.n ?? source.name ?? "");
  if (!name) throw new Error("Folder tree node is missing a name");
  const path = isRoot ? "" : (parentPath ? `${parentPath}/${name}` : name);
  const rawChildren = source.ch ?? source.children;
  const children = (Array.isArray(rawChildren) ? rawChildren : []).map(child => {
    if (!child || typeof child !== "object" || Array.isArray(child)) throw new Error(`Invalid folder tree child: ${path}`);
    return decodeTreeNode(/** @type {Record<string, unknown>} */ (child), path, false);
  });
  const hasDirectFiles = Boolean(source.df ?? source.hasDirectFiles);
  return { name, path, count: Number(source.c ?? source.count) || 0, hasDirectFiles,
    hasChildren: children.length > 0, showSelfToggle: Boolean(path && hasDirectFiles && children.length),
    isRoot, children };
}

/** @param {ReturnType<typeof decodeTreeNode>} node */
function shallowNode(node) {
  return {
    ...(node.isRoot ? { isRoot: true } : {}),
    name: node.name, path: node.path, count: node.count,
    hasDirectFiles: node.hasDirectFiles, hasChildren: node.hasChildren, showSelfToggle: node.showSelfToggle,
    children: node.children.map(child => ({
      name: child.name, path: child.path, count: child.count,
      hasDirectFiles: child.hasDirectFiles, hasChildren: child.hasChildren, showSelfToggle: child.showSelfToggle,
    })),
  };
}

/** @param {string} path */
function staticPathParts(path) {
  const clean = String(path || "").replace(/^\/+|\/+$/g, "");
  if (!clean) return { directories: [], file: "root.json" };
  const bytes = Buffer.from(clean, "utf8");
  const names = [];
  for (let offset = 0; offset < bytes.length; offset += 19) {
    names.push("p" + bytes.subarray(offset, offset + 19).toString("hex"));
  }
  return { directories: names.slice(0, -1), file: names[names.length - 1] + ".json" };
}

const outputRoot = join(staticDir, "sidebar-static");
rmSync(outputRoot, { recursive: true, force: true });
mkdirSync(outputRoot, { recursive: true });
const seenShorts = new Set();
let filesWritten = 0;
let bundlesWritten = 0;
let bytesWritten = 0;
for (const [repo, entries] of Object.entries(browser)) {
  if (!entries || typeof entries !== "object" || Array.isArray(entries)) {
    throw new Error(`Invalid folder browser repository payload: ${repo}`);
  }
  const short = String(repo).split("/").pop() || "";
  if (!short || short === "." || short === ".." || short.includes("/") || short.includes("\\") || short.includes("\0")) {
    throw new Error(`Invalid repository name for sidebar static payload: ${repo}`);
  }
  if (seenShorts.has(short)) throw new Error(`Duplicate repository short name: ${short}`);
  seenShorts.add(short);

  const rawTree = tree[repo];
  if (!Array.isArray(rawTree) || rawTree.length !== 1) {
    throw new Error(`Folder tree must contain one root per repository: ${repo}`);
  }
  const root = decodeTreeNode(/** @type {Record<string, unknown>} */ (rawTree[0]), "", true);
  /** @type {Map<string, ReturnType<typeof decodeTreeNode>>} */
  const nodes = new Map();
  /** @param {ReturnType<typeof decodeTreeNode>} node */
  function indexNode(node) {
    if (nodes.has(node.path)) throw new Error(`Duplicate folder tree path: ${repo}/${node.path}`);
    nodes.set(node.path, node);
    for (const child of node.children) indexNode(child);
  }
  indexNode(root);
  const browserPaths = new Set(Object.keys(entries));
  if (browserPaths.size !== nodes.size || Array.from(nodes.keys()).some(path => !browserPaths.has(path))) {
    throw new Error(`Folder browser and tree paths differ for repository: ${repo}`);
  }

  const repoDir = join(outputRoot, short);
  /** @type {Map<string, Record<string, unknown>>} */
  const subtreeBundles = new Map();
  for (const [path, rawEntry] of Object.entries(entries)) {
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
      throw new Error(`Invalid folder browser entry: ${repo}/${path}`);
    }
    const entry = /** @type {{d?: unknown, f?: unknown}} */ (rawEntry);
    if (!Array.isArray(entry.d) || !Array.isArray(entry.f)) {
      throw new Error(`Invalid folder listing for repository: ${repo}/${path}`);
    }
    const node = nodes.get(path);
    if (!node) throw new Error(`Missing folder tree node: ${repo}/${path}`);
    const payload = {
      repo, path, generation,
      folders: entry.d, files: entry.f,
      node: shallowNode(node),
    };
    const parts = staticPathParts(path);
    const parent = join(repoDir, ...parts.directories);
    mkdirSync(parent, { recursive: true });
    const content = JSON.stringify(payload);
    writeFileSync(join(parent, parts.file), content);
    filesWritten++;
    bytesWritten += Buffer.byteLength(content);
    // Group every non-root directory under its top-level subtree so one
    // request covers all nested directories of a first-level folder.
    if (path) {
      const top = path.split("/")[0] || "";
      if (top) {
        let group = subtreeBundles.get(top);
        if (!group) subtreeBundles.set(top, group = {});
        group[path] = payload;
      }
    }
  }
  for (const [top, group] of subtreeBundles) {
    const parts = staticPathParts(top);
    const parent = join(repoDir, ...parts.directories);
    mkdirSync(parent, { recursive: true });
    const bundleFile = parts.file.replace(/\.json$/, ".bundle.json");
    const content = JSON.stringify({ repo, path: top, generation, entries: group });
    writeFileSync(join(parent, bundleFile), content);
    bundlesWritten++;
    bytesWritten += Buffer.byteLength(content);
  }
}
console.log(`wrote ${filesWritten} sidebar static directory payloads and ${bundlesWritten} subtree bundles (${bytesWritten} bytes) to ${outputRoot}`);
