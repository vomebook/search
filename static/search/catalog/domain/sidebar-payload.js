// Compact static sidebar data retains the site's original root-relative paths.
(function () {
  /** @param {unknown} value @param {string} [path] */
  function normalize(value, path = "") {
    path = path || "";
    if (!value || typeof value !== "object") return value;
    const data = /** @type {CatalogSidebarPayload} */ (value);
    if (Array.isArray(data.repos)) return data;
    return {
      repo: data.repo || "",
      path: data.path || path,
      folders: (data.folders || []).map(function(item) {
        var name = item.n || "";
        return { name: name, path: path ? path + "/" + name : name, count: item.c || 0 };
      }),
      files: (data.files || []).map(function(item) {
        const storage = item.p || item.storage || "";
        return {
          name: item.n || "", ext: item.e || "",
          size: item.s === undefined ? "" : item.s, link: "",
          ...(typeof storage === "string" && storage ? { storage: storage } : {}),
        };
      }),
      ...(Array.isArray(data.tree) ? { tree: data.tree } : {}),
    };
  }

  /** @param {unknown} value @param {string} [fallbackPath] @returns {CatalogSidebarTreeNode | null} */
  function normalizeTree(value, fallbackPath = "") {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const data = /** @type {Record<string, unknown>} */ (value);
    const name = typeof data.name === "string" ? data.name : "";
    if (!name) return null;
    const path = typeof data.path === "string" ? data.path : fallbackPath;
    const rawChildren = Array.isArray(data.children) ? data.children : [];
    const children = [];
    for (const child of rawChildren) {
      const normalized = normalizeTree(child, "");
      if (normalized) children.push(normalized);
    }
    const count = typeof data.count === "number" && Number.isFinite(data.count) ? data.count : 0;
    return {
      ...(data.isRoot === true ? { isRoot: true } : {}),
      name, path, count,
      hasDirectFiles: data.hasDirectFiles === true,
      hasChildren: data.hasChildren === true || children.length > 0,
      showSelfToggle: data.showSelfToggle === true,
      children,
    };
  }

  globalThis.VoiceOfMLCatalogSidebarPayload = { normalize, normalizeTree };
})();
