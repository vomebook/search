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
  return returnPositionTarget?.key === key ? returnPositionTarget : null;
}

/** @param {SearchPosition | null} [position] */
function setReturnPositionTarget(position = null) {
  // Pin a copy so ordinary position saves cannot move the offered destination.
  returnPositionTarget = position ? { ...position } : null;
}

function resetPositionControlScroll() {
  positionControlScroll = { key: getSearchViewKey(), last: getResultScrollTop(), distance: 0, until: 0 };
}

/** @param {string} key @param {boolean} [updateControls] */
function prepareReturnPosition(key, updateControls = true) {
  resetPositionControlScroll();
  const saved = deps.getSavedPosition(key);
  setReturnPositionTarget(VoiceOfMLPositionPolicy.validPosition(saved) && (saved.index > 0 || saved.offset > 0) ? saved : null);
  if (updateControls) updateSearchPositionControls();
}

function updateSearchPositionControls() {
  if (!getReturnPositionTarget()) setReturnPositionTarget();
  if (DOM.returnToPositionBtn) DOM.returnToPositionBtn.hidden = !returnPositionTarget || deps.isRestoring();
  if (DOM.backToTopBtn) DOM.backToTopBtn.hidden = !deps.hasResults() || getResultScrollTop() <= 0;
  if (DOM.positionRestoreStatus) DOM.positionRestoreStatus.hidden = !deps.isRestoring();
}

/** @param {Event} event */
function notePositionScrollIntent(event) {
  if (event.type === "keydown" && event instanceof KeyboardEvent && (event.isComposing || event.defaultPrevented ||
      !["ArrowDown", "ArrowUp", "PageDown", "PageUp", "Home", "End", " "].includes(event.key) ||
      (event.target instanceof Element && event.target.closest("input, textarea, select, button, a, [contenteditable]")))) return;
  if (!positionControlScroll || positionControlScroll.key !== getSearchViewKey()) resetPositionControlScroll();
  if (positionControlScroll) positionControlScroll.until = Date.now() + 1500;
}

function updateReturnPositionOnScroll() {
  const progress = positionControlScroll;
  if (progress?.key !== getSearchViewKey()) return;
  const top = getResultScrollTop();
  if (Date.now() <= progress.until) progress.distance += Math.abs(top - progress.last);
  progress.last = top;
  if (!deps.isRestoring() && progress.distance > Math.max(1200, DOM.resultsContainer.clientHeight * 2)) {
    setReturnPositionTarget();
    updateSearchPositionControls();
  }
}

function setupSearchPositionControls() {
  // Also relocate the control when an existing client still has the older shell.
  const positionActions = DOM.returnToPositionBtn?.parentElement;
  if (positionActions && DOM.positionRestoreStatus) positionActions.append(DOM.positionRestoreStatus);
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
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter" || event.key === "Escape") {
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
    if (previous && previous.key === getSearchViewKey() && previous.value !== target.value)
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
