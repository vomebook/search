// Markup-only sidebar presentation. Fetching, cancellation, state, events and
// DOM assignment remain with the host so first-paint timing is unchanged.
(function () {
/**
 * @typedef {{name: string, path?: string, count?: number}} FolderEntry
 * @typedef {{name: string, ext?: string, size?: number | string | null}} FileEntry
 * @typedef {{folders?: FolderEntry[] | null, files?: FileEntry[] | null}} BrowserEntries
 * @typedef {{escape: (value: unknown) => string | undefined, formatSize: (value: number | string | null | undefined) => string | object | undefined,
 *   iconType: (extension: string | undefined) => string | object, name: (entry: FileEntry) => string,
 *   link: (repo: string, path: string, entry: FileEntry) => string,
 *   reader: (entry: FileEntry, repo: string, path: string) => string,
 *   icon: (type: string | object) => string}} BrowserPorts
 */

/** @param {FolderEntry} entry @param {string} icon @param {BrowserPorts} ports */
function folderMarkup(entry, icon, ports) {
  const label = ports.escape(entry.name);
  const path = (() => { const v = (entry.path); return /** @type {any} */ ([() => (''), () => v][Number(Boolean(v))])(); })();
  return '<button type="button" class="browser-item" aria-label="打开文件夹：' + label +
    '" data-type="folder" data-path="' + ports.escape(path) + '">' + icon +
    '<span class="browser-name">' + label + '</span><span class="browser-count">' +
    ((() => { const v = (entry.count); return /** @type {any} */ ([() => (0), () => v][Number(Boolean(v))])(); })()).toLocaleString() + '</span></button>';
}

/** @param {FileEntry} entry @param {string} repo @param {string} path @param {BrowserPorts} ports */
function fileMarkup(entry, repo, path, ports) {
  const type = ports.iconType(entry.ext);
  const size = ports.formatSize(entry.size);
  const name = ports.name(entry);
  const label = ports.escape(name);
  const link = ports.link(repo, (() => { const v = (path); return /** @type {any} */ ([() => (''), () => v][Number(Boolean(v))])(); })(), entry);
  const reader = ports.reader(entry, repo, path);
  const icon = ports.icon(type);
  let html = '<div class="browser-item" role="group" aria-label="' + label + '" data-type="file"';
  html += ' data-filename="' + label + '" data-link="' + ports.escape(link) + '"';
  if (reader) html += ' data-reader-url="' + ports.escape(reader) + '"';
  html += '>' + icon + '<button type="button" class="browser-name" aria-label="' +
    ((() => { const v = (reader); return /** @type {any} */ ([() => ('下载文件：'), () => ('打开阅读器：')][Number(Boolean(v))])(); })()) + label + '">' + label + '</button>' +
    '<button type="button" class="browser-action" aria-label="下载：' + label +
    '" data-download="1">下载</button>' + ((() => { const v = (size); return /** @type {any} */ ([() => (''), () => ('<span class="browser-size">' + size + '</span>')][Number(Boolean(v))])(); })()) + '</div>';
  return html;
}

/**
 * @param {BrowserEntries} data
 * @param {string} repo
 * @param {string} path
 * @param {BrowserPorts} ports
 * @returns {string}
 */
function browserMarkup(data, repo, path, ports) {
  const icon = ports.icon('folder');
  let html = '';
  // The Pages host re-reads the arrays at every indexed iteration.
  for (let index = 0; index < ((() => { const v = (data.folders); return /** @type {any} */ ([() => ([]), () => v][Number(Boolean(v))])(); })()).length; index++)
    html += folderMarkup(/** @type {FolderEntry} */ (/** @type {FolderEntry[]} */ (data.folders)[index]), icon, ports);
  for (let index = 0; index < ((() => { const v = (data.files); return /** @type {any} */ ([() => ([]), () => v][Number(Boolean(v))])(); })()).length; index++)
    html += fileMarkup(/** @type {FileEntry} */ (/** @type {FileEntry[]} */ (data.files)[index]), repo, path, ports);
  return html;
}

/** @type {typeof globalThis & {VoiceOfMLSearchSidebarRender: typeof VoiceOfMLSearchSidebarRender}} */
const globals = globalThis;
globals.VoiceOfMLSearchSidebarRender = {browserMarkup};
})();
