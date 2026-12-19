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
const outputDir = join(dataDir, "sidebar-browser");
rmSync(outputDir, { recursive: true, force: true });
mkdirSync(outputDir, { recursive: true });
let count = 0;
for (const [repo, entries] of Object.entries(browser)) {
  const short = repo.split("/").pop();
  if (!short || !entries || typeof entries !== "object") continue;
  writeFileSync(join(outputDir, encodeURIComponent(short) + ".json"),
    JSON.stringify({ repo, entries }));
  count++;
}
console.log(`wrote ${count} sidebar browser payloads to ${outputDir}`);
