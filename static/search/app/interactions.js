// Selection UI and delegated result/sidebar interactions.
function updateSelectionUI() {
  if (!DOM.multiSelectToggle || !DOM.multiActionBar) return;
  var count = Object.keys(selectedIndices).length;
  DOM.multiSelectedCount.textContent = count > 0 ? (STATE.isMobile ? "" : ("已选" + count + "项")) : "";
  updateMobileSelectedCount(count);
  DOM.multiActionBar.style.display = DOM.multiSelectToggle.checked ? "" : "none";
  if (DOM.multiSelectToggle.checked) {
    document.body.classList.add("multiselect");
  } else {
    document.body.classList.remove("multiselect");
    selectedIndices = {};
    lastSelectedIndex = -1;
  }
  updateVisibleSelection();
}

/** @param {number} count */
function updateMobileSelectedCount(count) {
  if (!DOM.mobileSelectedCount) return;
  DOM.mobileSelectedCount.textContent = count > 0 ? "已选" + count : "";
  DOM.mobileSelectedCount.style.display = (STATE.isMobile && DOM.multiSelectToggle.checked && count > 0) ? "inline-block" : "none";
}

function updateVisibleSelection() {
  var cbs = DOM.resultsList.querySelectorAll(/** @type {string} */ (".result-checkbox"));
  for (var ci = 0; ci < cbs.length; ci++) {
    var checkbox = /** @type {HTMLInputElement} */ (cbs[ci]);
    var idx = parseInt(/** @type {string} */ (checkbox.dataset.index));
    checkbox.checked = !!selectedIndices[idx];
    var item = checkbox.closest(".result-item");
    if (item) item.classList.toggle("selected", !!selectedIndices[idx]);
  }
}

/** @type {ReturnType<typeof VoiceOfMLResultInteractions.create> | null} */
let resultInteractions = null;
function getResultInteractions() {
  if (!resultInteractions) resultInteractions = VoiceOfMLResultInteractions.create({
    elements: {
      resultsList: DOM.resultsList, sidebarContent: DOM.sidebarContent,
      multiSelectToggle: DOM.multiSelectToggle, multiCopyLinks: DOM.multiCopyLinks,
      multiBatchDownload: DOM.multiBatchDownload, multiDeselect: DOM.multiDeselect,
      multiSelectAll: DOM.multiSelectAll,
    },
    selection: {
      get indices() { return selectedIndices; }, set indices(value) { selectedIndices = value; },
      get lastIndex() { return lastSelectedIndex; }, set lastIndex(value) { lastSelectedIndex = value; },
    },
    hasRecord: index => !!(STATE.results[index] || resultSnapshots.cloneTask?.snapshot.results[index]),
    selectionRecords: () => resultSnapshots.cloneTask?.snapshot.results || STATE.results,
    resultCount: () => STATE.results.length,
    updateSelectionUI: () => updateSelectionUI(), getSelectedFiles: () => getSelectedFiles(),
    getCopyableLink: link => getCopyableLink(link), startDownloadBatch: items => startDownloadBatch(items),
    showToast: message => showToast(message),
    retryWindowPage(page) {
      if (!resultWindows.current) return false;
      if (resultWindows.current.invalid) restartResultWindow();
      else resultWindows.retryPage(page);
      return true;
    },
    recordForRow: row => row ? resultRowRecords.get(row) : undefined,
    freshReaderLink: record => getResultReaderLink(getResultReaderAction(record), true),
    prepareBrowserReader: url => { if (typeof cacheBrowserReaderMetadata === "function") cacheBrowserReaderMetadata(url); },
    downloadFile: (filename, link, options) => downloadFile(filename, link, options),
    navigateToReader: (url, fromSidebar) => { if (url) navigateToReader(url, undefined, fromSidebar); },
    navigateRepo: (repo, ...path) => {
      const folder = path.join("/");
      if (folder) ROUTER.navigate("repo", repo || null, folder);
      else ROUTER.navigate("repo", repo || null);
    },
    filterFolder: (repo, folder) => selectFolderFromResult(repo, folder),
    filterRepo: repo => selectRepoFromResult(repo),
    currentRepo: () => STATE.browserRepo,
    buildSearchURLParams: options => buildSearchURLParams(options),
    renderBrowser: folder => renderBrowser(folder, browserRenderId),
  });
  return resultInteractions;
}
function setupResultDelegation() { getResultInteractions().installDelegation(); }

// Keep declarations visible to later classic host scripts under isolated type checking.
void { updateSelectionUI, updateMobileSelectedCount, updateVisibleSelection, resultInteractions, getResultInteractions, setupResultDelegation };
