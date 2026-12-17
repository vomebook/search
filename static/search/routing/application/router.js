// Navigation owns URL effects; route application and result ownership stay in the host.
(function () {
  /** @param {VoiceOfMLRouterDependencies} deps */
  function create(deps) {
    function sync() {
      if (deps.readerOpen()) return;
      const state = deps.readState();
      const params = deps.buildParams();
      state.filterRepos.forEach(repo => params.append("repo", VoiceOfMLRoute.repoParamValue(repo)));
      const url = VoiceOfMLRoute.url(params);
      if (deps.currentURL() !== url) deps.replaceURL(url);
      deps.commitAppliedURL(deps.currentURL());
      deps.persistSession();
    }
    return { sync };
  }
  globalThis.VoiceOfMLRouter = { create };
})();
