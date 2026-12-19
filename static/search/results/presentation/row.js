// Row markup and clones; cache invalidation and virtual geometry stay in the host.
(function () {
  /** @param {VoiceOfMLResultRowDependencies} deps */
  function create(deps) {
    const { escapeHTML, highlightText, getFileIconType, formatSize, getRecordLink,
      getCopyableLink, getRecordPath, getPreviewLink, readerAction, icons } = deps;
    /** @param {VoiceOfMLResultRecord} rec */
    function recordFileName(rec) {
      return rec.File + ((() => { const v = (rec.Extension); return /** @type {any} */ ([() => (''), () => ('.' + rec.Extension)][Number(Boolean(v))])(); })());
    }
    /** @param {string[]} folders @param {string | undefined} repoShort @param {ReturnType<VoiceOfMLResultRowDependencies["readView"]>} view @param {string} pathSeparator */
    function buildBreadcrumb(folders, repoShort, view, pathSeparator) {
      let prefix = "", breadcrumb = "";
      for (const [index, folder] of folders.entries()) {
        prefix += ((() => { const v = (index); return /** @type {any} */ ([() => (""), () => ("/")][Number(Boolean(v))])(); })()) + ((() => { const v = (folder); return /** @type {any} */ ([() => v, () => ("")][Number(v === null) + Number(v === undefined)])(); })());
        if (!(index in folders)) continue;
        const path = escapeHTML(prefix);
        const folderDisplay = (() => { const v = (view.searchFolders); return /** @type {any} */ ([() => (escapeHTML(folder)), () => (highlightText(folder, view.query))][Number(Boolean(v))])(); })();
        const separator = (() => { const v = (index < folders.length - 1); return /** @type {any} */ ([() => (""), () => (pathSeparator)][Number(Boolean(v))])(); })();
        breadcrumb += `<span role="button" tabindex="0" class="path-folder" aria-label="在文件查看中打开文件夹：${path}" data-folder="${path}" data-repo="${repoShort}">${folderDisplay}${separator}</span>`;
      }
      return breadcrumb;
    }
    /** @param {VoiceOfMLResultRecord} rec @param {number} idx */
    function buildHTML(rec, idx) {
      const view = deps.readView();
      const fileName = escapeHTML(recordFileName(rec));
      const iconType = /** @type {string} */ (getFileIconType(rec.Extension));
      const titleHTML = highlightText(rec.File, view.query);
      const repoShort = escapeHTML(((() => { const v = (rec.Repo); return /** @type {any} */ ([() => (""), () => v][Number(Boolean(v))])(); })()).split("/").pop());
      const sizeStr = formatSize(rec.Size);
      const recordLink = getRecordLink(rec);
      const action = readerAction(rec, recordLink);
      const readerActionUrl = action.url;
      const folders = (() => { const v = (rec.Folder); return /** @type {any} */ ([() => ([]), () => v][Number(Boolean(v))])(); })(), pathSeparator = '<span class="path-sep">/</span>';
      const breadcrumb = buildBreadcrumb(folders, repoShort, view, pathSeparator);
      const repoSeparator = (() => { const v = (folders.length); return /** @type {any} */ ([() => (""), () => (pathSeparator)][Number(Boolean(v))])(); })();
      return (
        '<input type="checkbox" class="result-checkbox" aria-label="选择文件：' + fileName + '" data-index="' + idx + '">' +
        '<div class="result-file-icon" aria-hidden="true">' + ((() => { const v = (icons[iconType]); return /** @type {any} */ ([() => (icons.file), () => v][Number(Boolean(v))])(); })()) + '</div>' +
        '<div class="result-info">' +
          '<div class="result-title">' + titleHTML +
            ((() => { const v = (rec.Extension); return /** @type {any} */ ([() => (''), () => ('<span style="opacity:0.5;font-size:12px">.' + escapeHTML(rec.Extension) + '</span>')][Number(Boolean(v))])(); })()) +
          '</div>' +
          '<div class="result-path"><span role="button" tabindex="0" class="path-folder" aria-label="在文件查看中打开仓库：' + repoShort + '" data-folder="" data-repo="' + repoShort + '">' + repoShort + repoSeparator + '</span>' + breadcrumb + '</div>' +
          '<div class="result-meta">' +
            ((() => { const v = (view.mode === "global"); return /** @type {any} */ ([() => (''), () => ('<button type="button" class="result-repo-tag" aria-label="筛选仓库：' + repoShort + '" data-repo="' + repoShort + '">' + repoShort + '</button>')][Number(Boolean(v))])(); })()) +
            ((() => { const v = (sizeStr); return /** @type {any} */ ([() => (''), () => ('<span class="result-size">' + sizeStr + '</span>')][Number(Boolean(v))])(); })()) +
          '</div>' +
        '</div>' +
        '<div class="result-actions">' +
          '<button class="result-action-btn" aria-label="复制链接：' + fileName + '" data-action="copy" data-link="' + escapeHTML(getCopyableLink(recordLink)) + '">复制链接</button>' +
          '<button class="result-action-btn primary" aria-label="下载：' + fileName + '" data-action="download" data-filename="' + fileName + '" data-link="' + escapeHTML(recordLink) + '">下载</button>' +
          '<a href="' + escapeHTML(getPreviewLink(getRecordPath(rec))) + '" aria-label="仓库查看：' + fileName + '（新窗口）" class="result-action-btn" target="_blank" rel="noopener noreferrer">仓库查看</a>' +
          ((() => { const v = (readerActionUrl); return /** @type {any} */ ([() => (''), () => ('<button class="result-action-btn" aria-label="' + action.label + '：' + fileName + '" data-action="read" data-reader-url="' + escapeHTML(readerActionUrl) + '">' + action.label + '</button>')][Number(Boolean(v))])(); })()) +
        '</div>'
      );
    }
    /** @param {VoiceOfMLResultRecord | null | undefined} rec @param {number} idx */
    function createRow(rec, idx) {
      if (!rec) return deps.placeholder(idx);
      const cache = deps.templates;
      let template = cache.get(idx);
      if (!template) {
        template = document.createElement("div");
        template.className = "result-item" + ((() => { const v = (idx % 2 === 1); return /** @type {any} */ ([() => (""), () => (" is-alt")][Number(Boolean(v))])(); })());
        template.dataset.index = String(idx);
        template.dataset.contentVersion = String(deps.contentVersion());
        template.innerHTML = buildHTML(rec, idx);
        cache.set(idx, template);
        if (cache.size > 240) cache.delete(/** @type {number} */ (cache.keys().next().value));
      } else {
        cache.delete(idx);
        cache.set(idx, template);
      }
      const row = /** @type {HTMLDivElement} */ (template.cloneNode(true));
      row.tabIndex = -1;
      row.setAttribute('role', 'listitem');
      row.setAttribute('aria-label', recordFileName(rec));
      deps.bindRecord(row, rec);
      return row;
    }
    return { buildHTML, createRow };
  }
  globalThis.VoiceOfMLResultRows = { create };
})();
