// Build result identities from record fields with a lazy path-helper lookup.
{
  /**
   * @param {unknown} result
   * @returns {string}
   */
  function resultStableId(result) {
    const record = /** @type {{Repo?: string, File?: string, Extension?: string, Folder?: string[] | null, Storage?: string} | null | undefined} */ (result);
    if (!record || typeof record !== "object") return "";
    return `${record.Repo || ""}\0${buildRecordRelativePath(record)}`;
  }
  /** @type {typeof globalThis & {VoiceOfMLSearchIdentity: typeof VoiceOfMLSearchIdentity}} */
  const globals = globalThis;
  globals.VoiceOfMLSearchIdentity = {getResultStableId: resultStableId};
}
