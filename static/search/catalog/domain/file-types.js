// Preserve the established extension order and icon selection for search results.
// The host retains the original const bindings and lookup function. Do not
// freeze the values or replace the object prototype: both are observable.
{
  const orderedExtensions = [
    "pdf", "djvu",
    "txt", "md",
    "epub", "mobi", "azw", "azw3", "fb2", "fbz", "chm",
    "doc", "docx", "odt", "rtf", "wps", "caj", "kdh", "nh", "pdz",
    "xls", "xlsx", "csv", "ods", "ppt", "pptx", "pps", "odp", "ps",
    "jpg", "jpeg", "png", "gif", "bmp", "tif", "tiff", "webp", "psd",
    "html", "htm", "mht", "mhtml", "markdown", "vcf", "ini",
    "mp3", "wav", "m4a", "aac", "flac", "mpga", "wma", "asf", "ape", "amr",
    "mp4", "m4v", "mov", "flv", "f4v", "rm", "rmvb", "mkv", "avi", "mpg", "mpeg", "mts", "ts", "wmv", "asx", "swf",
  ];
  const fileIconMap = /** @type {Record<string, string | object>} */ ({
    pdf: "pdf", txt: "text", mht: "text",
    epub: "book", mobi: "book", azw: "book", azw3: "book", fb2: "book", fbz: "book", djvu: "pdf", djv: "pdf", chm: "book", caj: "book", kdh: "book", nh: "book", pdz: "book", ccrd: "book", bha: "book",
    doc: "doc", docx: "doc", odt: "doc", rtf: "doc", wps: "doc",
    ppt: "ppt", pptx: "ppt", pps: "ppt", odp: "ppt",
    xls: "xls", xlsx: "xls", ods: "xls", csv: "xls",
    jpg: "image", jpeg: "image", png: "image", gif: "image", tif: "image", tiff: "image",
    bmp: "image", webp: "image", svg: "image", psd: "image",
    html: "code", htm: "code", mhtml: "text", aspx: "code", css: "code", js: "code", xml: "code",
    json: "code", ini: "code", bat: "code",
    mp4: "video", m4v: "video", mov: "video", flv: "video", swf: "video", asx: "video", rm: "video", rmvb: "video",
    wmv: "video", mpg: "video", mpeg: "video", mkv: "video", avi: "video", mts: "video", ts: "video", f4v: "video",
    mp3: "audio", wav: "audio", wma: "audio", asf: "audio", ape: "audio", m4a: "audio", aac: "audio", amr: "audio", flac: "audio", mpga: "audio",
    iso: "archive", msi: "archive", dat: "archive", zip: "archive", rar: "archive", "7z": "archive", tar: "archive", gz: "archive", tgz: "archive", bz2: "archive", tbz: "archive", tbz2: "archive", xz: "archive", txz: "archive", zst: "archive", lz: "archive", lzma: "archive", lzh: "archive", lha: "archive", ace: "archive", arj: "archive", cab: "archive", cpio: "archive", z: "archive", jar: "archive", war: "archive", apk: "archive", xpi: "archive", crx: "archive", deb: "archive", rpm: "archive", dmg: "archive", pkg: "archive", xar: "archive", zipx: "archive", alz: "archive", egg: "archive",
    exe: "exe", db: "database", itf: "database",
    url: "text", vcf: "text", hhc: "text",
    ps: "pdf", md: "markdown", markdown: "markdown",
  });
  /** @type {typeof globalThis & {VoiceOfMLSearchFileTypes: typeof VoiceOfMLSearchFileTypes}} */
  const globals = globalThis;
  globals.VoiceOfMLSearchFileTypes = {orderedExtensions, fileIconMap};
}
