const fs = require("fs");
const path = require("path");
const assert = require("assert");
const vm = require("vm");
const zlib = require("zlib");
const { test, run } = require("../../support/test_harness");

const dataRoot = process.env.SEARCH_TEST_DATA_DIR || "data";
const workerSource = fs.readFileSync("static/search/index-worker.js", "utf8");
const compact = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(dataRoot, "search_data.json.gz"))).toString("utf8"));

// This decoder intentionally does not use app.js or its compact-data helpers.
const corpus = compact.rc.map((item) => ({
  Repo: compact.rp[item[0]],
  File: item[1] || "",
  Extension: item[2] || "",
  Folder: compact.fd[item[3]].slice(),
  Size: item[4],
  HasTxt: !!item[5],
  ...(typeof item[6] === "string" && item[6] ? {Storage: item[6]} : {}),
}));
const idOccurrences = {};
const corpusIds = corpus.map((record) => {
  const base = [record.Repo, record.Folder.join("/"), record.File, record.Extension].join("\u001f");
  const occurrence = idOccurrences[base] || 0;
  idOccurrences[base] = occurrence + 1;
  return [record.Repo, record.Folder.concat([record.File, record.Extension]).join("/"), String(occurrence)].join("\u001f");
});

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

async function realWorkerSearch(params, warmParams) {
  const messages = [];
  let listener;
  const context = {
    console,
    self: {
      addEventListener(type, fn) { if (type === "message") listener = fn; },
      postMessage(message) { messages.push(clone(message)); },
    },
  };
  vm.createContext(context);
  context.importScripts = url => {
    assert.ok(["./worker/domain/text.js", "./worker/domain/intersection.js"].includes(url));
    vm.runInContext(fs.readFileSync("static/search/" + url.slice(2), "utf8"), context, {filename: url});
  };
  vm.runInContext(workerSource, context, { filename: "static/search/index-worker.js" });
  await listener({ data: { protocol: 1, type: "replace-corpus", id: "load", payload: { data: clone(compact) } } });
  if (warmParams) await listener({ data: { protocol: 1, type: "local-search", id: "warm", payload: warmParams } });
  await listener({ data: { protocol: 1, type: "local-search", id: "oracle", payload: params } });
  return messages[messages.length - 1].result;
}

function wildcard(pattern) {
  const value = String(pattern || "");
  const escaped = value.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  const special = /^[*]*[Kſ][*]*$/.test(value) && value.includes('*');
  return new RegExp(escaped.replace(/\*/g, ".*").replace(/\?/g, "."), special ? "iu" : "i");
}

