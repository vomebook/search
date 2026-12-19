// Own the virtual render/measurement lifecycle and logical scroll segment.
(function () {
const segmentHeight = 1000000;
/** @param {SearchVirtualState} VSCROLL @param {SearchVirtualDependencies} deps */
function create(VSCROLL, deps) {
const { elements: DOM, updateCurrentResultPosition, maybeLoadNextPage, updateScrollThumb,
  updateScrollTrack, ensureResultWindowPages, updateVisibleSelection, animateVisibleResultRows,
  rememberDisplayedSearchView, cancelQuickScroll, activateSearchView, clearResultTemplateCache,
  getHeightMeasurementKey, getResultStableId } = deps;
/** @type {SearchVirtualScroll} */
const scroll = { origin: 0, target: null };
/** @type {number | null} */
let releasedDragTop = null;
const heights = VoiceOfMLVirtualHeights.create(VSCROLL, deps);
const { getVirtualTotalHeight, getVirtualOffset, findVirtualIndex, ensureVirtualHeights } = heights;
const { getResultScrollOrigin, layoutResultScrollSegment, reconcileVirtualRows } = VoiceOfMLVirtualRows.create(VSCROLL, scroll, {
  elements: DOM, total: deps.total, recordForRow: deps.recordForRow,
  resetKeyboardIndex: deps.resetKeyboardIndex, ensureResultTemplateCache: deps.ensureResultTemplateCache,
  createResultRow: deps.createResultRow, getResultScrollTop, getVirtualOffset, findVirtualIndex
});
function getResultScrollTop() {
  return (() => { const v = (scroll.target); return /** @type {any} */ ([() => v, () => (scroll.origin + DOM.resultsContainer.scrollTop)][Number(v === null) + Number(v === undefined)])(); })();
}

/** @param {number} value @param {boolean} [restoreWindow] */
function setResultScrollTop(value, restoreWindow = false) {
  const total = getVirtualTotalHeight(), viewport = DOM.resultsContainer.clientHeight;
  const target = Math.max(0, Math.min(value, Math.max(0, total - viewport)));
  const physical = target - scroll.origin;
  if ((() => { const v = ((() => { const v = (!restoreWindow); return /** @type {any} */ ([() => v, () => (physical >= 0)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (physical <= DOM.resultsContainer.scrollHeight - viewport)][Number(Boolean(v))])(); })()) {
    // Native scrolling rounds subpixels. Round toward the requested row so
    // an exact boundary cannot land on the previous record after restoration.
    DOM.resultsContainer.scrollTop = Math.ceil(physical);
    updateCurrentResultPosition();
    return;
  }
  if (restoreWindow) {
    // Seed restored windows without velocity overscan from the position jump.
    VSCROLL.lastScrollTop = target;
    VSCROLL.lastScrollTime = 0;
    VSCROLL.scrollVelocity = 0;
    releasedDragTop = null;
  }
  scroll.target = target;
  VSCROLL.renderStart = -1; VSCROLL.renderEnd = -1;
  try { renderVisible(); } finally { scroll.target = null; }
  if ((() => { const v = ((() => { const v = (restoreWindow); return /** @type {any} */ ([() => v, () => (VSCROLL.dragMetrics)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (!VSCROLL.isDraggingThumb)][Number(Boolean(v))])(); })()) releasedDragTop = getResultScrollTop();
  updateCurrentResultPosition();
}

function scheduleVirtualRender(scrollIntent = false) {
  const afterScroll = scrollIntent === true;
  if (afterScroll && !VSCROLL.renderAfterScroll) {
    VSCROLL.renderAfterScroll = true;
    if (!VSCROLL.isDraggingThumb) maybeLoadNextPage();
  }
  if (VSCROLL.renderFrame) return;
  VSCROLL.renderFrame = requestAnimationFrame(() => {
    VSCROLL.renderFrame = 0;
    const scrollTrackUpdated = renderVisible();
    if (VSCROLL.renderAfterScroll) {
      VSCROLL.renderAfterScroll = false;
      if (!scrollTrackUpdated) {
        if (VSCROLL.isDraggingThumb) updateScrollThumb();
        else updateScrollTrack();
      }
    }
  });
}

/** @param {number} len */
function prepareRenderViewport(len) {
  const container = DOM.resultsContainer;
  const scrollTop = getResultScrollTop();
  const viewH = container.clientHeight;
  const estimate = (() => { const v = (VSCROLL.estimatedHeight); return /** @type {any} */ ([() => (60), () => v][Number(Boolean(v))])(); })();
  const overscanItems = Math.max(10, Math.floor(viewH / estimate));
  const now = performance.now();
  const previousScrollTop = VSCROLL.lastScrollTop;
  const elapsed = (() => { const v = (VSCROLL.lastScrollTime); return /** @type {any} */ ([() => (16), () => (Math.max(1, now - VSCROLL.lastScrollTime))][Number(Boolean(v))])(); })();
  const instantVelocity = Math.abs(scrollTop - previousScrollTop) / elapsed;
  VSCROLL.scrollVelocity = VSCROLL.scrollVelocity * 0.7 + instantVelocity * 0.3;
  VSCROLL.lastScrollTime = now;
  const tightWindow = VSCROLL.isDraggingThumb || !!VSCROLL.dragMetrics;
  const extraScreens = tightWindow ? 0 : Math.min(3, Math.floor(VSCROLL.scrollVelocity / 1.5));
  const baseOverscanPx = overscanItems * estimate;
  const velocityOverscanPx = extraScreens * viewH;
  const scrollingDown = scrollTop >= previousScrollTop;
  VSCROLL.scrollDirection = (() => { const v = (scrollingDown); return /** @type {any} */ ([() => (-1), () => (1)][Number(Boolean(v))])(); })();
  VSCROLL.lastScrollTop = scrollTop;
  return { len, scrollTop, viewH, tightWindow, baseOverscanPx, velocityOverscanPx, scrollingDown };
}

/** @param {ReturnType<typeof prepareRenderViewport>} viewport */
function requestSafeWindow({ len, scrollTop, viewH, tightWindow, baseOverscanPx }) {
  // A scroll event from drag compensation must not widen the released
  // window. Normal overscan resumes as soon as the viewport actually moves.
  if ((() => { const v = (releasedDragTop !== null); return /** @type {any} */ ([() => v, () => (Math.abs(scrollTop - /** @type {any} */ (releasedDragTop)) > 1)][Number(Boolean(v))])(); })()) releasedDragTop = null;
  const safePadding = releasedDragTop !== null ? 0 : tightWindow ? viewH * 0.35 : baseOverscanPx * 0.35;
  const safeStart = findVirtualIndex(Math.max(0, scrollTop - safePadding));
  const safeEnd = Math.min(len, findVirtualIndex(scrollTop + viewH + safePadding) + 1);
  ensureResultWindowPages(safeStart, safeEnd);
  updateCurrentResultPosition();
  return { safeStart, safeEnd };
}

/** @param {ReturnType<typeof prepareRenderViewport>} viewport */
function requestOverscanWindow({ len, scrollTop, viewH, tightWindow, scrollingDown, baseOverscanPx, velocityOverscanPx }) {
  let beforePx, afterPx;
  if (tightWindow) {
    beforePx = afterPx = viewH * 0.35;
  } else if (scrollingDown) {
    beforePx = baseOverscanPx;
    afterPx = baseOverscanPx * 2 + velocityOverscanPx;
  } else {
    beforePx = baseOverscanPx * 2 + velocityOverscanPx;
    afterPx = baseOverscanPx;
  }
  const start = findVirtualIndex(Math.max(0, scrollTop - beforePx));
  let end = Math.min(len, findVirtualIndex(scrollTop + viewH + afterPx) + 1);
  if ((() => { const v = (end - start < 10); return /** @type {any} */ ([() => v, () => (len > 10)][Number(Boolean(v))])(); })()) end = Math.min(start + 30, len);
  if ((() => { const v = (deps.pendingEntrance()); return /** @type {any} */ ([() => v, () => (start === 0)][Number(Boolean(v))])(); })()) end = Math.min(len, Math.max(end, 30));
  ensureResultWindowPages(start, end);
  return { start, end };
}

/** @param {ReturnType<SearchVirtualDependencies['results']>} items @param {number} start @param {number} end
 * @param {number} totalH @param {ReturnType<typeof prepareRenderViewport>} viewport */
function renderWindow(items, start, end, totalH, { len, scrollTop, viewH }) {
  VSCROLL.renderStart = start;
  VSCROLL.renderEnd = end;
  const topH = getVirtualOffset(start);
  const endH = getVirtualOffset(end);
  const bottomH = Math.max(0, totalH - endH);
  const anchorIndex = findVirtualIndex(scrollTop);
  const anchor = { index: anchorIndex, offset: scrollTop - getVirtualOffset(anchorIndex) };
  reconcileVirtualRows(items, start, end, topH, bottomH, viewH);
  if ((() => { const v = (DOM.multiSelectToggle); return /** @type {any} */ ([() => v, () => (/** @type {any} */ (DOM.multiSelectToggle).checked)][Number(Boolean(v))])(); })()) updateVisibleSelection();
  if (VSCROLL.isDraggingThumb) {
    // A provisional bottom made of estimated rows can shrink by multiple
    // viewports. Settle it during the drag, keeping the last row reachable.
    const atBottom = scrollTop >= totalH - viewH - 1;
    if (measureRenderedHeights(start, end, anchor, atBottom)) {
      // If the first batch shrank, fill the tight overscan again before
      // displaying it under the thumb, so release doesn't discover new rows.
      const correctedTop = getResultScrollTop();
      if ((() => { const v = ((() => { const v = (start > 0); return /** @type {any} */ ([() => v, () => (correctedTop - viewH * 0.35 < getVirtualOffset(start) - 1)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => ((() => { const v = (end < len); return /** @type {any} */ ([() => v, () => (correctedTop + viewH * 1.35 > getVirtualOffset(end) + 1)][Number(Boolean(v))])(); })()), () => v][Number(Boolean(v))])(); })()) {
        VSCROLL.renderStart = -1;
        VSCROLL.renderEnd = -1;
        if (renderVisible()) return true;
      }
    }
  }
  // Correct the rendered window before paint, using one content anchor.
  // A deferred measurement can otherwise run against another window/query.
  if (measureHeights(start, end, anchor)) {
    VSCROLL.renderStart = -1;
    VSCROLL.renderEnd = -1;
    scheduleVirtualRender();
  }
  updateScrollTrack();
  if (deps.pendingEntrance()) {
    deps.consumeEntrance();
    animateVisibleResultRows();
  }
  return true;
}

/** @param {ReturnType<SearchVirtualDependencies['results']>} items */
function renderEmptyWindow(items) {
  if ((() => { const v = (VSCROLL.renderStart !== 0); return /** @type {any} */ ([() => (VSCROLL.renderEnd !== 0), () => v][Number(Boolean(v))])(); })()) {
    // Validation can replace a nonempty preview in place. Reconcile the
    // old rows and spacers to remove stale records and their actions.
    reconcileVirtualRows(items, 0, 0, 0, 0, DOM.resultsContainer.clientHeight);
    VSCROLL.renderStart = VSCROLL.renderEnd = 0;
  }
  updateScrollTrack();
  return true;
}

function renderVisible() {
  const items = deps.results();
  const len = (() => { const v = (deps.hasWindow()); return /** @type {any} */ ([() => (items.length), () => (deps.windowTotal())][Number(Boolean(v))])(); })();
  ensureVirtualHeights(len);
  if (len === 0) return renderEmptyWindow(items);
  const viewport = prepareRenderViewport(len);
  const { scrollTop, viewH } = viewport;
  const totalH = getVirtualOffset(len);
  const segmentNeedsRecenter = getResultScrollOrigin(totalH, scrollTop, viewH) !== scroll.origin;
  const needsLayout = segmentNeedsRecenter || scroll.target !== null;
  const { safeStart, safeEnd } = requestSafeWindow(viewport);
  if (!deps.pendingEntrance() && !needsLayout
      && VSCROLL.renderStart <= safeStart && VSCROLL.renderEnd >= safeEnd) return false;
  const { start, end } = requestOverscanWindow(viewport);
  if (start === VSCROLL.renderStart && end === VSCROLL.renderEnd && !needsLayout) return false;
  return renderWindow(items, start, end, totalH, viewport);
}

function resetVirtualScrollState() {
  scroll.origin = 0;
  scroll.target = null;
  releasedDragTop = null;
  rememberDisplayedSearchView();
  cancelQuickScroll();
  if (VSCROLL.renderFrame) cancelAnimationFrame(VSCROLL.renderFrame);
  VSCROLL.renderFrame = 0;
  VSCROLL.renderAfterScroll = false;
  activateSearchView();
  VSCROLL.renderStart = 0;
  VSCROLL.renderEnd = 0;
  VSCROLL.heights = [];
  VSCROLL.sparseHeights = (() => { const v = (!!deps.hasWindow()); return /** @type {any} */ ([() => (!!deps.cloning()), () => v][Number(Boolean(v))])(); })();
  VSCROLL.heightBase = (() => { const v = (VSCROLL.estimatedHeight); return /** @type {any} */ ([() => (60), () => v][Number(Boolean(v))])(); })();
  VSCROLL.heightTree = [];
  VSCROLL.heightsDirty = true;
  VSCROLL.lastScrollTop = 0;
  VSCROLL.lastScrollTime = 0;
  VSCROLL.scrollVelocity = 0;
  VSCROLL.scrollDirection = 1;
  VSCROLL.estimateMeasurementKey = "";
  clearResultTemplateCache();
  updateScrollTrack();
}

/** @param {number} previousLength @param {number} topH @param {number} endH @param {number} logicalTop */
function canKeepWindowAfterAppend(previousLength, topH, endH, logicalTop) {
  const viewH = DOM.resultsContainer.clientHeight, estimate = (() => { const v = (VSCROLL.estimatedHeight); return /** @type {any} */ ([() => (60), () => v][Number(Boolean(v))])(); })();
  const buffer = 2 * Math.max(10, Math.floor(viewH / estimate)) * estimate + 3 * viewH;
  return (() => { const v = ((() => { const v = ((() => { const v = ((() => { const v = ((() => { const v = (!deps.hasWindow()); return /** @type {any} */ ([() => v, () => (previousLength < deps.results().length)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (VSCROLL.renderEnd < previousLength)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (topH <= logicalTop)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (endH >= logicalTop + viewH)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (getVirtualOffset(previousLength) > logicalTop + viewH + buffer)][Number(Boolean(v))])(); })();
}

function isRenderWindowInvalid() {
  return (() => { const v = (VSCROLL.renderStart < 0); return /** @type {any} */ ([() => (VSCROLL.renderEnd <= VSCROLL.renderStart), () => v][Number(Boolean(v))])(); })();
}

function refreshVirtualAfterAppend(updateView = true) {
  if ((() => { const v = ((() => { const v = (updateView); return /** @type {any} */ ([() => v, () => (!deps.restoring())][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (deps.loadedPage() >= 1)][Number(Boolean(v))])(); })()) rememberDisplayedSearchView();
  const previousLength = VSCROLL.heights.length;
  ensureVirtualHeights(deps.results().length);
  const topSpacer = /** @type {HTMLElement | null} */ (DOM.resultsList.querySelector(".virtual-spacer-top"));
  const bottomSpacer = /** @type {HTMLElement | null} */ (DOM.resultsList.querySelector(".virtual-spacer-bottom"));
  if ((() => { const v = ((() => { const v = (!topSpacer); return /** @type {any} */ ([() => (!bottomSpacer), () => v][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => (isRenderWindowInvalid()), () => v][Number(Boolean(v))])(); })()) {
    VSCROLL.renderStart = -1;
    VSCROLL.renderEnd = -1;
    if (updateView) scheduleVirtualRender();
    return;
  }
  const topH = getVirtualOffset(VSCROLL.renderStart);
  const endH = getVirtualOffset(VSCROLL.renderEnd);
  const totalH = getVirtualTotalHeight();
  const logicalTop = getResultScrollTop(), previousOrigin = scroll.origin;
  layoutResultScrollSegment(/** @type {any} */ (topSpacer), /** @type {any} */ (bottomSpacer), topH, endH, totalH, logicalTop);
  if (previousOrigin !== scroll.origin) DOM.resultsContainer.scrollTop = logicalTop - scroll.origin;
  if (updateView) {
    if (canKeepWindowAfterAppend(previousLength, topH, endH, logicalTop)) {
      updateScrollTrack();
      return;
    }
    // Coalesce page arrival with a pending scroll render when possible.
    VSCROLL.renderStart = -1;
    VSCROLL.renderEnd = -1;
    scheduleVirtualRender();
  }
}

function ensureVirtualViewportCovered() {
  if (isRenderWindowInvalid()) return;
  const viewTop = getResultScrollTop();
  const viewBottom = viewTop + DOM.resultsContainer.clientHeight;
  if ((() => { const v = ((() => { const v = (VSCROLL.renderStart > 0); return /** @type {any} */ ([() => v, () => (viewTop < getVirtualOffset(VSCROLL.renderStart) - 1)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => ((() => { const v = (VSCROLL.renderEnd < VSCROLL.heights.length); return /** @type {any} */ ([() => v, () => (viewBottom > getVirtualOffset(VSCROLL.renderEnd) + 1)][Number(Boolean(v))])(); })()), () => v][Number(Boolean(v))])(); })()) {
    // Let the scroll RAF perform the single DOM update for this frame. A
    // synchronous render here would duplicate layout and height measurement.
    VSCROLL.renderStart = -1;
    VSCROLL.renderEnd = -1;
  }
}

/** @param {number} [start] @param {number} [end] @param {{index: number, offset: number} | null} [anchor] */
function measureHeights(start = VSCROLL.renderStart, end = VSCROLL.renderEnd, anchor = null) {
  if (VSCROLL.isDraggingThumb || start !== VSCROLL.renderStart || end !== VSCROLL.renderEnd) return false;
  const top = getResultScrollTop();
  const index = anchor ? anchor.index : findVirtualIndex(top);
  return measureRenderedHeights(start, end, anchor || { index, offset: top - getVirtualOffset(index) });
}

/** @param {string} rowMeasureKey */
function collectRowMeasurements(rowMeasureKey) {
  const results = deps.results();
  const els = /** @type {NodeListOf<HTMLElement>} */ (DOM.resultsList.querySelectorAll(".result-item"));
  /** @type {[number, number][]} */
  const measurements = [];
  let measuredSum = 0;
  let measuredCount = 0;
  for (let i = 0; i < els.length; i++) {
    const idx = parseInt(/** @type {string} */ (/** @type {HTMLElement} */ (els[i]).dataset.index));
    if (!results[idx]) continue;
    if ((() => { const v = ((() => { const v = (!Number.isInteger(idx)); return /** @type {any} */ ([() => (idx < 0), () => v][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => (idx >= VSCROLL.heights.length), () => v][Number(Boolean(v))])(); })()) continue;
    if ((() => { const v = (VSCROLL.measuredRowKeys[idx] === rowMeasureKey); return /** @type {any} */ ([() => v, () => (/** @type {any} */ ((VSCROLL.heights[idx])) > 0)][Number(Boolean(v))])(); })()) {
      measuredSum += /** @type {number} */ (VSCROLL.heights[idx]);
      measuredCount++;
      continue;
    }
    const height = /** @type {HTMLElement} */ (els[i]).getBoundingClientRect().height;
    if (height <= 0) continue;
    measurements.push([idx, height]);
    measuredSum += height;
    measuredCount++;
    VSCROLL.measuredRowKeys[idx] = rowMeasureKey;
    deps.recordMeasurement();
    VSCROLL.heightCache.set(getResultStableId(results[idx]), { height, measurementKey: rowMeasureKey });
  }
  return { measurements, measuredSum, measuredCount };
}

/** @param {[number, number][]} measurements */
function applyRowMeasurements(measurements) {
  let changed = false;
  for (const [idx, height] of measurements) {
    if (VSCROLL.heights[idx] !== height) {
      const prev = (() => { const v = ((() => { const v = (VSCROLL.heights[idx]); return /** @type {any} */ ([() => (VSCROLL.estimatedHeight), () => v][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => (60), () => v][Number(Boolean(v))])(); })();
      VSCROLL.heights[idx] = height;
      if (!VSCROLL.heightsDirty && VSCROLL.heightTree.length === VSCROLL.heights.length + 1) {
        VoiceOfMLSearchHeightIndex.fenwickAdd(VSCROLL.heightTree, idx + 1, height - prev);
      } else {
        VSCROLL.heightsDirty = true;
      }
      changed = true;
    }
  }
  return changed;
}

/** @param {number} start @param {string} rowMeasureKey @param {number} measuredSum @param {number} measuredCount */
function updateHeightEstimate(start, rowMeasureKey, measuredSum, measuredCount) {
  if ((() => { const v = ((() => { const v = ((() => { const v = (VSCROLL.isDraggingThumb); return /** @type {any} */ ([() => (VSCROLL.sparseHeights), () => v][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => (measuredCount <= 10), () => v][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => (VSCROLL.estimateMeasurementKey === rowMeasureKey), () => v][Number(Boolean(v))])(); })()) return false;
  VSCROLL.estimateMeasurementKey = rowMeasureKey;
  const nextEstimate = measuredSum / measuredCount;
  if (!(Math.abs(nextEstimate - VSCROLL.estimatedHeight) > 1)) return false;
  VSCROLL.estimatedHeight = nextEstimate;
  // Seed estimates at the top only. Rescaling the entire unseen list
  // from each new window moves the thumb and can clamp scrollTop to bottom.
  if ((() => { const v = (getResultScrollTop() !== 0); return /** @type {any} */ ([() => (start !== 0), () => v][Number(Boolean(v))])(); })()) return false;
  for (let index = 0; index < VSCROLL.heights.length; index++) {
    if (!VSCROLL.measuredRowKeys[index]) VSCROLL.heights[index] = nextEstimate;
  }
  VSCROLL.heightsDirty = true;
  return true;
}

/** @param {number} start @param {number} end @param {{index: number, offset: number}} anchor */
function measureRenderedHeights(start, end, anchor, pinBottom = false) {
  const rowMeasureKey = getHeightMeasurementKey();
  const measureKey = [rowMeasureKey, start, end].join(":");
  if (VSCROLL.measuredWindowKey === measureKey) return false;
  const { measurements, measuredSum, measuredCount } = collectRowMeasurements(rowMeasureKey);
  let changed = applyRowMeasurements(measurements);
  if (updateHeightEstimate(start, rowMeasureKey, measuredSum, measuredCount)) changed = true;
  VSCROLL.measuredWindowKey = measureKey;
  if (changed) {
    refreshVirtualAfterAppend(false);
    const height = (() => { const v = (VSCROLL.heights[anchor.index]); return /** @type {any} */ ([() => (VSCROLL.heightBase), () => v][Number(Boolean(v))])(); })();
    const viewport = DOM.resultsContainer.clientHeight;
    const maxTop = Math.max(0, getVirtualTotalHeight() - viewport);
    const target = (() => { const v = (pinBottom); return /** @type {any} */ ([() => (Math.max(0, Math.min(maxTop, getVirtualOffset(anchor.index) + Math.min(anchor.offset, height - 1)))), () => (maxTop)][Number(Boolean(v))])(); })();
    if (Math.abs(getResultScrollTop() - target) > 0.5) setResultScrollTop(target);
    VSCROLL.lastScrollTop = getResultScrollTop();
  }
  return changed;
}
return { ...heights, getResultScrollTop, setResultScrollTop, scheduleVirtualRender, renderVisible, resetVirtualScrollState, refreshVirtualAfterAppend, ensureVirtualViewportCovered, measureHeights };
}
globalThis.VoiceOfMLVirtualResults = { create, segmentHeight };
})();
