// Shell transitions use a bounded state snapshot; the app owns preferences and routing.
(function () {
  /** @param {VoiceOfMLShellDependencies} deps */
  function create(deps) {
    const view = deps.view;

    function applyTheme() {
      const { isDark } = deps.readState();
      view.applyTheme(isDark);
      deps.notifyReaderTheme(isDark);
    }

    function toggleTheme() {
      const ripple = view.startThemeTransition(deps.readState().isDark);
      deps.setDark(!deps.readState().isDark);
      applyTheme();
      deps.writePreference("theme", (() => { const v = (deps.readState().isDark); return /** @type {any} */ ([() => ("light"), () => ("dark")][Number(Boolean(v))])(); })());
      view.finishThemeTransition(ripple);
    }

    function updateSidebarVisibility() { view.updateSidebarVisibility(deps.readState()); }

    function applyMobileMode() {
      const { isMobile } = deps.readState();
      view.applyMobileMode(isMobile);
      deps.setSidebars(!isMobile, false);
      updateSidebarVisibility();
      view.finishMobileMode();
      deps.updateSidebarHeader();
      deps.updateSelectionUI();
      deps.scheduleScrollTrack();
    }

    function toggleMobile() {
      deps.setMobile(!deps.readState().isMobile);
      applyMobileMode();
      deps.writePreference("mobileMode", (() => { const v = (deps.readState().isMobile); return /** @type {any} */ ([() => ("desktop"), () => ("mobile")][Number(Boolean(v))])(); })());
    }

    function closeLeftSidebar() {
      deps.setSidebars(false, deps.readState().rightSidebarOpen);
      if (deps.collapseLeftSidebar) deps.collapseLeftSidebar();
      else view.collapseLeftSidebar();
      updateSidebarVisibility();
      deps.syncURL();
    }

    function closeRightSidebar() {
      deps.setSidebars(deps.readState().leftSidebarOpen, false);
      updateSidebarVisibility();
      deps.syncURL();
    }

    /** @param {VoiceOfMLShellEvent} [event] */
    function toggleLeftSidebar(event) {
      const state = deps.readState();
      if (state.leftSidebarOpen) return closeLeftSidebar();
      deps.setSidebars(true, (() => { const v = (state.isMobile); return /** @type {any} */ ([() => (state.rightSidebarOpen), () => (false)][Number(Boolean(v))])(); })());
      updateSidebarVisibility();
      deps.updateSidebarHeader();
      deps.syncURL();
      if ((() => { const v = (event?.detail === 0); return /** @type {any} */ ([() => (event?.type === 'keydown'), () => v][Number(Boolean(v))])(); })()) view.focusSidebar('left');
    }

    /** @param {VoiceOfMLShellEvent} [event] */
    function toggleRightSidebar(event) {
      const state = deps.readState();
      if (state.rightSidebarOpen) return closeRightSidebar();
      deps.setSidebars((() => { const v = (state.isMobile); return /** @type {any} */ ([() => (state.leftSidebarOpen), () => (false)][Number(Boolean(v))])(); })(), true);
      updateSidebarVisibility();
      deps.syncURL();
      if ((() => { const v = (event?.detail === 0); return /** @type {any} */ ([() => (event?.type === 'keydown'), () => v][Number(Boolean(v))])(); })()) view.focusSidebar('right');
    }

    return { toggleTheme, applyTheme, toggleMobile, applyMobileMode, toggleLeftSidebar,
      toggleRightSidebar, closeLeftSidebar, closeRightSidebar, updateSidebarVisibility };
  }
  globalThis.VoiceOfMLShell = { create };
})();
