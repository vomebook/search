// Owns the saved-position offer, scroll intent and result-position editor.
(function () {
/** @param {SearchPositionControlDependencies} deps */
function create(deps) {
const { elements: DOM, getSearchViewKey, getResultScrollTop, returnToSavedPosition,
  backToSearchTop, jumpToSearchResult, updateCurrentResultPosition } = deps;

/** @type {SearchPosition | null} */
let returnPositionTarget = null;
/** @type {{key: string, last: number, distance: number, until: number} | null} */
let positionControlScroll = null;

function getReturnPositionTarget(key = getSearchViewKey()) {
  return (() => { const v = (returnPositionTarget?.key === key); return /** @type {any} */ ([() => (null), () => (returnPositionTarget)][Number(Boolean(v))])(); })();
}

/** @param {SearchPosition | null} [position] */
function setReturnPositionTarget(position = null) {
  // Pin a copy so ordinary position saves cannot move the offered destination.
  returnPositionTarget = (() => { const v = (position); return /** @type {any} */ ([() => (null), () => ({ ...position })][Number(Boolean(v))])(); })();
}

function resetPositionControlScroll() {
  positionControlScroll = { key: getSearchViewKey(), last: getResultScrollTop(), distance: 0, until: 0 };
}

/** @param {string} key @param {boolean} [updateControls] */
function prepareReturnPosition(key, updateControls = true) {
  resetPositionControlScroll();
  const saved = deps.getSavedPosition(key);
  setReturnPositionTarget((() => { const v = ((() => { const v = (VoiceOfMLPositionPolicy.validPosition(saved)); return /** @type {any} */ ([() => v, () => ((() => { const v = (/** @type {any} */ (saved).index > 0); return /** @type {any} */ ([() => (/** @type {any} */ (saved).offset > 0), () => v][Number(Boolean(v))])(); })())][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => (null), () => (saved)][Number(Boolean(v))])(); })());
  if (updateControls) updateSearchPositionControls();
}

function updateSearchPositionControls() {
  if (!getReturnPositionTarget()) setReturnPositionTarget();
  if (DOM.returnToPositionBtn) DOM.returnToPositionBtn.hidden = (() => { const v = (!returnPositionTarget); return /** @type {any} */ ([() => (deps.isRestoring()), () => v][Number(Boolean(v))])(); })();
  if (DOM.backToTopBtn) DOM.backToTopBtn.hidden = (() => { const v = (!deps.hasResults()); return /** @type {any} */ ([() => (getResultScrollTop() <= 0), () => v][Number(Boolean(v))])(); })();
  if (DOM.positionRestoreStatus) DOM.positionRestoreStatus.hidden = !deps.isRestoring();
}

/** @param {Event} event */
function notePositionScrollIntent(event) {
  if ((() => { const v = ((() => { const v = (event.type === "keydown"); return /** @type {any} */ ([() => v, () => (event instanceof KeyboardEvent)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => ((() => { const v = ((() => { const v = ((() => { const v = (/** @type {any} */ (event).isComposing); return /** @type {any} */ ([() => (event.defaultPrevented), () => v][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => (!["ArrowDown", "ArrowUp", "PageDown", "PageUp", "Home", "End", " "].includes(/** @type {any} */ (event).key)), () => v][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => ((() => { const v = (event.target instanceof Element); return /** @type {any} */ ([() => v, () => (/** @type {any} */ (event.target).closest("input, textarea, select, button, a, [contenteditable]"))][Number(Boolean(v))])(); })()), () => v][Number(Boolean(v))])(); })())][Number(Boolean(v))])(); })()) return;
  if ((() => { const v = (!positionControlScroll); return /** @type {any} */ ([() => (/** @type {any} */ (positionControlScroll).key !== getSearchViewKey()), () => v][Number(Boolean(v))])(); })()) resetPositionControlScroll();
  if (positionControlScroll) positionControlScroll.until = Date.now() + 1500;
}

function updateReturnPositionOnScroll() {
  const progress = positionControlScroll;
  if (progress?.key !== getSearchViewKey()) return;
  const top = getResultScrollTop();
  if (Date.now() <= progress.until) progress.distance += Math.abs(top - progress.last);
  progress.last = top;
  if ((() => { const v = (!deps.isRestoring()); return /** @type {any} */ ([() => v, () => (progress.distance > Math.max(1200, DOM.resultsContainer.clientHeight * 2))][Number(Boolean(v))])(); })()) {
    setReturnPositionTarget();
    updateSearchPositionControls();
  }
}

function setupSearchPositionControls() {
  // Also relocate the control when an existing client still has the older shell.
  const positionActions = DOM.returnToPositionBtn?.parentElement;
  if ((() => { const v = (positionActions); return /** @type {any} */ ([() => v, () => (DOM.positionRestoreStatus)][Number(Boolean(v))])(); })()) /** @type {any} */ (positionActions).append(/** @type {any} */ (DOM.positionRestoreStatus));
  for (const type of ["wheel", "touchstart", "touchmove", "pointerdown"]) {
    DOM.resultsContainer.addEventListener(type, notePositionScrollIntent, { passive: true });
    DOM.scrollTrack.addEventListener(type, notePositionScrollIntent, { passive: true });
  }
  document.addEventListener("keydown", notePositionScrollIntent);
  DOM.resultsContainer.addEventListener("scroll", updateReturnPositionOnScroll, { passive: true });
  DOM.returnToPositionBtn?.addEventListener("click", returnToSavedPosition);
  DOM.backToTopBtn.addEventListener("click", backToSearchTop);
  DOM.retryPositionBtn.addEventListener("click", deps.retryPosition);

  /** @type {{key: string, value: string} | null} */
  let edit = null;
  const editButton = document.getElementById('edit-result-position');
  if (!editButton) return;
  editButton.addEventListener('click', () => {
    DOM.currentResultPosition.hidden = false;
    editButton.hidden = true;
    DOM.currentResultPosition.focus({ preventScroll: true });
  });
  DOM.currentResultPosition?.addEventListener("focus", event => {
    const target = /** @type {HTMLInputElement} */ (event.target);
    edit = { key: getSearchViewKey(), value: target.value };
    target.select();
  });
  DOM.currentResultPosition?.addEventListener("keydown", event => {
    if ((() => { const v = (event.isComposing); return /** @type {any} */ ([() => (event.keyCode === 229), () => v][Number(Boolean(v))])(); })()) return;
    if ((() => { const v = (event.key === "Enter"); return /** @type {any} */ ([() => (event.key === "Escape"), () => v][Number(Boolean(v))])(); })()) {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape") edit = null;
      /** @type {HTMLInputElement} */ (event.target).blur();
      editButton.focus({ preventScroll: true });
    }
  });
  DOM.currentResultPosition?.addEventListener("blur", event => {
    const previous = edit;
    edit = null;
    const target = /** @type {HTMLInputElement} */ (event.target);
    target.hidden = true;
    editButton.hidden = false;
    if ((() => { const v = ((() => { const v = (previous); return /** @type {any} */ ([() => v, () => (/** @type {any} */ (previous).key === getSearchViewKey())][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (/** @type {any} */ (previous).value !== target.value)][Number(Boolean(v))])(); })())
      jumpToSearchResult(target.value.trim());
    else updateCurrentResultPosition();
  });
}

return { setup: setupSearchPositionControls, getReturnPositionTarget, setReturnPositionTarget,
  prepareReturnPosition, updateSearchPositionControls,
  get target() { return returnPositionTarget; } };
}

globalThis.VoiceOfMLSearchPositionControls = { create };
})();