function bruteForce(params) {
  const query = String(params.q || "").trim();
  const searchFolders = params.searchFolders !== false;
  const pattern = query && (query.indexOf("*") >= 0 || query.indexOf("?") >= 0) ? wildcard(query) : null;
  const lower = query.toLowerCase();
  let matched = [];
  for (let index = 0; index < corpus.length; index += 1) {
    const record = corpus[index];
    const file = (record.File + (record.Extension ? "." + record.Extension : "")).toLowerCase();
    const repo = record.Repo.toLowerCase();
    const folderPath = record.Folder.join("/");
    const folder = folderPath.toLowerCase();
    if (query && !(pattern
      ? pattern.test(file) || pattern.test(repo) || (searchFolders && pattern.test(folder))
      : file.indexOf(lower) >= 0 || repo.indexOf(lower) >= 0 || (searchFolders && folder.indexOf(lower) >= 0))) continue;
    if (params.repos && params.repos.length && params.repos.indexOf(record.Repo) < 0) continue;
    if (params.extensions && params.extensions.length && params.extensions.indexOf(record.Extension.toLowerCase()) < 0) continue;
    let folderMatch = true;
    if (params.folderMatchMode === "mixed") {
      const self = (params.folderSelfs || []).map(cleanPath);
      const subtree = (params.folderSubtrees || []).map(cleanPath);
      if (self.length || subtree.length) {
        folderMatch = self.indexOf(folderPath) >= 0;
        for (let depth = 1; !folderMatch && depth <= record.Folder.length; depth += 1) {
          folderMatch = subtree.indexOf(record.Folder.slice(0, depth).join("/")) >= 0;
        }
      }
    } else if (params.folders && params.folders.length) {
      folderMatch = false;
      for (const raw of params.folders) {
        const selected = cleanPath(raw);
        if (params.folderMatchMode === "exact") folderMatch = folderPath === selected;
        else if (!selected) folderMatch = true;
        else folderMatch = folderPath === selected || folderPath.indexOf(selected + "/") === 0;
        if (folderMatch) break;
      }
    }
    if (!folderMatch) continue;
    if (typeof record.Size === "number" && record.Size > 0) {
      if (params.minSize !== null && record.Size < params.minSize) continue;
      if (params.maxSize !== null && record.Size > params.maxSize) continue;
    }
    matched.push(index);
  }
  const byName = (a, b) => corpus[a].File.toLowerCase() < corpus[b].File.toLowerCase() ? -1
    : corpus[a].File.toLowerCase() > corpus[b].File.toLowerCase() ? 1 : 0;
  if (params.sort === "name") matched.sort(byName);
  else if (params.sort === "size") matched.sort((a, b) => (Number(corpus[b].Size) || 0) - (Number(corpus[a].Size) || 0) || byName(a, b));
  else if (query) {
    const tokens = query.toLowerCase().match(/[a-z0-9]+/g) || [];
    const chinese = [];
    for (const character of query.toLowerCase()) {
      if ((character >= "\u4e00" && character <= "\u9fff") || (character >= "\u3400" && character <= "\u4dbf")) {
        chinese.push(character);
        tokens.push(character);
      }
    }
    for (let index = 0; index < chinese.length - 1; index += 1) tokens.push(chinese[index] + chinese[index + 1]);
    const uniqueTokens = Array.from(new Set(tokens));
    matched.sort((a, b) => {
      function score(record) {
        const file = (record.File + (record.Extension ? "." + record.Extension : "")).toLowerCase();
        const repo = record.Repo.toLowerCase();
        const folder = record.Folder.join("/").toLowerCase();
        return uniqueTokens.reduce((total, token) => total + (file.indexOf(token) >= 0 ? 3 : 0) + (searchFolders && folder.indexOf(token) >= 0 ? 2 : 0) + (repo.indexOf(token) >= 0 ? 1 : 0), 0);
      }
      return score(corpus[b]) - score(corpus[a]);
    });
  }
  const page = params.page || 1;
  const pageSize = params.pageSize || 100;
  const indices = matched.slice((page - 1) * pageSize, page * pageSize);
  return {
    records: indices.map((index) => corpus[index]),
    ids: indices.map((index) => corpusIds[index]),
    total: matched.length,
    page,
    pageSize,
    generation: 1,
  };
}

function cleanPath(value) {
  return String(value || "").replace(/^\/+|\/+$/g, "");
}

async function compare(params, warmParams) {
  const actual = await realWorkerSearch(params, warmParams);
  // This VM has no Web Crypto: identity is per Worker, not corpus-oracle data.
  assert.match(actual.snapshot_generation, /^worker:[^:]+:1$/);
  const { snapshot_generation, ...page } = actual;
  assert.deepStrictEqual(page, bruteForce(params));
}

