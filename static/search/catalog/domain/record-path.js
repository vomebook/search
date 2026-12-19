// Original dataset paths retain their final extension and encode each segment
// independently; slashes remain separators for both sites' existing URLs.
{
  /** @param {{File?: string, Extension?: string, Folder?: string[] | null}} rec @returns {string} */
  function relativeRecordPath(rec) {
    const filename = (() => { const v = (rec.File); return /** @type {any} */ ([() => (""), () => v][Number(Boolean(v))])(); })();
    const extension = (() => { const v = (rec.Extension); return /** @type {any} */ ([() => (""), () => v][Number(Boolean(v))])(); })();
    const fullName = (() => { const v = (extension); return /** @type {any} */ ([() => (filename), () => (filename + "." + extension)][Number(Boolean(v))])(); })();
    const folders = (() => { const v = (Array.isArray(rec.Folder)); return /** @type {any} */ ([() => ([]), () => (rec.Folder)][Number(Boolean(v))])(); })();
    return (() => { const v = (folders.length > 0); return /** @type {any} */ ([() => (fullName), () => (folders.join("/") + "/" + fullName)][Number(Boolean(v))])(); })();
  }

  /** @param {string | null | undefined} path @returns {string} */
  function encodedRecordPath(path) {
    return String((() => { const v = (path); return /** @type {any} */ ([() => (""), () => v][Number(Boolean(v))])(); })()).split("/").map(encodeURIComponent).join("/");
  }

  /** @type {typeof globalThis & {buildRecordRelativePath: typeof buildRecordRelativePath, encodeRecordPath: typeof encodeRecordPath}} */
  const globals = globalThis;
  globals.buildRecordRelativePath = relativeRecordPath;
  globals.encodeRecordPath = encodedRecordPath;
}
