// Shell chrome, theme/mobile state and keyboard shortcuts.
function closeLeftSidebar() { getShell().closeLeftSidebar(); }
function closeRightSidebar() { getShell().closeRightSidebar(); }

/** @type {ReturnType<typeof VoiceOfMLShell.create> | null} */
let shell = null;
function getShell() {
  return shell || (shell = VoiceOfMLShell.create({
    readState: () => ({ isDark: STATE.isDark, isMobile: STATE.isMobile,
      leftSidebarOpen: STATE.leftSidebarOpen, rightSidebarOpen: STATE.rightSidebarOpen }),
    setDark: value => { STATE.isDark = value; },
    setMobile: value => { STATE.isMobile = value; },
    setSidebars: (left, right) => { STATE.leftSidebarOpen = left; STATE.rightSidebarOpen = right; },
    writePreference: writeSearchPreference,
    notifyReaderTheme: isDark => {
      if (readerHost.overlay && readerHost.overlay.contentWindow) readerHost.overlay.contentWindow.postMessage({ type: "voice-reader-theme-state", theme: isDark ? "dark" : "light" }, location.origin);
    },
    updateSidebarHeader, updateSelectionUI,
    scheduleScrollTrack: () => requestAnimationFrame(updateScrollTrack),
    syncURL: () => syncStateToURL(),
    openDrawerHistory: side => rememberSearchDrawerOpen(side),
    closeDrawerHistory: () => closeSearchDrawerHistory(),
    view: VoiceOfMLShellView.create(() => ({ themeBtn: DOM.themeBtn, themeIconLight: DOM.themeIconLight,
      themeIconDark: DOM.themeIconDark, mobileToggleBtn: DOM.mobileToggleBtn,
      mobileIconPhone: DOM.mobileIconPhone, mobileIconDesktop: DOM.mobileIconDesktop,
      leftSidebar: DOM.leftSidebar, rightSidebar: DOM.rightSidebar, hamburgerBtn: DOM.hamburgerBtn,
      settingsBtn: DOM.settingsBtn, overlay: DOM.overlay }), true)
  }));
}
function toggleTheme() { getShell().toggleTheme(); }
function applyTheme() { getShell().applyTheme(); }
function toggleMobile() { getShell().toggleMobile(); }
function applyMobileMode() { getShell().applyMobileMode(); }
function autoDetectMobile() { return window.innerWidth <= 768; }
/** @param {VoiceOfMLShellEvent} [event] */
function toggleLeftSidebar(event) { getShell().toggleLeftSidebar(event); }
/** @param {VoiceOfMLShellEvent} [event] */
function toggleRightSidebar(event) { getShell().toggleRightSidebar(event); }
function updateSidebarVisibility() { getShell().updateSidebarVisibility(); }
let keyboardResultIndex = -1;

/** @param {number} index */
function focusKeyboardResult(index) {
  keyboardResultIndex = Math.max(0, Math.min(index, STATE.results.length - 1));
  const top = getVirtualOffset(keyboardResultIndex);
  const bottom = getVirtualOffset(keyboardResultIndex + 1);
  const viewTop = getResultScrollTop();
  const viewBottom = viewTop + DOM.resultsContainer.clientHeight;
  if (top < viewTop || bottom > viewBottom) {
    setResultScrollTop(top);
  }
  VSCROLL.renderStart = 0;
  VSCROLL.renderEnd = 0;
  renderVisible();
  DOM.resultsList.querySelectorAll(".result-item.keyboard-focus").forEach(function(item) { item.classList.remove("keyboard-focus"); });
  var el = DOM.resultsList.querySelector('.result-item[data-index="' + keyboardResultIndex + '"]');
  if (el) { el.classList.add("keyboard-focus"); /** @type {HTMLElement} */ (el).focus({ preventScroll: true }); }
}

/** @param {KeyboardEvent} event */
function isSearchCompositionKey(event) {
  return event.isComposing || searchComposing || event.keyCode === 229;
}

