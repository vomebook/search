// Owns the custom scrollbar and its pointer mapping during a drag.
(function () {
/** @param {SearchVirtualState} VSCROLL @param {SearchScrollbarDependencies} deps */
function create(VSCROLL, deps) {
const { elements: DOM, getResultScrollTop, setResultScrollTop, getVirtualTotalHeight,
  renderVisible, consumeDeferredSearchAppend, maybeLoadNextPage } = deps;

function updateScrollTrack() {
  if (DOM.scrollTrack) {
    DOM.scrollTrack.style.top = DOM.resultsContainer.offsetTop + "px";
    DOM.scrollTrack.style.height = DOM.resultsContainer.clientHeight + "px";
    DOM.scrollTrack.style.bottom = "auto";
    DOM.scrollTrack.style.right = "";
    updateScrollThumb();
  }
}

// Keep the thumb on its frozen pointer mapping while measured rows settle underneath it.
/** @type {number | null} */
let dragThumbScrollTop = null;
function updateScrollThumb() {
  const drag = VSCROLL.dragMetrics;
  const scrollTop = (() => { const v = ((() => { const v = (drag); return /** @type {any} */ ([() => v, () => (dragThumbScrollTop)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (getResultScrollTop())][Number(v === null) + Number(v === undefined)])(); })();
  const scrollHeight = (() => { const v = (drag); return /** @type {any} */ ([() => (getVirtualTotalHeight()), () => (/** @type {any} */ (drag).scrollHeight)][Number(Boolean(v))])(); })();
  const clientHeight = DOM.resultsContainer.clientHeight;
  if ((() => { const v = (scrollHeight <= clientHeight); return /** @type {any} */ ([() => (!DOM.scrollTrack.clientHeight), () => v][Number(Boolean(v))])(); })()) { DOM.scrollTrack.classList.remove("visible"); return; }
  DOM.scrollTrack.classList.add("visible");
  const trackHeight = (() => { const v = (drag); return /** @type {any} */ ([() => (DOM.scrollTrack.clientHeight), () => (/** @type {any} */ (drag).trackHeight)][Number(Boolean(v))])(); })();
  const th = (() => { const v = (drag); return /** @type {any} */ ([() => (Math.max(40, Math.min(trackHeight, (clientHeight / scrollHeight) * trackHeight))), () => (/** @type {any} */ (drag).thumbHeight)][Number(Boolean(v))])(); })();
  const tt = Math.min(1, scrollTop / Math.max(1, scrollHeight - clientHeight)) * (trackHeight - th);
  DOM.scrollThumb.style.height = th + "px";
  DOM.scrollThumb.style.transform = "translateY(" + tt + "px)";
}

let cancelQuickScroll = () => {};
function setupQuickScroll() {
  /** @type {number} */ let startY;
  /** @type {number} */ let startST;
  /** @type {number} */ let dragRange;
  /** @type {number} */ let maxScrollTop;
  let dragFrame = 0;
  /** @type {number | null} */ let pendingScrollTop = null;
  function applyPendingScrollTop() {
    dragFrame = 0;
    if ((() => { const v = (pendingScrollTop === null); return /** @type {any} */ ([() => (!VSCROLL.isDraggingThumb), () => v][Number(Boolean(v))])(); })()) return;
    const delta = /** @type {any} */ (pendingScrollTop) - ((() => { const v = (dragThumbScrollTop); return /** @type {any} */ ([() => v, () => (startST)][Number(v === null) + Number(v === undefined)])(); })());
    dragThumbScrollTop = pendingScrollTop;
    // Use the frozen scale for interior motion, but apply it to the
    // compensated position. Only the endpoints follow the live range.
    const top = (() => { const v = (pendingScrollTop === 0); return /** @type {any} */ ([() => ((() => { const v = (pendingScrollTop === maxScrollTop); return /** @type {any} */ ([() => (getResultScrollTop() + delta), () => (getVirtualTotalHeight() - DOM.resultsContainer.clientHeight)][Number(Boolean(v))])(); })()), () => (0)][Number(Boolean(v))])(); })();
    setResultScrollTop(top);
    pendingScrollTop = null;
    renderVisible();
    updateScrollThumb();
  }
  /** @param {number} value */
  function queueResultScrollTop(value) {
    pendingScrollTop = Math.max(0, Math.min(value, maxScrollTop));
    if (!dragFrame) dragFrame = requestAnimationFrame(applyPendingScrollTop);
  }
  /** @param {number} clientY */
  function beginDrag(clientY) {
    cancelQuickScroll();
    updateScrollTrack();
    const scrollEl = DOM.resultsContainer;
    startY = clientY;
    startST = getResultScrollTop();
    dragRange = Math.max(1, DOM.scrollTrack.clientHeight - DOM.scrollThumb.clientHeight);
    maxScrollTop = Math.max(0, getVirtualTotalHeight() - scrollEl.clientHeight);
    VSCROLL.isDraggingThumb = true;
    VSCROLL.dragMetrics = { scrollHeight: getVirtualTotalHeight(), trackHeight: DOM.scrollTrack.clientHeight, thumbHeight: DOM.scrollThumb.clientHeight };
  }
  function finishDrag() {
    if (dragFrame) cancelAnimationFrame(dragFrame);
    applyPendingScrollTop();
    const finalScrollTop = getResultScrollTop();
    VSCROLL.isDraggingThumb = false;
    // Measure and demand pages at the released viewport, but keep the drag's
    // tight window so offscreen height corrections don't move it on release.
    try { setResultScrollTop(finalScrollTop, true); }
    finally {
      VSCROLL.dragMetrics = null;
      dragThumbScrollTop = null;
    }
    updateScrollTrack();
  }
  /** @param {MouseEvent} e */
  function onMouseMove(e) {
    if (!VSCROLL.isDraggingThumb) return;
    moveDrag(e.clientY);
  }
  /** @param {number} clientY */
  function moveDrag(clientY) {
    queueResultScrollTop(startST + (clientY - startY) / dragRange * maxScrollTop);
  }
  function completeDrag() {
    finishDrag();
    if (!consumeDeferredSearchAppend()) maybeLoadNextPage();
  }
  function onMouseUp() {
    document.removeEventListener("mousemove", onMouseMove);
    document.removeEventListener("mouseup", onMouseUp);
    completeDrag();
  }
  DOM.scrollThumb.addEventListener("mousedown", (e) => {
    beginDrag(e.clientY); e.preventDefault(); e.stopPropagation();
    document.addEventListener("mousemove", onMouseMove);
    document.addEventListener("mouseup", onMouseUp);
  });
  /** @param {TouchEvent} e */
  function onTouchMove(e) {
    if (!VSCROLL.isDraggingThumb) return;
    e.preventDefault();
    const touch = e.touches[0];
    if (touch) moveDrag(touch.clientY);
  }
  function onTouchEnd() {
    document.removeEventListener("touchmove", onTouchMove);
    document.removeEventListener("touchend", onTouchEnd);
    document.removeEventListener("touchcancel", onTouchCancel);
    completeDrag();
  }
  function onTouchCancel() {
    cancelQuickScroll();
    VSCROLL.renderStart = -1;
    VSCROLL.renderEnd = -1;
    renderVisible();
    if (!consumeDeferredSearchAppend()) maybeLoadNextPage();
  }
  DOM.scrollThumb.addEventListener("touchstart", (e) => {
    const touch = e.touches[0];
    if (!touch) return;
    beginDrag(touch.clientY); e.stopPropagation();
    document.addEventListener("touchmove", onTouchMove, { passive: false });
    document.addEventListener("touchend", onTouchEnd);
    document.addEventListener("touchcancel", onTouchCancel);
  });
  cancelQuickScroll = () => {
    if (dragFrame) cancelAnimationFrame(dragFrame);
    dragFrame = 0;
    pendingScrollTop = null;
    VSCROLL.isDraggingThumb = false;
    VSCROLL.dragMetrics = null;
    dragThumbScrollTop = null;
    document.removeEventListener("mousemove", onMouseMove);
    document.removeEventListener("mouseup", onMouseUp);
    document.removeEventListener("touchmove", onTouchMove);
    document.removeEventListener("touchend", onTouchEnd);
    document.removeEventListener("touchcancel", onTouchCancel);
  };
  window.addEventListener("blur", cancelQuickScroll);
  document.addEventListener("visibilitychange", () => { if (document.hidden) cancelQuickScroll(); });
}

return { updateScrollTrack, updateScrollThumb, setup: setupQuickScroll, cancel: () => cancelQuickScroll() };
}

globalThis.VoiceOfMLSearchScrollbar = { create };
})();
