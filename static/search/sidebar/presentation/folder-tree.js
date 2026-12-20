// Sidebar feature: owns its rendering lifecycle; the host supplies a bounded view and effects.
(function () {
  /** @param {VoiceOfMLFolderTreeDependencies} deps */
  function create(deps) {
    /** @param {string[]} a @param {string[]} b */
    const sameValues = (a, b) => a.length === b.length && a.every((value, index) => value === b[index]);
    let inversionSequence = 0;
    /** @param {readonly unknown[] | null | undefined} children */
    function hasFolderChildren(children) { return !!children?.length; }

/** @param {VoiceOfMLFilterFolder[]} tree @param {Record<string, boolean>} collapsed */
function topFolderBranchState(tree, collapsed) {
  const branches = (tree || []).filter(node => node.lazy || node.children?.length);
  return { enabled: branches.length > 0, expanded: branches.some(node => !collapsed[node.path]) };
}

/** @param {boolean} [loading] */
function updateFolderTreeControls(loading = false) {
  const button = deps.toggleAll;
  if (!button) return;
  const { tree, collapsed } = deps.readView();
  const { enabled, expanded } = !loading ? topFolderBranchState(tree, collapsed) : { enabled: false, expanded: false };
  button.disabled = !enabled;
  button.textContent = expanded ? "收起" : "展开";
  button.setAttribute("aria-expanded", String(expanded));
  button.setAttribute("aria-label", expanded ? "收起所有子目录" : "展开第一层子目录");
  button.title = button.getAttribute("aria-label") || "";
}

/** @param {boolean} collapsed */
function setAllFoldersCollapsed(collapsed) {
  if (!deps.toggleAll || deps.toggleAll.disabled) return;
  const { tree } = deps.readView();
  const stack = [...tree];
  while (stack.length) {
    const node = stack.pop();
    if (!node) continue;
    if (node.path) deps.setCollapsed(node.path, true);
    for (const child of node.children || []) stack.push(child);
  }
  if (!collapsed) {
    for (const root of tree) if (root.path) deps.setCollapsed(root.path, false);
  }
  if (deps.container.contains(document.activeElement)) {
    deps.toggleAll.focus({ preventScroll: true });
  }
  // Bulk layout changes neither select paths nor start a search. Expanding
  // opens only the repository roots; deeper levels stay closed unless opened
  // by hand, so bulk expansion cannot create thousands of rows at once.
  renderFilterFolderTree();
}
function renderFilterFolderTree() {
  cancelFolderTreeRendering();
  folderSelectionMemo = null;
  setupFolderTreeEvents();
  updateFolderTreeControls();
  deps.container.innerHTML = "";
  if (!deps.readView().tree || deps.readView().tree.length === 0) {
    deps.container.innerHTML = '<div style="font-size:12px;color:var(--on-surface-variant);opacity:0.6">暂无目录</div>';
    return;
  }
  renderFilterTreeNodes(deps.container, deps.readView().tree, 0);
}

/** @param {VoiceOfMLFilterFolder} node */
function updateFolderNode(node) {
  if (!deps.container) return;
  const rows = deps.container.querySelectorAll(".filter-folder-item");
  for (const row of rows) {
    const candidate = /** @type {VoiceOfMLFolderElement} */ (row);
    if (candidate._folderNode !== node) continue;
    const selfToggle = candidate.querySelector(".folder-self-toggle");
    if (selfToggle) /** @type {HTMLButtonElement} */ (selfToggle).hidden = !node.showSelfToggle;
    return;
  }
}

function refreshFilterFolderSelectionState() {
  if (!deps.container || !deps.readView().tree || deps.readView().tree.length === 0) return;
  const subtreeSet = getFolderSubtreeSet();
  const selfSet = getFolderSelfSet();
  const lookup = getFolderSelectionLookup(subtreeSet, selfSet);
  // Bulk selection rewrites thousands of rows at once; suppress per-row pill
  // transitions until the next paint instead of starting them en masse.
  deps.container.classList.add("bulk-selecting");
  try {
    /** @type {NodeListOf<VoiceOfMLFolderElement>} */ (deps.container.querySelectorAll(".filter-folder-item")).forEach(function(row) {
      const node = row._folderNode;
      if (node) deps.selection.applyFolderSelectionToNode(node, row, subtreeSet, selfSet, lookup);
    });
  } finally {
    const clearBulk = () => deps.container.classList.remove("bulk-selecting");
    requestAnimationFrame(() => requestAnimationFrame(clearBulk));
  }
}

function setupFolderTreeEvents() {
  const tree = deps.container;
  if (tree._eventsReady) return;
  tree._eventsReady = true;
  tree.addEventListener("change", event => {
    const row = /** @type {VoiceOfMLFolderElement | null} */ (/** @type {HTMLElement} */ (event.target).closest(".filter-folder-item"));
    if (row?._folderNode && /** @type {HTMLElement} */ (event.target).matches('input[type="checkbox"]')) handleFolderCheckboxChange(row._folderNode);
  });
  tree.addEventListener("click", handleFolderTreeClick);
}

/** @param {Event} event */
function handleFolderTreeClick(event) {
  const target = /** @type {HTMLElement} */ (event.target);
  const row = /** @type {VoiceOfMLFolderElement | null} */ (target.closest(".filter-folder-item"));
  if (!row?._folderNode) return;
  const node = row._folderNode;
  if (target.closest(".folder-self-toggle")) {
    event.preventDefault();
    handleFolderSelfToggle(node);
    return;
  }
  const toggle = /** @type {HTMLElement | null} */ (target.closest(".tree-toggle"));
  if (toggle) {
    toggleFolderBranch(row, node, toggle);
    return;
  }
  if (target.closest('input[type="checkbox"]')) return;
  const checkbox = /** @type {HTMLInputElement | null} */ (row.querySelector('input[type="checkbox"]'));
  checkbox?.click();
}

/** @param {VoiceOfMLFolderElement} row @param {VoiceOfMLFilterFolder} node @param {HTMLElement} toggle */
function toggleFolderBranch(row, node, toggle) {
  const children = /** @type {VoiceOfMLFolderElement} */ (row.nextElementSibling);
  const expanding = !!deps.readView().collapsed[node.path];
  const label = folderLabel(node);
  deps.setCollapsed(node.path, !expanding);
  updateFolderTreeControls();
  toggle.setAttribute("aria-expanded", String(expanding));
  toggle.setAttribute('aria-label', (expanding ? '收起子文件夹：' : '展开子文件夹：') + label);
  toggle.title = expanding ? '收起' : '展开';
  if (!expanding) cancelFolderTreeRendering(children);
  else if (node.lazy && !node.children?.length) {
    toggle.classList.toggle("expanded", expanding);
    children.style.display = "block";
    children.inert = false;
    children.innerHTML = '';
    loadLazyFolderBranch(node, children, /** @type {HTMLButtonElement} */ (toggle));
    return;
  } else if (!children._childrenRendered) {
    children.style.display = "block";
    renderFilterTreeNodes(children, node.children || [], children._folderDepth || 0);
  }
  toggleFolderChildrenAnimated(children, toggle, expanding);
}

/** @param {VoiceOfMLFilterFolder} node */
function folderLabel(node) {
  return node.displayPath || node.path;
}

/** @param {VoiceOfMLFilterFolder} node @param {VoiceOfMLFolderElement} children @param {HTMLElement} toggle */
async function loadLazyFolderBranch(node, children, toggle) {
  const tree = deps.readView().tree;
  const token = (children._loadToken = (children._loadToken || 0) + 1);
  folderSelectionMemo = null;
  let loaded = null;
  try { loaded = await deps.loadTree(node); } catch (e) {}
  if (!children.isConnected || deps.readView().tree !== tree || children._loadToken !== token
      || deps.readView().collapsed[node.path]) return;
  if (!Array.isArray(loaded)) {
    children.innerHTML = '<div style="font-size:12px;color:var(--on-surface-variant);opacity:0.6;padding:4px 0">加载失败</div>';
    return;
  }
  node.children = loaded;
  folderSelectionMemo = null;
  node.lazy = false;
  node.hasChildren = loaded.length > 0;
  node.showSelfToggle = !!node.hasDirectFiles && loaded.length > 0;
  // Show only the repository's first level after the tree loads. Deeper levels
  // stay collapsed until opened by hand, avoiding a huge initial DOM.
  initializeFolderTreeCollapsed(loaded, true);
  const row = /** @type {VoiceOfMLFolderElement} */ (children.previousElementSibling);
  const selfToggle = /** @type {HTMLButtonElement} */ (row.querySelector(".folder-self-toggle"));
  selfToggle.hidden = !node.showSelfToggle;
  children._childrenRendered = false;
  children.innerHTML = "";
  updateFolderTreeControls();
  renderFilterTreeNodes(children, node.children, children._folderDepth || 0);
  toggleFolderChildrenAnimated(children, toggle, true);
  refreshFilterFolderSelectionState();
}

/** @param {VoiceOfMLFolderElement} childContainer @param {HTMLElement} toggle @param {boolean} expanding */
function toggleFolderChildrenAnimated(childContainer, toggle, expanding) {
  if (!childContainer || !toggle) return;
  childContainer.getAnimations().forEach(function(animation) { animation.cancel(); });
  toggle.getAnimations().forEach(function(animation) { animation.cancel(); });
  const glyph = toggle.querySelector(".tree-toggle-glyph");
  if (glyph) glyph.getAnimations().forEach(function(animation) { animation.cancel(); });
  const resetChildStyles = function() {
    ["height", "opacity", "transform", "overflow", "transition"].forEach(key => { childContainer.style.removeProperty(key); });
  };
  const stopTransition = function() {
    if (childContainer._transitionCleanup) {
      childContainer.removeEventListener("transitionend", childContainer._transitionCleanup);
      childContainer._transitionCleanup = null;
    }
    if (childContainer._transitionTimer) {
      clearTimeout(childContainer._transitionTimer);
      childContainer._transitionTimer = null;
    }
  };
  stopTransition();
  resetChildStyles();
  if (!expanding && childContainer.contains(document.activeElement)) toggle.focus({ preventScroll: true });
  childContainer.inert = !expanding;
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
    childContainer.style.display = expanding ? 'block' : 'none';
    toggle.classList.toggle('expanded', expanding);
    return;
  }
  const duration = expanding ? 220 : 190;
  const easing = "cubic-bezier(0.22, 1, 0.36, 1)";
  childContainer.style.display = "block";
  const height = childContainer.scrollHeight + "px";
  const setFrame = (/** @type {boolean} */ open) => {
    childContainer.style.height = open ? height : "0px";
    childContainer.style.opacity = open ? "1" : "0";
    childContainer.style.transform = open ? "translateY(0)" : "translateY(-6px)";
  };
  setFrame(!expanding);
  childContainer.style.overflow = "hidden";
  void childContainer.offsetHeight;
  childContainer.style.transition = ["height", "opacity", "transform"].map(key => `${key} ${duration}ms ${easing}`).join(", ");
  setFrame(expanding);
  childContainer._transitionCleanup = function(event) {
    if (event.target !== childContainer || event.propertyName !== "height") return;
    stopTransition();
    resetChildStyles();
    childContainer.style.display = expanding ? "block" : "none";
  };
  childContainer.addEventListener("transitionend", childContainer._transitionCleanup);
  childContainer._transitionTimer = setTimeout(function() {
    if (childContainer._transitionCleanup) childContainer._transitionCleanup({ target: childContainer, propertyName: "height" });
  }, duration + 40);
  toggle.classList.toggle("expanded", expanding);
  if (glyph) {
    glyph.animate([
      { transform: expanding ? "rotate(-45deg)" : "rotate(45deg)" },
      { transform: expanding ? "rotate(45deg)" : "rotate(-45deg)" },
    ], { duration, easing, fill: "forwards" });
  }
}

function getFolderSubtreeSet() {
  return new Set(deps.readView().subtrees || []);
}

/** @param {VoiceOfMLFilterFolder[] | null | undefined} nodes @param {boolean} [collapseAll] */
function initializeFolderTreeCollapsed(nodes, collapseAll = false) {
  for (const node of nodes || []) {
    if (node.path && !(node.path in deps.readView().collapsed)) deps.setCollapsed(node.path, collapseAll || !!node.lazy);
    if (hasFolderChildren(node.children)) initializeFolderTreeCollapsed(node.children, collapseAll);
  }
}

function getFolderSelfSet() {
  return new Set(deps.readView().selfs || []);
}

/** @type {{tree: VoiceOfMLFilterFolder[], subtrees: string[], selfs: string[], lookup: Map<VoiceOfMLFolderSelectionNode, VoiceOfMLFolderSelectionState>, canonical: boolean} | null} */
let folderSelectionMemo = null;

/** @param {Set<string>} subtreeSet @param {Set<string>} selfSet */
function getFolderSelectionLookup(subtreeSet, selfSet) {
  const view = deps.readView();
  if (!folderSelectionMemo || folderSelectionMemo.tree !== view.tree
      || !sameValues(view.subtrees, folderSelectionMemo.subtrees)
      || !sameValues(view.selfs, folderSelectionMemo.selfs)) {
    folderSelectionMemo = { tree: view.tree, subtrees: view.subtrees.slice(), selfs: view.selfs.slice(),
      lookup: deps.selection.createFolderSelectionLookup(view.tree, subtreeSet, selfSet),
      canonical: folderSelectionMemo?.tree === view.tree && folderSelectionMemo.canonical };
  }
  return folderSelectionMemo.lookup;
}

/** @param {VoiceOfMLFilterFolder} node @param {Set<string>} subtreeSet @param {Set<string>} selfSet */
function selectFolderContents(node, subtreeSet, selfSet) {
  if (node.hasDirectFiles) selfSet.add(node.path);
  for (const child of node.children || []) subtreeSet.add(child.path);
}

// Split covering ancestors before removing a branch or its direct files.
/** @param {string} path @param {Set<string>} subtreeSet @param {Set<string>} selfSet @param {boolean} [includeSelf] @param {VoiceOfMLFilterFolder[] | null | undefined} [nodes] */
function splitFolderSelection(path, subtreeSet, selfSet, includeSelf = false, nodes = deps.readView().tree) {
  for (const node of nodes || []) {
    if (!node.isRoot && node.path !== path && !path.startsWith(node.path + "/")) continue;
    if (subtreeSet.has(node.path) && (includeSelf || node.path !== path)) {
      subtreeSet.delete(node.path);
      selectFolderContents(node, subtreeSet, selfSet);
    }
    if (node.path !== path) splitFolderSelection(path, subtreeSet, selfSet, includeSelf, node.children);
  }
}

/** @param {VoiceOfMLFilterFolder} node @param {boolean} enabled @param {Set<string>} subtreeSet @param {Set<string>} selfSet */
function setNodeSubtreeSelection(node, enabled, subtreeSet, selfSet) {
  if (!node) return;
  if (!enabled) splitFolderSelection(node.path, subtreeSet, selfSet);
  const contains = (/** @type {string} */ path) => node.isRoot || path === node.path || path.startsWith(node.path + "/");
  for (const path of subtreeSet) if (contains(path)) subtreeSet.delete(path);
  for (const path of selfSet) if (contains(path)) selfSet.delete(path);
  if (!enabled) return;
  if (!node.isRoot) subtreeSet.add(node.path);
  else selectFolderContents(node, subtreeSet, selfSet);
}

/** @param {Set<string>} subtreeSet @param {Set<string>} selfSet */
function normalizeFolderSelection(subtreeSet, selfSet) {
  const tree = deps.readView().tree;
  const lookup = deps.selection.createFolderSelectionLookup(tree, subtreeSet, selfSet);
  for (const [node, state] of lookup) if (!node.isRoot && state.full) subtreeSet.add(node.path);
  for (const path of subtreeSet) {
    const slash = path.lastIndexOf("/");
    if (slash >= 0 && deps.selection.folderPathCovered(path.slice(0, slash), subtreeSet)) subtreeSet.delete(path);
  }
  for (const path of selfSet) if (deps.selection.folderPathCovered(path, subtreeSet)) selfSet.delete(path);
  return { tree, lookup };
}

/** @param {VoiceOfMLFolderSelectionNode} node @param {string} path @param {VoiceOfMLFolderSelectionNode[] | null | undefined} children */
function childrenFollowFolderPath(node, path, children) {
  if (!children?.length) return true;
  if (!node.isRoot && !node.hasChildren) return false;
  const prefix = path ? path + "/" : "";
  for (const {path: childPath} of children) {
    if (typeof childPath !== "string" || childPath.length <= prefix.length ||
        childPath.lastIndexOf("/") !== prefix.length - 1 || !childPath.startsWith(prefix)) return false;
  }
  return true;
}

/** @param {ReturnType<typeof normalizeFolderSelection>} normalized */
function hasCanonicalSelectionPaths({tree, lookup}) {
  // Inheritance follows tree edges, but pruning follows slash prefixes.
  if (tree.some(node => typeof node.path !== "string" || node.path.includes("/"))) return false;
  const paths = new Set();
  for (const node of lookup.keys()) {
    const { path, children } = node;
    if (typeof path !== "string" || Boolean(node.isRoot) !== !path || paths.has(path)) return false;
    paths.add(path);
    if (!childrenFollowFolderPath(node, path, children)) return false;
  }
  return true;
}

/** @param {Set<string>} subtreeSet @param {Set<string>} selfSet */
function persistFolderSelection(subtreeSet, selfSet) {
  const memo = folderSelectionMemo;
  const canonical = memo?.tree === deps.readView().tree && memo.canonical;
  const before = canonical ? null : { subtrees: Array.from(subtreeSet), selfs: Array.from(selfSet) };
  const normalized = normalizeFolderSelection(subtreeSet, selfSet);
  const { tree } = normalized;
  if (subtreeSet.size > 10000 || selfSet.size > 10000) {
    deps.notify("目录筛选最多支持 10000 项，请缩小选择范围");
    return;
  }
  const subtrees = Array.from(subtreeSet), selfs = Array.from(selfSet);
  const nextMemo = deps.container && tree?.length
    ? { ...normalized, subtrees: subtrees.slice(), selfs: selfs.slice(), canonical: memo?.tree === tree && memo.canonical } : null;
  deps.commitSelection(subtrees, selfs);
  retainCommittedSelectionLookup(memo, nextMemo, before, normalized);
}

/** @param {typeof folderSelectionMemo} memo @param {typeof folderSelectionMemo} nextMemo @param {{subtrees: string[], selfs: string[]} | null} before @param {ReturnType<typeof normalizeFolderSelection>} normalized */
function retainCommittedSelectionLookup(memo, nextMemo, before, normalized) {
  if (!nextMemo || folderSelectionMemo !== memo) return;
  const view = deps.readView();
  if (view.tree !== normalized.tree || !sameValues(nextMemo.subtrees, view.subtrees) || !sameValues(nextMemo.selfs, view.selfs)) return;
  // An unchanged selection needs no topology scan. When normalization changes it,
  // promoted branches already have full descendants and pruned entries stay covered
  // on a canonical tree. A successful proof lasts until render or tree replacement.
  if (!nextMemo.canonical && !(before && sameValues(before.subtrees, nextMemo.subtrees) && sameValues(before.selfs, nextMemo.selfs))) {
    nextMemo.canonical = hasCanonicalSelectionPaths(normalized);
    if (!nextMemo.canonical) return;
  }
  // Self toggles still read the committed sets, not the normalization lookup.
  folderSelectionMemo = nextMemo;
}

/** @param {VoiceOfMLFilterFolder} node @param {ReadonlySet<string>} subtreeSet @param {ReadonlySet<string>} selfSet */
function lazyNodeHasPartialSelection(node, subtreeSet, selfSet) {
  if (!node.lazy || node.children?.length || subtreeSet.has(node.path)) return false;
  for (const path of subtreeSet) if (path.startsWith(node.path + "/")) return true;
  for (const path of selfSet) if (path === node.path || path.startsWith(node.path + "/")) return true;
  return false;
}

/** @param {VoiceOfMLFilterFolder[]} tree @param {ReadonlySet<string>} subtreeSet @param {ReadonlySet<string>} selfSet @param {number} sequence */
async function loadInversionBranches(tree, subtreeSet, selfSet, sequence) {
  /** @type {{node: VoiceOfMLFilterFolder, loaded: VoiceOfMLFilterFolder[]}[]} */
  const loadedBranches = [];
  for (const node of tree) {
    if (!lazyNodeHasPartialSelection(node, subtreeSet, selfSet)) continue;
    let loaded = null;
    try { loaded = await deps.loadTree(node); } catch (e) {}
    if (sequence !== inversionSequence || deps.readView().tree !== tree
        || !sameValues(deps.readView().subtrees, Array.from(subtreeSet))
        || !sameValues(deps.readView().selfs, Array.from(selfSet))) return false;
    if (!Array.isArray(loaded)) return false;
    loadedBranches.push({node, loaded});
  }
  for (const {node, loaded} of loadedBranches) {
    node.children = loaded;
    node.lazy = false;
    node.hasChildren = loaded.length > 0;
    node.showSelfToggle = !!node.hasDirectFiles && loaded.length > 0;
    initializeFolderTreeCollapsed(loaded, true);
  }
  if (loadedBranches.length) folderSelectionMemo = null;
  renderFilterFolderTree();
  return true;
}

/** @param {VoiceOfMLFilterFolder[]} nodes @param {ReadonlySet<string>} subtreeSet @param {ReadonlySet<string>} selfSet @param {Set<string>} nextSubtrees @param {Set<string>} nextSelfs */
function collectInvertedSelection(nodes, subtreeSet, selfSet, nextSubtrees, nextSelfs) {
  for (const node of nodes) {
    const {path, hasDirectFiles, children} = node;
    if (node.lazy && !children?.length) {
      if (deps.selection.folderPathCovered(path, subtreeSet)) continue;
      if (!Array.from(subtreeSet).some(value => value.startsWith(path + "/"))
          && !Array.from(selfSet).some(value => value === path || value.startsWith(path + "/"))) nextSubtrees.add(path);
      continue;
    }
    if (hasDirectFiles && !selfSet.has(path) && !deps.selection.folderPathCovered(path, subtreeSet)) nextSelfs.add(path);
    if (children?.length) collectInvertedSelection(children, subtreeSet, selfSet, nextSubtrees, nextSelfs);
  }
}

/** @type {VoiceOfMLFolderRenderTask[]} */
let folderTreeRenderQueue = [];
let folderTreeControlId = 0;
/** @type {ReturnType<typeof setTimeout> | null} */
let folderTreeRenderTimer = null;
let folderTreeRenderActive = false;
let folderTreeRenderBatch = 32;
let folderTreeRenderBudget = 4;

/** @param {HTMLElement | null} [root] */
function cancelFolderTreeRendering(root = null) {
  folderTreeRenderQueue = folderTreeRenderQueue.filter(task => {
    if (root && !root.contains(task.container)) return true;
    task.container._renderTask = null;
    return false;
  });
  if (!folderTreeRenderQueue.length) { if (folderTreeRenderTimer !== null) clearTimeout(folderTreeRenderTimer); folderTreeRenderTimer = null; }
}

/** @param {VoiceOfMLFolderRenderTask} task */
function retireFolderRenderTask(task) {
  if (task.container.isConnected && task.tree === deps.readView().tree && task.route === deps.readView().routeId) {
    if (task.index !== task.nodes.length) return false;
    task.container._childrenRendered = true;
  }
  task.container._renderTask = null;
  folderTreeRenderQueue.shift();
  return true;
}

/** @param {Set<VoiceOfMLFolderElement>} changed */
function growExpandingFolderBranches(changed) {
  for (const container of changed) if (container._transitionCleanup && !deps.readView().collapsed[container._folderNode?.path || ""]) {
    container.style.height = container.scrollHeight + "px";
  }
}

function drainFolderTreeRendering() {
  if (folderTreeRenderActive) return;
  folderTreeRenderActive = true;
  if (folderTreeRenderTimer !== null) clearTimeout(folderTreeRenderTimer); folderTreeRenderTimer = null;
  const changed = new Set(/** @type {VoiceOfMLFolderElement[]} */ ([]));
  const subtreeSet = getFolderSubtreeSet();
  const selfSet = getFolderSelfSet();
  const lookup = getFolderSelectionLookup(subtreeSet, selfSet);
  const started = performance.now();
  try {
    for (let count = 0; folderTreeRenderQueue.length && count < folderTreeRenderBatch && performance.now() - started < folderTreeRenderBudget; ) {
      const task = folderTreeRenderQueue[0];
      if (!task) break;
      if (retireFolderRenderTask(task)) continue;
      const node = task.nodes[task.index++];
      if (!node) continue;
      appendFilterTreeNode(task.container, node, task.depth, subtreeSet, selfSet, lookup);
      changed.add(task.container); count++;
    }
    growExpandingFolderBranches(changed);
  } finally { folderTreeRenderActive = false; }
  if (folderTreeRenderQueue.length) {
    folderTreeRenderBatch = 128;
    folderTreeRenderBudget = 8;
    folderTreeRenderTimer = setTimeout(drainFolderTreeRendering, 0);
  }
}

/** @param {VoiceOfMLFolderElement} container @param {VoiceOfMLFilterFolder[]} nodes @param {number} depth */
function renderFilterTreeNodes(container, nodes, depth) {
  if (container._renderTask) return;
  container.replaceChildren(); container._childrenRendered = false;
  const task = { container, nodes, depth, index: 0, tree: deps.readView().tree, route: deps.readView().routeId };
  container._renderTask = task; folderTreeRenderQueue.push(task);
  if (!folderTreeRenderActive) {
    folderTreeRenderBatch = 32;
    folderTreeRenderBudget = 4;
    drainFolderTreeRendering();
  }
}

/** @param {VoiceOfMLFilterFolder} node @param {boolean | null | undefined} has @param {boolean} collapsed */
function folderRowMarkup(node, has, collapsed) {
  return (has ? ('<button type="button" class="tree-toggle' + (collapsed ? '' : ' expanded') + '" aria-label="' + (collapsed ? '展开子文件夹' : '收起子文件夹') + '" title="' + (collapsed ? '展开' : '收起') + '"><span class="tree-toggle-glyph" aria-hidden="true"></span></button>') : '<span class="tree-toggle-placeholder"></span>') +
      '<input type="checkbox" value="' + deps.escape(node.path) + '">' +
      '<span class="folder-name" title="' + deps.escape(node.name) + '">' + deps.escape(node.name) + '</span>' +
      '<button type="button" class="folder-self-toggle" data-path="' + deps.escape(node.path) + '"' + (node.showSelfToggle ? '' : ' hidden') + '>本层文件</button>' +
    '<span class="folder-count">' + (node.count || 0).toLocaleString() + '</span>';
}

/** @param {VoiceOfMLFolderElement} container @param {VoiceOfMLFilterFolder} node @param {number} depth @param {Set<string>} subtreeSet @param {Set<string>} selfSet @param {Map<VoiceOfMLFolderSelectionNode, VoiceOfMLFolderSelectionState>} lookup */
function appendFilterTreeNode(container, node, depth, subtreeSet, selfSet, lookup) {
    const has = !!(node.lazy || node.children?.length);
    const row = /** @type {VoiceOfMLFolderElement} */ (document.createElement("div"));
    row.className = "filter-folder-item";
    row.style.setProperty("--fdepth", String(depth));
    const label = folderLabel(node);
    row.dataset.path = label;
    row.dataset.repo = node.repoShort || "";
    row._folderNode = node;
    const collapsed = !!deps.readView().collapsed[node.path];
    row.innerHTML = folderRowMarkup(node, has, collapsed);
    const toggle = row.querySelector(/** @type {"button"} */ (".tree-toggle"));
    row.querySelector('input')?.setAttribute('aria-label', '选择文件夹：' + label);
    row.querySelector('.folder-self-toggle')?.setAttribute('aria-label', '本层文件：' + label);
    toggle?.setAttribute('aria-label', (collapsed ? '展开子文件夹：' : '收起子文件夹：') + label);
    deps.selection.applyFolderSelectionToNode(node, row, subtreeSet, selfSet, lookup);
    container.appendChild(row);
    if (has) appendFolderChildContainer(container, node, depth, collapsed, toggle);
}

/** @param {VoiceOfMLFolderElement} container @param {VoiceOfMLFilterFolder} node @param {number} depth @param {boolean} collapsed @param {Element | null} toggle */
function appendFolderChildContainer(container, node, depth, collapsed, toggle) {
    const childDiv = /** @type {VoiceOfMLFolderElement} */ (document.createElement("div"));
    childDiv.className = "tree-children";
    childDiv.id = 'filter-folder-children-' + ++folderTreeControlId;
    childDiv.inert = collapsed;
    toggle?.setAttribute('aria-controls', childDiv.id);
    childDiv._folderNode = node; childDiv._folderDepth = depth + 1;
    if (collapsed) childDiv.style.display = "none";
    toggle?.setAttribute("aria-expanded", String(!collapsed));
    container.appendChild(childDiv);
    if (collapsed) return;
    if (node.lazy && !node.children?.length) {
      loadLazyFolderBranch(node, childDiv, /** @type {HTMLButtonElement} */ (toggle));
      return;
    }
    renderFilterTreeNodes(childDiv, node.children || [], depth + 1);
}

/** @param {VoiceOfMLFilterFolder} node */
function handleFolderCheckboxChange(node) {
  const subtreeSet = getFolderSubtreeSet();
  const selfSet = getFolderSelfSet();
  const { full } = deps.selection.folderSelectionState(node, subtreeSet, selfSet, getFolderSelectionLookup(subtreeSet, selfSet));
  setNodeSubtreeSelection(node, !full, subtreeSet, selfSet);
  persistFolderSelection(subtreeSet, selfSet);
  refreshFilterFolderSelectionState();
}

/** @param {VoiceOfMLFilterFolder} node */
function handleFolderSelfToggle(node) {
  const subtreeSet = getFolderSubtreeSet();
  const selfSet = getFolderSelfSet();
  splitFolderSelection(node.path, subtreeSet, selfSet, true);
  if (selfSet.has(node.path)) selfSet.delete(node.path);
  else selfSet.add(node.path);
  persistFolderSelection(subtreeSet, selfSet);
  refreshFilterFolderSelectionState();
}

function selectAll() {
    const {tree, subtrees, selfs} = deps.readView();
    if (!tree?.length) return;
    const currentSubtreeSet = new Set(subtrees);
    const currentSelfSet = new Set(selfs);
    const lookup = getFolderSelectionLookup(currentSubtreeSet, currentSelfSet);
    const allSelected = tree.every(node => lookup.get(node)?.full);
    const subtreeSet = new Set(/** @type {string[]} */ ([]));
    const selfSet = new Set(/** @type {string[]} */ ([]));
    if (!allSelected) for (const node of tree) setNodeSubtreeSelection(node, true, subtreeSet, selfSet);
    persistFolderSelection(subtreeSet, selfSet);
    refreshFilterFolderSelectionState();
}
function finishInvertSelection() {
    const { tree } = deps.readView();
    if (!tree?.length) return;
    const nextSubtrees = new Set(/** @type {string[]} */ ([]));
    const nextSelfs = new Set(/** @type {string[]} */ ([]));
    collectInvertedSelection(tree, getFolderSubtreeSet(), getFolderSelfSet(), nextSubtrees, nextSelfs);
    persistFolderSelection(nextSubtrees, nextSelfs);
    refreshFilterFolderSelectionState();
}
function invertSelection() {
    const { tree } = deps.readView();
    if (!tree?.length) return;
    const subtreeSet = getFolderSubtreeSet(), selfSet = getFolderSelfSet();
    const sequence = ++inversionSequence;
    if (tree.some(node => lazyNodeHasPartialSelection(node, subtreeSet, selfSet))) {
      loadInversionBranches(tree, subtreeSet, selfSet, sequence).then(done => {
        if (done && sequence === inversionSequence) finishInvertSelection();
      });
      return;
    }
    finishInvertSelection();
}

/** @param {number} routeId */
function retain(routeId) { for (const task of folderTreeRenderQueue) task.route = routeId; }

    return { render: renderFilterFolderTree, refresh: refreshFilterFolderSelectionState, updateNode: updateFolderNode, updateControls: updateFolderTreeControls, initialize: initializeFolderTreeCollapsed, setAllCollapsed: setAllFoldersCollapsed, persistSelection: persistFolderSelection, selectAll, invertSelection, retain, cancel: cancelFolderTreeRendering, animate: toggleFolderChildrenAnimated, pending: () => folderTreeRenderQueue.length };
  }
  globalThis.VoiceOfMLSidebarFolderTree = { create };
})();
