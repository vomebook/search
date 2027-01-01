// Dataset files that are intentionally not routed to the Reader: archives and
// installers are downloaded, not converted. Every other file type is either
// natively readable or can be resolved through the Reader conversion assets.

export const ARCHIVE_OR_INSTALLER_EXTENSIONS = Object.freeze(new Set([
  "7z", "ace", "apk", "apks", "arj", "bat", "bin", "bz2", "cab", "cmd", "com",
  "dmg", "deb", "exe", "gz", "img", "iso", "jar", "lha", "lzh", "msi", "pkg",
  "ps1", "rar", "rpm", "sit", "sitx", "tar", "tgz", "vbs", "vhd", "vhdx",
  "wim", "xapk", "xz", "z", "zip", "zst"
]));

/** @param {string} extension */
export function isArchiveOrInstallerExtension(extension) {
  return ARCHIVE_OR_INSTALLER_EXTENSIONS.has(String(extension || "").toLowerCase().replace(/^\./, ""));
}