test("independent decoder reconstructs corpus count and known first record", () => {
  assert.strictEqual(corpus.length, compact.rc.length);
  assert.deepStrictEqual(corpus[0], {
    Repo: compact.rp[compact.rc[0][0]], File: compact.rc[0][1], Extension: compact.rc[0][2],
    Folder: compact.fd[compact.rc[0][3]], Size: compact.rc[0][4], HasTxt: !!compact.rc[0][5],
    ...(typeof compact.rc[0][6] === "string" && compact.rc[0][6] ? {Storage: compact.rc[0][6]} : {}),
  });
});
test("Kelvin boundary wildcard matches an independent Unicode scan", async () => {
  await compare({q:'K*',exact:true,repos:['VoiceOfML/Omnibus'],searchFolders:false,pageSize:10});
  await compare({q:'*ſ',exact:true,repos:['VoiceOfML/Omnibus'],searchFolders:false,pageSize:10});
});
test("ASCII separator typo queries retain real-corpus hits and exact literal behavior", async () => {
  for (const [q,needle] of [['marx-engls','Karl Marx'],['karl-marxx','Karl Marx'],['2024-2025','2024衆院選']]) {
    const result=await realWorkerSearch({q,exact:false,pageSize:100});
    assert(result.records.some(record=>record.File.includes(needle)),q);
    await compare({q,exact:true,pageSize:10});
  }
});
test("single-character normal searches match independent corpus scan", async () => {
  for (const params of [
    {q:"x",exact:false,pageSize:37}, {q:"x",exact:false,searchFolders:false,sort:"name",page:2,pageSize:23},
    {q:"文",exact:false,repos:["VoiceOfML/Omnibus"],extensions:["pdf"],sort:"size",pageSize:19},
    {q:"灬",exact:false,pageSize:11},
  ]) await compare(params);
});
test("exact literal filename query matches brute-force corpus scan", () => compare({ q: "目录", exact: true, page: 1, pageSize: 37 }));
test("full displayed filenames and extensions match independent scan", async () => {
  await compare({q:"目录.txt", exact:true, page:1, pageSize:37});
  await compare({q:"*.pdf", exact:true, page:1, pageSize:37});
  await compare({q:"pdf", exact:true, searchFolders:false, page:1, pageSize:37});
});
test("warmed Chinese index matches full corpus scans, filters and wildcards", async () => {
  const warm = {q:"手机"};
  for (const params of [
    {q:"手机",exact:true,pageSize:19},
    {q:"文化革命",exact:true,sort:"size",page:2,pageSize:11},
    {q:"马克思*.pdf",exact:true,searchFolders:false,sort:"name",pageSize:17},
    {q:"文化*",exact:true,repos:["VoiceOfML/Omnibus"],extensions:["pdf"],pageSize:13},
    {q:"不存在",exact:true,pageSize:19},
  ]) await compare(params,warm);
});
test("exact repository metadata query matches brute-force corpus scan", () => compare({ q: "VoiceOfML/Omnibus", exact: true, page: 1, pageSize: 23 }));
test("exact folder search toggle matches brute-force corpus scan", async () => {
  await compare({ q: "原版目录", exact: true, searchFolders: true, page: 1, pageSize: 50 });
  await compare({ q: "原版目录", exact: true, searchFolders: false, page: 1, pageSize: 50 });
});
test("star and question wildcard scans match independent regular expressions", async () => {
  await compare({ q: "*目录*", exact: true, page: 2, pageSize: 19 });
  await compare({ q: "第?批", exact: true, page: 1, pageSize: 31 });
});
test("mixed star-question repo proof and fallback match independent full corpus scans", async () => {
  await compare({ q: "?*?", exact: true, page: 2, pageSize: 31 });
  await compare({ q: "?*?", exact: true, repos: ["VoiceOfML/Omnibus"], extensions: ["pdf"], sort: "size", page: 3, pageSize: 29 });
  // One star avoids exponential regex backtracking in the independent oracle.
  await compare({ q: "?".repeat(40) + "*", exact: true, page: 1, pageSize: 19 });
});
test("warmed dense exact repository name ordering matches independent corpus scan", async () => {
  const repos = ["VoiceOfML/VOMEBOOK"];
  const params = {q:"?*?",exact:true,repos,sort:"name",page:3,pageSize:37};
  await compare(params,{q:"",repos,sort:"name"});
});
test("repository and extension filters match brute-force scan", () => compare({
  q: "", exact: true, repos: ["VoiceOfML/Omnibus"], extensions: ["pdf"], page: 1, pageSize: 17,
}));
test("size bounds and descending size page match brute-force scan", () => compare({
  q: "", exact: true, minSize: 1024, maxSize: 1048576, sort: "size", page: 3, pageSize: 29,
}));
test("folder prefix exact and mixed matrices match brute-force scan", async () => {
  await compare({ q: "", exact: true, folders: ["原版目录"], folderMatchMode: "prefix", page: 1, pageSize: 41 });
  await compare({ q: "", exact: true, folders: ["原版目录"], folderMatchMode: "exact", page: 1, pageSize: 41 });
  await compare({ q: "", exact: true, folderMatchMode: "mixed", folderSelfs: ["原版目录"], folderSubtrees: ["遗失书籍"], page: 1, pageSize: 41 });
});
test("pagination beyond final page matches brute-force total and empty indices", () => compare({
  q: "VoiceOfML/Omnibus", exact: true, page: 9999, pageSize: 13,
}));
test("global generated first page is the corpus source order", () => {
  const payload = JSON.parse(fs.readFileSync(path.join(dataRoot, "initial/global.json"), "utf8"));
  assert.strictEqual(payload.total, corpus.length);
  assert.deepStrictEqual(payload.results, corpus.slice(0, payload.page_size));
});
test("every repository generated first page preserves filtered corpus order and total", () => {
  for (const repo of compact.rp) {
    const short = repo.slice(repo.indexOf("/") + 1);
    const payload = JSON.parse(fs.readFileSync(path.join(dataRoot, `initial/repos/${short}.json`), "utf8"));
    const expected = corpus.filter((record) => record.Repo === repo);
    assert.strictEqual(payload.total, expected.length, repo);
    assert.deepStrictEqual(payload.results, expected.slice(0, payload.page_size), repo);
  }
});

run("corpus oracle");
