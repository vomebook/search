// Search view identity, independent of DOM, storage, networking and clocks.
// The host supplies its own sort and legacy serialization callbacks.
(function () {
  /**
   * @typedef {{mode: string, repoFull: string | null, query: string, filterMinSize: number | null,
   *   filterMaxSize: number | null, searchFolders: boolean, exact: boolean,
   *   useLocalMode?: boolean, pageSize: number, filterRepos: string[], filterExtensions: string[],
   *   filterFolderSelfs: string[], filterFolderSubtrees: string[]}} SearchViewState
   * @typedef {{key: string, scalars: (string | number | boolean | null | undefined)[], filters: string[][]}} SearchViewMemo
   * @typedef {{mode: string, repo: string, query: string, repos: string[], extensions: string[],
   *   folders: {self: string[], subtree: string[]}, plainFolders: [], minSize: number | null,
   *   maxSize: number | null, sort: string, searchFolders: boolean, exact: boolean, pageSize: number,
   *   useLocalMode?: boolean | undefined}} SearchViewProjection
   * @typedef {{readonly state: SearchViewState, readonly surface: 'pages' | 'space', readonly getSort: () => string}} SearchViewSource
   * @typedef {(current: readonly (string | number | boolean | null | undefined)[], saved: readonly (string | number | boolean | null | undefined)[] | null | undefined) => boolean} Compare
   */

  /** @param {SearchViewState} state @param {'pages' | 'space'} surface @param {() => string} getSort */
  function scalarsOf(state, surface, getSort) {
    /** @type {(string | number | boolean | null | undefined)[]} */
    const values = [state.mode, (() => { const v = (state.repoFull); return /** @type {any} */ ([() => (""), () => v][Number(Boolean(v))])(); })(), (() => { const v = (state.query); return /** @type {any} */ ([() => (""), () => v][Number(Boolean(v))])(); })(), state.filterMinSize,
      state.filterMaxSize, getSort(), state.searchFolders, state.exact];
    if (surface === "pages") values.push(state.useLocalMode);
    values.push(state.pageSize);
    return values;
  }

  /** @param {SearchViewState} state */
  function filtersOf(state) {
    return [state.filterRepos, state.filterExtensions, state.filterFolderSelfs, state.filterFolderSubtrees];
  }

  /** @param {string[]} values @param {'pages' | 'space'} surface */
  function sortedValues(values, surface) {
    return ((() => { const v = (surface === "pages"); return /** @type {any} */ ([() => ([...values]), () => (values.slice())][Number(Boolean(v))])(); })()).sort();
  }

  /** @param {SearchViewState} state @param {'pages' | 'space'} surface @param {() => string} getSort */
  function projectionOf(state, surface, getSort) {
    /** @type {Omit<SearchViewProjection, 'pageSize'>} */
    const common = {
      mode: state.mode,
      repo: (() => { const v = (state.repoFull); return /** @type {any} */ ([() => (""), () => v][Number(Boolean(v))])(); })(),
      query: (() => { const v = (state.query); return /** @type {any} */ ([() => (""), () => v][Number(Boolean(v))])(); })(),
      repos: sortedValues(state.filterRepos, surface),
      extensions: sortedValues(state.filterExtensions, surface),
      folders: {self: sortedValues(state.filterFolderSelfs, surface), subtree: sortedValues(state.filterFolderSubtrees, surface)},
      // Keep the serialized key compatible with saved search positions.
      plainFolders: [],
      minSize: state.filterMinSize,
      maxSize: state.filterMaxSize,
      sort: getSort(),
      searchFolders: state.searchFolders,
      exact: state.exact,
    };
    // Keep both property insertion order and getter evaluation order.
    return (() => { const v = (surface === "pages"); return /** @type {any} */ ([() => ({...common, pageSize: state.pageSize}), () => ({...common, useLocalMode: state.useLocalMode, pageSize: state.pageSize})][Number(Boolean(v))])(); })();
  }

  /**
   * Return the original memo on a hit; callers decide when to replace it.
   * @param {() => SearchViewSource} getSource
   * @param {() => SearchViewMemo | null} getPrevious
   * @param {() => Compare} getCompare
   * @param {() => (projection: SearchViewProjection) => string} getEncoder
   * @returns {SearchViewMemo}
   */
  function resolve(getSource, getPrevious, getCompare, getEncoder) {
    const {state, surface, getSort} = getSource();
    const scalars = scalarsOf(state, surface, getSort);
    const filters = filtersOf(state);
    const previous = getPrevious();
    if ((() => { const v = ((() => { const v = (previous); return /** @type {any} */ ([() => v, () => (getCompare()(scalars, /** @type {any} */ (previous).scalars))][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => (filters.every((values, index) => getCompare()(values, /** @type {SearchViewMemo} */ (getPrevious()).filters[index])))][Number(Boolean(v))])(); })()) return /** @type {SearchViewMemo} */ (getPrevious());
    const key = getEncoder()(projectionOf(state, surface, getSort));
    return {key, scalars, filters: filters.map(values => values.slice())};
  }

  /** @type {typeof globalThis & {VoiceOfMLSearchViewKey: typeof VoiceOfMLSearchViewKey}} */
  const globals = globalThis;
  globals.VoiceOfMLSearchViewKey = {resolve};
})();
