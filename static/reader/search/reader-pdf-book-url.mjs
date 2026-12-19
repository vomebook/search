// Immutable Reader OCR/book search objects accepted by the PDF search Worker.
const LEGACY_API_ORIGIN = "https://voiceofml-search.hf.space";
/** @returns {string} */
function apiOrigin() {
  const host = /** @type {typeof globalThis & {VoiceOfMLReaderResources?: {apiOrigin?: () => string}}} */ (globalThis);
  const worker = typeof self !== "undefined"
    ? /** @type {{VoiceOfMLReaderResources?: {apiOrigin?: () => string}}} */ (self) : null;
  const resources = host.VoiceOfMLReaderResources || worker?.VoiceOfMLReaderResources;
  if (resources && typeof resources.apiOrigin === "function") {
    try {
      const parsed = new URL(resources.apiOrigin());
      if (parsed.protocol === "http:" || parsed.protocol === "https:") return parsed.origin;
    } catch (_) {}
  }
  return LEGACY_API_ORIGIN;
}

const bookPath = /^objects\/[0-9a-f]{2}\/[0-9a-f]{64}\/(?:(?:[0-9a-f]{16}\/)?ocr\/book-text\.json\.gz|[0-9a-f]{16}\/text\/book-text\.json\.gz)$/;
export const searchPath = /^objects\/[0-9a-f]{2}\/[0-9a-f]{64}\/[0-9a-f]{16}\/text\/search-([0-9]{6})-([0-9]{6})\.json\.gz$/;
/** @param {string} raw @param {string} href @param {RegExp} [pathPattern] */
export function validPdfBookUrl(raw, href, pathPattern = bookPath) {
  const url = new URL(raw, href);
  if (url.username || url.password || url.hash) return false;
  if (url.pathname !== "/api/reader-bucket-resource") return false;
  const origin = new URL(href).origin;
  const path = url.searchParams.get("path");
  return (url.origin === origin || url.origin === apiOrigin() || url.origin === LEGACY_API_ORIGIN) &&
    url.searchParams.getAll("path").length === 1 &&
    [...url.searchParams.keys()].every(key => key === "path") &&
    pathPattern.test(String(path));
}
