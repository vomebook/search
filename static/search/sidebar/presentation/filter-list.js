// Sidebar feature: owns its rendering lifecycle; the host supplies a bounded view and effects.
(function () {
  /** @param {VoiceOfMLFilterListDependencies} deps */
  function create(deps) {
    let otherCollapsed = true;
    /** @type {Record<string, {label: string, title: string}>} */
    const otherToggleLabels = {
      "true": {label: "收起其他文件类型", title: "收起"},
      "false": {label: "展开其他文件类型", title: "展开"},
    };
/** @param {VoiceOfMLFilterCount[]} rest @param {Set<string>} selection */
function otherState(rest, selection) {
  let count = 0;
  for (const {name} of rest) if (selection.has(name)) count++;
  return { checked: count === rest.length, indeterminate: count > 0 && count < rest.length };
}

/** @param {VoiceOfMLFilterItem} item @param {Set<string>} selection */
function extensionCheckbox(item, selection) {
  return '<label class="filter-checkbox-item"><input type="checkbox" value="' + deps.escape(item.key) + '" ' + (selection.has(item.key) ? 'checked' : '') + '><span>' + deps.escape(item.label) + '</span><span class="checkbox-count">' + (item.count || 0).toLocaleString() + '</span></label>';
}

/** @param {VoiceOfMLFilterCount[]} rest @param {Set<string>} selection @param {boolean} checked */
function otherExtensionGroup(rest, selection, checked) {
  const total = rest.reduce((sum, item) => sum + (item.count || 0), 0);
  const collapsed = otherCollapsed;
  const html = [
    '<div class="filter-folder-item ext-other-row" style="--fdepth:0"><button type="button" class="tree-toggle ext-other-toggle" aria-label="其他文件类型" title="展开或收起其他文件类型" aria-expanded="' + (collapsed ? 'false' : 'true') + '"><span class="tree-toggle-glyph" aria-hidden="true"></span></button><label class="ext-other-label"><input type="checkbox" value="__OTHER__" ' + (checked ? 'checked' : '') + '><span class="folder-name">其他 (' + rest.length + '种)</span><span class="folder-count">' + total.toLocaleString() + '</span></label></div>',
    '<div class="tree-children ext-other-children" style="display:' + (collapsed ? 'none' : 'block') + '">',
  ];
  for (const child of rest.slice().sort((a, b) => a.name.localeCompare(b.name))) {
    html.push('<label class="filter-folder-item" style="--fdepth:1"><span class="tree-toggle-placeholder"></span><input type="checkbox" value="' + deps.escape(child.name) + '" ' + (selection.has(child.name) ? 'checked' : '') + '><span class="folder-name">.' + deps.escape(child.name) + '</span><span class="folder-count">' + (child.count || 0).toLocaleString() + '</span></label>');
  }
  html.push('</div>');
  return html.join("");
}

/** @param {HTMLElement} container @param {VoiceOfMLFilterItem[]} items @param {VoiceOfMLFilterCount[]} rest @param {string[]} selected @param {(values: string[]) => void} onChange */
function renderExtensionTree(container, items, rest, selected, onChange) {
  if (items.length === 0 && rest.length === 0) {
    container.innerHTML = '<div style="font-size:12px;color:var(--on-surface-variant);opacity:0.6;padding:4px 0">暂无</div>';
    return;
  }
  const selectedSet = new Set(selected);
  const initialOther = otherState(rest, selectedSet);
  let html = "";
  for (const item of items) html += extensionCheckbox(item, selectedSet);
  if (rest.length > 0) html += otherExtensionGroup(rest, selectedSet, initialOther.checked);
  container.innerHTML = html;
  const parent = /** @type {HTMLInputElement | null} */ (container.querySelector('input[value="__OTHER__"]'));
  if (parent) {
    parent.setAttribute('aria-label', '选择其他文件类型');
    parent.indeterminate = initialOther.indeterminate;
  }
  container.querySelectorAll(/** @type {'input'} */ ('input[type="checkbox"]')).forEach(function(cb) {
    cb.addEventListener("change", function() {
      const nextSet = new Set(deps.readSelection());
      if (cb.value === "__OTHER__") {
        for (const item of rest) {
          if (cb.checked) nextSet.add(item.name);
          else nextSet.delete(item.name);
        }
      } else if (cb.checked) nextSet.add(cb.value);
      else nextSet.delete(cb.value);
      container.querySelectorAll(/** @type {'input'} */ ('input[type="checkbox"]')).forEach(function(input) {
        if (input.value !== "__OTHER__") input.checked = nextSet.has(input.value);
      });
      if (parent) Object.assign(parent, otherState(rest, nextSet));
      onChange(Array.from(nextSet));
    });
  });
  const toggleButton = container.querySelector(/** @type {"button"} */ (".ext-other-toggle"));
  if (toggleButton) {
    const children = /** @type {HTMLElement} */ (container.querySelector('.ext-other-children'));
    children.id = 'ext-other-children';
    children.inert = otherCollapsed;
    toggleButton.setAttribute('aria-controls', children.id);
    toggleButton.classList.toggle('expanded', !otherCollapsed);
    toggleButton.addEventListener("click", () => toggleExtensionOther(toggleButton));
    const otherRow = /** @type {HTMLElement} */ (container.querySelector('.ext-other-row'));
    otherRow.addEventListener('click', function(event) {
      const target = /** @type {HTMLElement} */ (event.target);
      if (target.closest('.ext-other-label, .ext-other-toggle')) return;
      /** @type {HTMLInputElement} */ (parent).click();
    });
  }
}

/** @param {HTMLElement} button */
function toggleExtensionOther(button) {
  const children = /** @type {HTMLElement | null} */ (button.parentElement && button.parentElement.nextElementSibling);
  if (!children || !children.classList.contains("ext-other-children")) return;
  const expanding = otherCollapsed;
  otherCollapsed = !expanding;
  button.setAttribute("aria-expanded", expanding ? "true" : "false");
  const labels = /** @type {{label: string, title: string}} */ (otherToggleLabels[String(expanding)]);
  button.setAttribute("aria-label", labels.label);
  button.title = labels.title;
  button.classList.toggle("expanded", expanding);
  if (!expanding && children.contains(document.activeElement)) button.focus({ preventScroll: true });
  children.inert = !expanding;
  children.getAnimations().forEach(function(animation) { animation.cancel(); });
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
    children.style.display = expanding ? 'block' : 'none';
    return;
  }
  if (expanding) {
    children.style.display = "block";
    children.animate([
      { height: "0px", opacity: 0, transform: "translateY(-4px)", overflow: "hidden" },
      { height: children.scrollHeight + "px", opacity: 1, transform: "translateY(0)", overflow: "hidden" },
    ], { duration: 180, easing: "cubic-bezier(0.22, 1, 0.36, 1)" });
  } else {
    var animation = children.animate([
      { height: children.scrollHeight + "px", opacity: 1, transform: "translateY(0)", overflow: "hidden" },
      { height: "0px", opacity: 0, transform: "translateY(-4px)", overflow: "hidden" },
    ], { duration: 150, easing: "cubic-bezier(0.22, 1, 0.36, 1)" });
    animation.addEventListener("finish", function() {
      if (otherCollapsed) children.style.display = "none";
    }, { once: true });
  }
}


    return { renderExtensionTree };
  }
  globalThis.VoiceOfMLSidebarFilterList = { create };
})();
