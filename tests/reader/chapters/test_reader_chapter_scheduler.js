const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

function loadScheduler(sandbox) {
  const filename = path.join(__dirname, "../../../static/reader/formats/reader-chapter-repository.js");
  vm.runInNewContext(fs.readFileSync(filename, "utf8"), sandbox, { filename });
  return sandbox.VoiceOfMLReaderChapters.createChapterScheduler;
}

const tick = () => new Promise(resolve => setImmediate(resolve));

async function testReentrantPrefetchCancellation(createChapterScheduler) {
  const starts = [];
  let replacement;
  const scheduler = createChapterScheduler({
    create(index, signal, priority) {
      starts.push({ index, priority });
      if (priority === "high") return index;
      return new Promise((_, reject) => {
        signal.addEventListener("abort", () => {
          if (index === 1) {
            scheduler.prefetch([]);
            replacement = scheduler.load(2);
          }
          reject(signal.reason);
        }, { once: true });
      });
    }
  });
  scheduler.prefetch([1, 2]);
  await tick();
  assert.deepStrictEqual(starts, [{ index: 1, priority: "low" }, { index: 2, priority: "low" }]);
  scheduler.prefetch([]);
  assert.ok(replacement, "the abort listener requested a replacement chapter");
  assert.strictEqual(scheduler.pendingCount, 1, "the replacement retains its place in the queue");
  assert.strictEqual(scheduler.load(2), replacement);
  assert.strictEqual(await replacement, 2);
  await tick();
  assert.deepStrictEqual(starts.slice(2), [{ index: 2, priority: "high" }]);
  assert.strictEqual(scheduler.activeCount, 0);
  assert.strictEqual(scheduler.pendingCount, 0);
  scheduler.dispose();
}

async function main() {
  const sandbox = { DOMException, AbortController };
  sandbox.self = sandbox;
  const createChapterScheduler = loadScheduler(sandbox);
  const starts = [], held = new Map();
  const scheduler = createChapterScheduler({
    create(index, signal, priority) {
      starts.push({ index, signal, priority });
      return new Promise(resolve => held.set(index, resolve));
    }
  });
  scheduler.prefetch([1, 2, 3, 4, 5, 6]);
  await tick();
  assert.deepStrictEqual(starts.map(item => item.index), [1, 2]);
  const foreground = scheduler.load(20);
  await tick();
  assert.deepStrictEqual(starts.map(item => item.index), [1, 2, 20]);
  assert.strictEqual(starts[2].priority, "high");
  assert.ok(starts[0].signal.aborted && starts[1].signal.aborted);
  assert.strictEqual(scheduler.activeCount, 3, "cancelled creates retain ownership until settlement");
  held.get(20)("target");
  assert.strictEqual(await foreground, "target");
  held.get(1)("late"); held.get(2)("late");
  await tick();
  assert.strictEqual(scheduler.activeCount, 0);
  assert.strictEqual(scheduler.pendingCount, 0);
  scheduler.prefetch([30, 31, 32]);
  const promoted = scheduler.load(32);
  assert.strictEqual(scheduler.load(32), promoted);
  await tick();
  assert.strictEqual(starts[3].index, 32, "queued demand overtakes speculation");
  assert.deepStrictEqual(starts.slice(3).map(item => item.index), [32, 30, 31]);
  assert.ok(starts.slice(3).every(item => !item.signal.aborted), "promotion retains current-window peers");
  held.get(32)("promoted");
  assert.strictEqual(await promoted, "promoted");
  held.get(30)("neighbor"); held.get(31)("neighbor");
  await tick();
  const obsolete=scheduler.load(60);
  const obsoleteRejected=assert.rejects(obsolete,error=>error.name==='AbortError');
  await tick();
  const latest=scheduler.load(61,true,true);
  await obsoleteRejected;
  await tick();
  assert.ok(starts.find(item=>item.index===60).signal.aborted);
  held.get(61)('latest');
  assert.strictEqual(await latest,'latest');
  held.get(60)('obsolete');
  await tick();
  scheduler.prefetch([40, 41, 42]);
  await tick();
  scheduler.prefetch([41, 43]);
  assert.ok(starts.find(item => item.index === 40).signal.aborted);
  const closing = scheduler.load(50);
  const rejected = assert.rejects(closing, error => error.name === "AbortError");
  scheduler.dispose();
  await rejected;
  for (const resolve of held.values()) resolve("closed");
  await tick();
  assert.strictEqual(scheduler.activeCount, 0);
  assert.strictEqual(scheduler.pendingCount, 0);
  await assert.rejects(scheduler.load(1), error => error.name === "AbortError");

  await testReentrantPrefetchCancellation(createChapterScheduler);
  // A snapshot iterator can hand cancellation a record replaced by an abort listener.
  class SnapshotMap extends Map {
    values() { return [...super.values()].values(); }
  }
  const fallbackScheduler = loadScheduler({ DOMException, AbortController, Map: SnapshotMap });
  await testReentrantPrefetchCancellation(fallbackScheduler);
  console.log("reader chapter scheduler contracts passed");
}

main().catch(error => { console.error(error); process.exitCode = 1; });
