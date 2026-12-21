import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";

const dataDir = process.argv[2] || "_site/data";
const source = join(dataDir, "folder_browser.json.gz");
if (!existsSync(source)) {
  console.warn(`sidebar browser payload source not found: ${source}`);
  process.exit(0);
}
const browser = JSON.parse(gunzipSync(readFileSync(source)).toString("utf8"));
if (!browser || typeof browser !== "object" || Array.isArray(browser)) {
  throw new Error("Invalid folder browser payload");
}

let generation = "static";
const manifestPath = join(dataDir, "generation-manifest.json");
if (existsSync(manifestPath)) {
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (manifest && typeof manifest.generation === "string" && manifest.generation) generation = manifest.generation;
  } catch (error) {
    console.warn(`sidebar browser generation manifest unreadable: ${error && error.message}`);
  }
}

// Preserve the canonical corpus order on each file so empty folder-filter
// searches can render directly from a small subtree payload.
let unmatched = 0;
const searchSource = join(dataDir, "search_data.json.gz");
if (existsSync(searchSource)) {
  const search = JSON.parse(gunzipSync(readFileSync(searchSource)).toString("utf8"));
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
  if (unmatched) console.warn(`sidebar browser entries without search order: ${unmatched}`);
} else {
  console.warn(`sidebar browser search order source not found: ${searchSource}`);
}

const outputDir = join(dataDir, "sidebar-browser");
rmSync(outputDir, { recursive: true, force: true });
mkdirSync(outputDir, { recursive: true });
let count = 0;
let bundles = 0;
for (const [repo, entries] of Object.entries(browser)) {
  const short = repo.split("/").pop();
  if (!short || !entries || typeof entries !== "object" || Array.isArray(entries)) continue;
  writeFileSync(join(outputDir, encodeURIComponent(short) + ".json"),
    JSON.stringify({ repo, entries }));
  count++;
  const tops = new Set();
  const root = entries[""];
  if (root && Array.isArray(root.d)) {
    for (const item of root.d) if (item && typeof item.n === "string" && item.n) tops.add(item.n);
  }
  for (const path of Object.keys(entries)) {
    if (!path) continue;
    const top = path.split("/")[0];
    if (top) tops.add(top);
  }
  const repoDir = join(outputDir, encodeURIComponent(short));
  mkdirSync(repoDir, { recursive: true });
  for (const top of tops) {
    if (!top || top === "." || top === ".." || top.includes("/")) continue;
    const prefix = top + "/";
    const subtree = {};
    for (const [path, entry] of Object.entries(entries)) {
      if (path === top || path.startsWith(prefix)) subtree[path] = entry;
    }
    if (!Object.keys(subtree).length) continue;
    writeFileSync(join(repoDir, top + ".json"),
      JSON.stringify({ repo, root: top, generation, entries: subtree }));
    bundles++;
  }
}
console.log(`wrote ${count} sidebar browser payloads and ${bundles} subtree bundles to ${outputDir}`);
