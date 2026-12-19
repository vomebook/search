// Preserve the original ID checks, coercions and lazy path-helper lookup.
{
  /**
   * @param {unknown} result
   * @returns {string}
   */
  function resultStableId(result) {
    const record = /** @type {{Id?: unknown, id?: unknown, Repo?: string, File?: string, Extension?: string, Folder?: string[] | null} | null | undefined} */ (result);
    if ((() => { const v = (!record); return /** @type {any} */ ([() => (typeof record !== "object"), () => v][Number(Boolean(v))])(); })()) return "";
    if ((() => { const v = (/** @type {any} */ (record).Id); return /** @type {any} */ ([() => (/** @type {any} */ (record).id), () => v][Number(Boolean(v))])(); })()) return String((() => { const v = (/** @type {any} */ (record).Id); return /** @type {any} */ ([() => (/** @type {any} */ (record).id), () => v][Number(Boolean(v))])(); })());
    return `${(() => { const v = (/** @type {any} */ (record).Repo); return /** @type {any} */ ([() => (""), () => v][Number(Boolean(v))])(); })()}\0${buildRecordRelativePath(/** @type {any} */ (record))}`;
  }
  /** @type {typeof globalThis & {VoiceOfMLSearchIdentity: typeof VoiceOfMLSearchIdentity}} */
  const globals = globalThis;
  globals.VoiceOfMLSearchIdentity = {getResultStableId: resultStableId};
}
