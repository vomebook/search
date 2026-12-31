// Dataset-specific Reader rules for VoiceOfML/WengeArchives.
//
// The archive publishes cleaned Markdown posts beside an `附件/` directory.
// Links copied out of Hugging Face often retain `?download=true`; normalize
// those links so the Reader can open the same dataset file through its proxy.

export const WENGEARCHIVES_REPOSITORY = "VoiceOfML/WengeArchives";

const WENGEARCHIVES_DATASET_PATH =
  /^\/datasets\/VoiceOfML\/WengeArchives\/(?:resolve|raw)\/[^/]+\/.+/;
const DATASET_DOWNLOAD_VALUES = new Set(["", "1", "true"]);

/** @param {URL} url @returns {URL | null} */
export function normalizeWengeArchivesDatasetUrl(url) {
  if (
    url.protocol !== "https:" ||
    !["huggingface.co", "hf-mirror.com"].includes(url.hostname) ||
    url.port ||
    url.username ||
    url.password ||
    !WENGEARCHIVES_DATASET_PATH.test(url.pathname)
  ) {
    return null;
  }
  if (url.search) {
    const params = [...url.searchParams];
    if (
      !params.length ||
      params.some(([key, value]) =>
        key !== "download" || !DATASET_DOWNLOAD_VALUES.has(value.toLowerCase()))
    ) {
      return null;
    }
  }
  const normalized = new URL(url.href);
  normalized.search = "";
  return normalized;
}
