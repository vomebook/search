const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

function loadManager(options) {
  const sandbox = { self: {} };
  sandbox.self = sandbox;
  const filename = path.join(__dirname, "../../../static/reader/ui/reader-scroll-anchor.js");
  vm.runInNewContext(fs.readFileSync(filename, "utf8"), sandbox, { filename });
  return sandbox.VoiceOfMLReaderScroll.createScrollAnchorManager(options);
}

function testCaptureReadsEachRectOnce() {
  let viewReads = 0;
  const viewport = {getBoundingClientRect() { viewReads++; return {top: 20, bottom: 150}; }};
  const candidate = (top, height, isConnected = true) => ({isConnected, reads: 0,
    getBoundingClientRect() { this.reads++; return {top, bottom: top + height, height}; }});
  const candidates = [candidate(26, 20), candidate(30, 10), candidate(30, 5), candidate(30, 5),
    candidate(28, 0), candidate(28, 10, false), candidate(151, 20)];
  const manager = loadManager({viewport, candidates: () => candidates, ResizeObserverImpl: null,
    requestFrame: () => 1, cancelFrame: () => {}, setTimer: () => 1, clearTimer: () => {}});
  const result = manager.capture();
  assert.strictEqual(result.node, candidates[2], 'prefer shorter rect, then first exact tie');
  assert.strictEqual(result.offset, 10);
  assert.strictEqual(viewReads, 1);
  assert.deepStrictEqual(candidates.map(node => node.reads), [1,1,1,1,1,0,1]);
}

function testRestoreWhenNodeDetaches() {
  const viewport = {scrollTop: 0, getBoundingClientRect: () => ({top: 0, bottom: 100})};
  const node = {isConnected: true, getBoundingClientRect() {
    assert.strictEqual(this.isConnected, true, "a detached node should not be measured");
    return {top: 10, bottom: 30, height: 20};
  }};
  const manager = loadManager({viewport, candidates: () => [node], ResizeObserverImpl: null,
    requestFrame: () => assert.fail("restore should not queue a frame"), cancelFrame: () => {},
    setTimer: () => assert.fail("restore should not start a timer"), clearTimer: () => {}});
  const snapshot = manager.capture();
  assert.strictEqual(snapshot.node, node);

  // The snapshot accessor can detach the node after the initial validity check.
  let reads = 0;
  assert.strictEqual(manager.restore({
    ...snapshot,
    get node() {
      if (++reads === 2) node.isConnected = false;
      return node;
    }
  }), false);
  assert.strictEqual(node.isConnected, false);
  assert.strictEqual(viewport.scrollTop, 0);
  manager.dispose();
}

function testLateScrollAfterIdleTimerKeepsOwnership() {
  const listeners = new Map(), timers = new Map();
  let timerId = 0;
  const viewport = { scrollTop: 0, getBoundingClientRect: () => ({ top: 0, bottom: 100 }),
    addEventListener: (name, callback) => listeners.set(name, callback),
    removeEventListener: (name) => listeners.delete(name) };
  const manager = loadManager({ viewport, candidates: () => [], ResizeObserverImpl: null,
    requestFrame: () => 1, cancelFrame: () => {},
    setTimer: callback => { const id = ++timerId; timers.set(id, callback); return id; },
    clearTimer: id => timers.delete(id) });
  listeners.get("scroll")();
  assert.strictEqual(manager.scrolling, false, "an unowned scroll before any gesture stays passive");
  listeners.get("wheel")();
  assert.strictEqual(manager.scrolling, true);
  const first = [...timers.keys()][0];
  const finish = timers.get(first);
  timers.delete(first);
  finish();
  assert.strictEqual(manager.scrolling, false);
  listeners.get("scroll")();
  assert.strictEqual(manager.scrolling, true, "a late scroll after the idle timer reacquires ownership");
  assert.strictEqual(timers.size, 1);
  manager.dispose();
  assert.strictEqual(timers.size, 0);
}

