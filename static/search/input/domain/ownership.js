// Pure ownership rules shared by startup drafts, IME completion and debounce.
(function () {
  /** @param {string} href @param {string | undefined} key @returns {VoiceOfMLInputDraftOwner} */
  function draft(href, key) { return { href, key, cancelled: false }; }

  /** @param {VoiceOfMLInputDraftOwner | null} owner @param {string} href @param {string | undefined} key */
  function draftIsCurrent(owner, href, key) {
    return (() => { const v = (!owner); return /** @type {any} */ ([() => ((() => { const v = ((() => { const v = (!/** @type {any} */ (owner).cancelled); return /** @type {any} */ ([() => v, () => (/** @type {any} */ (owner).href === href)][Number(Boolean(v))])(); })()); return /** @type {any} */ ([() => v, () => ((() => { const v = (/** @type {any} */ (owner).key === undefined); return /** @type {any} */ ([() => (/** @type {any} */ (owner).key === key), () => v][Number(Boolean(v))])(); })())][Number(Boolean(v))])(); })()), () => v][Number(Boolean(v))])(); })();
  }

  /** @param {number} generation @param {string | null} viewKey @returns {VoiceOfMLInputVisitOwner} */
  function visit(generation, viewKey) { return { generation, viewKey }; }

  /** @param {VoiceOfMLInputVisitOwner} owner @param {number} generation @param {string | null} viewKey */
  function visitIsCurrent(owner, generation, viewKey) {
    return (() => { const v = (owner.generation === generation); return /** @type {any} */ ([() => v, () => ((() => { const v = (owner.viewKey === null); return /** @type {any} */ ([() => (owner.viewKey === viewKey), () => v][Number(Boolean(v))])(); })())][Number(Boolean(v))])(); })();
  }

  globalThis.VoiceOfMLSearchInputOwnership = { draft, draftIsCurrent, visit, visitIsCurrent };
})();