function escapeSearch() {
  if (STATE.rightSidebarOpen) { closeRightSidebar(); return; }
  if (STATE.leftSidebarOpen) { closeLeftSidebar(); return; }
  if (DOM.searchInput.value) {
    submitSearchQuery("", { clearResults: true, updateInput: true });
    return;
  }
  DOM.searchInput.blur();
}

/** @param {KeyboardEvent} event @param {Element | null} target */
function escapeFocusedSidebar(event, target) {
  if (!target?.closest(".sidebar")) return false;
  event.preventDefault();
  if (target.closest("#right-sidebar")) closeRightSidebar();
  else closeLeftSidebar();
  return true;
}

/** @param {Element | null} target */
function isSearchEditingTarget(target) {
  return (target instanceof HTMLElement && target.isContentEditable) || !!target?.closest("input, textarea, select");
}

/** @param {KeyboardEvent} event @param {Element | null} target */
function handleSearchShortcut(event, target) {
  const { key } = event;
  if (key === "Escape" && escapeFocusedSidebar(event, target)) return;
  if (isSearchEditingTarget(target) && !(target === DOM.searchInput && key === "Escape")) return;
  if (key === "/") {
    event.preventDefault();
    DOM.searchInput.focus();
    DOM.searchInput.select();
  } else if (key === "Escape") escapeSearch();
  else if (key === "b" && (event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    toggleLeftSidebar(event);
  } else handleResultShortcut(event, target);
}

/** @param {KeyboardEvent} event @param {Element | null} target */
function handleResultShortcut(event, target) {
  const { key } = event;
  if (!["Enter", "ArrowDown", "ArrowUp"].includes(key)) return;
  if (target?.closest("button, a, [role='button']") || target?.closest(".sidebar")) return;
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  if (key === "Enter") openKeyboardResult();
  else moveKeyboardResult(event);
}

/** @param {KeyboardEvent} event */
function moveKeyboardResult(event) {
  if (!STATE.results.length) return;
  event.preventDefault();
  const step = event.key === "ArrowDown" ? 1 : -1;
  focusKeyboardResult(keyboardResultIndex < 0 ? 0 : keyboardResultIndex + step);
}

function openKeyboardResult() {
  if (!(keyboardResultIndex >= 0 && keyboardResultIndex < STATE.results.length)) return;
  const record = STATE.results[keyboardResultIndex];
  if (record) openExternalWindow(getRecordLink(record));
  else resultWindows.load(Math.floor(keyboardResultIndex / STATE.pageSize) + 1);
}

function setupKeyboard() {
  document.querySelector('.skip-link')?.addEventListener('click', event => {
    event.preventDefault(); hideSearchHistory();
    if (STATE.isMobile && STATE.rightSidebarOpen) closeRightSidebar();
    else if (STATE.isMobile && STATE.leftSidebarOpen) closeLeftSidebar();
    DOM.resultsContainer.focus({ preventScroll: true });
  });
  document.addEventListener("keydown", function(e) {
    if (e.defaultPrevented || isSearchCompositionKey(e) || readerHost.overlay) return;
    const target = e.target instanceof Element ? e.target : document.activeElement;
    handleSearchShortcut(e, target);
  });
  DOM.searchInput.addEventListener("keydown", function(e) {
    if (isSearchCompositionKey(e)) return;
    if (e.key === "Enter") {
      e.preventDefault();
      submitSearchQuery(DOM.searchInput.value.trim(), { record: true, clearResults: true, blur: true });
    }
  });
}

// Keep declarations visible to later classic host scripts under isolated type checking.
void { closeLeftSidebar, closeRightSidebar, shell, getShell, toggleTheme, applyTheme, toggleMobile, applyMobileMode, autoDetectMobile, toggleLeftSidebar, toggleRightSidebar, updateSidebarVisibility, keyboardResultIndex, focusKeyboardResult, isSearchCompositionKey, escapeSearch, escapeFocusedSidebar, isSearchEditingTarget, handleSearchShortcut, handleResultShortcut, moveKeyboardResult, openKeyboardResult, setupKeyboard };