function main() {
  testCaptureReadsEachRectOnce();
  testRestoreWhenNodeDetaches();
  testLateScrollAfterIdleTimerKeepsOwnership();
  const frames = new Map();
  let nextFrame = 1, resizeCallback;
  class ResizeObserverMock {
    constructor(callback) { resizeCallback = callback; this.observed = new Set(); this.disconnected = false; }
    observe(node) { this.observed.add(node); }
    unobserve(node) { this.observed.delete(node); }
    disconnect() { this.disconnected = true; this.observed.clear(); }
  }
  let idleCallback;
  const listeners = new Map();
  const viewport = { scrollTop: 200, getBoundingClientRect: () => ({ top: 0, bottom: 100 }), addEventListener: (name, callback) => listeners.set(name, callback), removeEventListener: (name) => listeners.delete(name) };
  const article = { isConnected: true, top: 0, height: 400, getBoundingClientRect() { return { top: this.top - viewport.scrollTop, bottom: this.top - viewport.scrollTop + this.height, height: this.height }; } };
  const paragraph = { isConnected: true, top: 210, height: 30, getBoundingClientRect() { return { top: this.top - viewport.scrollTop, bottom: this.top - viewport.scrollTop + this.height, height: this.height }; } };
  const manager = loadManager({ viewport, candidates: () => [article, paragraph], ResizeObserverImpl: ResizeObserverMock, requestFrame: (callback) => { const id = nextFrame++; frames.set(id, callback); return id; }, cancelFrame: (id) => frames.delete(id), setTimer: (callback) => { idleCallback = callback; return 1; }, clearTimer: () => { idleCallback = null; } });

  const anchor = manager.capture();
  assert.strictEqual(anchor.node, paragraph);
  assert.strictEqual(anchor.offset, 10);
  paragraph.top += 50;
  assert.strictEqual(manager.restore(anchor), true);
  assert.strictEqual(viewport.scrollTop, 250);
  assert.strictEqual(paragraph.getBoundingClientRect().top, 10);

  manager.observe(article);
  manager.capture();
  paragraph.top += 40;
  resizeCallback();
  assert.strictEqual(frames.size, 0);
  assert.strictEqual(viewport.scrollTop, 290);

  listeners.get("wheel")();
  listeners.get("scroll")();
  assert.strictEqual(manager.scrolling, true);
  manager.capture();
  manager.preserve(() => { paragraph.top += 25; });
  assert.strictEqual(viewport.scrollTop, 315, "synchronous insertion preserves a line during scrolling");
  paragraph.top += 60;
  resizeCallback();
  assert.strictEqual(viewport.scrollTop, 315);
  let idleRuns = 0;
  manager.whenIdle(() => { idleRuns += 1; });
  assert.strictEqual(idleRuns, 0);
  idleCallback();
  assert.strictEqual(manager.scrolling, false);
  assert.strictEqual(idleRuns, 1);

  manager.preserve(() => { paragraph.top += 25; });
  assert.strictEqual(viewport.scrollTop, 340);
  manager.remember();
  assert.strictEqual(frames.size, 0);
  manager.invalidate();
  assert.strictEqual(frames.size, 0);
  assert.strictEqual(manager.restore(anchor), false);
  manager.dispose();
  assert.strictEqual(frames.size, 0);
  paragraph.top += 100;
  assert.strictEqual(manager.restore(anchor), false);

  // Check scheduled restoration, invalidation, cancellation and idle execution
  // using independent controllable browser-like frame and timer queues.
  const queuedFrames = new Map(), timers = new Map(), activeListeners = new Map();
  let frameId = 0, timerId = 0, observer;
  class Observer {
    constructor(callback) { this.callback = callback; this.nodes = new Set(); this.disconnected = false; observer = this; }
    observe(node) { this.nodes.add(node); }
    unobserve(node) { this.nodes.delete(node); }
    disconnect() { this.disconnected = true; this.nodes.clear(); }
  }
  const scope = { scrollTop: 0, getBoundingClientRect: () => ({ top: 0, bottom: 100 }),
    addEventListener: (name, callback) => activeListeners.set(name, callback),
    removeEventListener: (name) => activeListeners.delete(name) };
  const node = { isConnected: true, top: 10,
    getBoundingClientRect() { return { top: this.top - scope.scrollTop, bottom: this.top - scope.scrollTop + 20, height: 20 }; },
    contains(other) { return other === this; } };
  const tie = { isConnected: true,
    getBoundingClientRect() { return { top: node.top - scope.scrollTop, bottom: node.top - scope.scrollTop + 40, height: 40 }; } };
  let candidates = [tie, node];
  const second = loadManager({ viewport: scope, candidates: () => candidates, ResizeObserverImpl: Observer,
    requestFrame: callback => { const id = ++frameId; queuedFrames.set(id, callback); return id; },
    cancelFrame: id => queuedFrames.delete(id),
    setTimer: callback => { const id = ++timerId; timers.set(id, callback); return id; },
    clearTimer: id => timers.delete(id) });
  let immediate = 0;
  second.whenIdle(() => { immediate += 1; });
  assert.strictEqual(immediate, 1);
  second.observe(node);
  const initial = second.capture();
  assert.strictEqual(initial.node, node);
  assert.strictEqual(second.preserve(() => { node.top += 15; return "retained"; }), "retained");
  assert.strictEqual(scope.scrollTop, 15);
  assert.strictEqual(queuedFrames.size, 1);
  const originalFrame = [...queuedFrames.keys()][0];
  assert.strictEqual(second.preserve(() => { node.top += 3; return "coalesced"; }), "coalesced");
  assert.strictEqual(scope.scrollTop, 18);
  assert.deepStrictEqual([...queuedFrames.keys()], [originalFrame]);
  node.top += 2;
  const queued = [...queuedFrames.entries()][0];
  queuedFrames.delete(queued[0]);
  queued[1](0);
  assert.strictEqual(scope.scrollTop, 20, "frame restoration handles later layout movement");
  activeListeners.get("touchstart")();
  const userAnchor = second.capture();
  node.top += 7;
  assert.strictEqual(second.restore(userAnchor), false, "active scrolling retains user ownership");
  assert.strictEqual(scope.scrollTop, 20);
  const firstTimer = [...timers.keys()][0];
  activeListeners.get("scroll")();
  assert.strictEqual(timers.has(firstTimer), false);
  assert.strictEqual(timers.size, 1);
  const beforeDispose = second.capture();
  second.unobserve(node);
  candidates = [];
  assert.strictEqual(second.capture(), null, "unobserving the anchored node clears the snapshot");
  candidates = [node];
  second.observe(node);
  const parent = {contains: child => child === node};
  second.observe(parent);
  second.unobserve(parent);
  assert.strictEqual(observer.nodes.has(parent), false);
  assert.strictEqual(observer.nodes.has(node), true);
  candidates = [];
  assert.strictEqual(second.capture(), null, "unobserving an ancestor clears its descendant's anchor");
  candidates = [node];
  second.preserve(() => {});
  assert.strictEqual(queuedFrames.size, 0, "scrolling changes do not queue a later restoration");
  const end = [...timers.entries()][0];
  timers.delete(end[0]);
  end[1]();
  second.preserve(() => {});
  assert.strictEqual(queuedFrames.size, 1);
  second.invalidate();
  assert.strictEqual(queuedFrames.size, 0, "invalidation cancels pending restoration");
  const pointerdown = activeListeners.get("pointerdown");
  pointerdown();
  const lateScrollEnd = timers.values().next().value;
  second.whenIdle(() => assert.fail("dispose should discard queued idle work"));
  second.dispose();
  second.dispose();
  assert.strictEqual(second.capture(), null);
  assert.strictEqual(second.restore(beforeDispose), false);
  second.remember();
  assert.strictEqual(second.preserve(() => "changed after disposal"), "changed after disposal");
  second.whenIdle(() => assert.fail("disposed manager should not run idle work"));
  pointerdown();
  assert.strictEqual(queuedFrames.size, 0);
  assert.strictEqual(timers.size, 0, "a late input callback cannot restart the idle timer");
  lateScrollEnd();
  assert.strictEqual(activeListeners.size, 0);
  assert.strictEqual(observer.disconnected, true);

  const noObserver = loadManager({ viewport: scope, candidates: () => [], ResizeObserverImpl: null,
    requestFrame: () => assert.fail("no anchor to restore"), cancelFrame: () => {}, setTimer: () => 1, clearTimer: () => {} });
  noObserver.observe(node);
  noObserver.unobserve(node);
  assert.strictEqual(noObserver.capture(), null);
  assert.strictEqual(noObserver.restore(), false);
  assert.strictEqual(noObserver.preserve(() => "no anchor"), "no anchor");
  noObserver.dispose();

  const filename = path.join(__dirname, "../../../static/reader/ui/reader-scroll-anchor.js");
  const fallback = {};
  vm.runInNewContext(fs.readFileSync(filename, "utf8"), fallback, { filename });
  assert.strictEqual(typeof fallback.VoiceOfMLReaderScroll.createScrollAnchorManager, "function");
  console.log("reader scroll anchor contracts passed");
}

main();
