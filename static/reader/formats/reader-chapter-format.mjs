import { EBOOK_LAYOUT_STYLE, wrapEbookTables } from "../ui/reader-document-styles.mjs";
import { chapterIndexInRange, matchesChapterManifest } from "../ui/reader-progress.mjs";

/** @param {unknown} value @returns {value is number} */
function positiveSafeInteger(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** @param {unknown} value @returns {value is string} */
function isSha256Hex(value) {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

/** @param {unknown} value @returns {value is {path: string, bytes: number, sha256: string, [key: string]: unknown}} */
export function isChapterSearchIndex(value) {
  if (!value || typeof value !== "object") return false;
  const entry = /** @type {Record<string, unknown>} */ (value);
  return [entry.path === "epub-search-index.json.gz", positiveSafeInteger(entry.bytes),
    isSha256Hex(entry.sha256)].every(Boolean);
}

/** @param {unknown} value */
function chapterOptionalText(value) {
  return typeof value === "string" ? value : "";
}

/** @param {{bytes?: unknown, size?: unknown}} chapter */
function chapterRawSize(chapter) {
  return chapter.bytes ?? chapter.size;
}

/** Match the validator's bytes/size precedence without poisoning the prefetch sum.
 * @param {unknown} chapter */
export function chapterPrefetchSize(chapter) {
  try {
    const kind = typeof chapter;
    const scalar = ["number", "string"].includes(kind);
    const object = [kind === "object", Boolean(chapter)].every(Boolean);
    const raw = scalar ? chapter
      : object ? chapterRawSize(/** @type {{bytes?: unknown, size?: unknown}} */ (chapter)) ?? 0 : 0;
    const size = Number(raw);
    return [!Number.isFinite(size), size < 0].some(Boolean) ? 0 : size;
  } catch (_) { return 0; }
}

/** Build one scale for the whole manifest. Sanitized HTML bytes only approximate
 * reading length; do not mix byte weights with equal weights or measure fetched text.
 * @param {import("../../../typings/reader-chapter-format-strict").Chapter[]} chapters */
export function createChapterProgress(chapters) {
  const count = chapters.length, prefix = [0];
  let total = 0;
  for (const chapter of chapters) {
    const raw = chapterRawSize(chapter);
    const weight = ["number", "string"].includes(typeof raw) ? Number(raw) : 0;
    if (![Number.isSafeInteger(weight), weight > 0].every(Boolean)) break;
    total += weight;
    prefix.push(total);
  }
  if (prefix.length !== count + 1) {
    for (let i = 1; i <= count; i++) prefix[i] = i;
    total = count;
  }
  return {
    /** @param {number} index @param {number} fraction */
    at(index, fraction) {
      const start = prefix[index - 1], end = prefix[index];
      return start === undefined || end === undefined ? 0 : (start + (end - start) * fraction) / total;
    },
    /** @param {number} fraction */
    locate(fraction) {
      const target = total * fraction;
      let low = 1, high = count;
      while (low < high) {
        const mid = (low + high) >>> 1;
        if (target < /** @type {number} */ (prefix[mid])) high = mid;
        else low = mid + 1;
      }
      const start = /** @type {number} */ (prefix[low - 1]), end = /** @type {number} */ (prefix[low]);
      return { chapterIndex: low, fraction: (target - start) / (end - start) };
    }
  };
}

/** @typedef {import("../../../typings/reader-chapter-format-strict").TocEntry} ChapterTocEntry */
/** @typedef {import("../../../typings/reader-chapter-format-strict").Chapter} Chapter */
/** @typedef {import("../../../typings/reader-chapter-format-strict").ChapterArticle} ChapterArticle */

/** @param {unknown} entry @returns {entry is ChapterTocEntry} */
function isChapterTocEntry(entry) {
  if (typeof entry !== "object" || entry === null) return false;
  const candidate = /** @type {Record<string, unknown>} */ (entry);
  return [typeof candidate.label === "string", typeof candidate.chapterIndex === "number",
    typeof candidate.fragment === "string", typeof candidate.depth === "number",
    typeof candidate.activate === "function"].every(Boolean);
}

/** @param {import("../../../typings/reader-chapter-format-strict").ChapterFormatContext} readerContext */
export function createReaderChapterFormat(readerContext) {
  const markerInset = 8;
  /** @type {((generation: number) => ((landed: boolean) => void) | null) | null} */
  let trackOpeningSeek = null;
  // Keep an explicit End seek at the bottom if late chapter content changes
  // the scroll range. For a book that fits, this also distinguishes End from Home.
  /** @type {{generation: number, limit: number} | null} */
  let progressEnd = null;
  /** @type {HTMLElement | null} */
  let activeChapterFrame = null;
  const releaseProgressEnd = () => { progressEnd = null; };
  const isProgressEnd = () => progressEnd !== null && readerContext.isReaderGenerationCurrent("navigation", progressEnd.generation);

  /** @param {DOMRect} rect @param {number} marker @param {boolean} last */
  function chapterProgressHeight(rect, marker, last) {
    if (!last) return rect.height;
    const viewport = readerContext.viewport;
    // Map the last chapter to the line that can actually reach the marker at the
    // scroll limit. Otherwise seeking near the end clamps to the same position.
    const remaining = viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop;
    return Math.max(0, Math.min(rect.height, marker - rect.top + remaining));
  }

  /** @param {string} path @param {string} manifestBase */
  function chapterSearchIndexUrl(path, manifestBase) {
    const resolved = readerContext.trustedChapterUrl(path, manifestBase);
    if (!resolved) return "";
    const target = new URL(resolved, location.href);
    const bucketUrl = target.origin === "https://voiceofml-search.hf.space" &&
      target.pathname === "/api/reader-bucket-resource"
      ? target.pathname + target.search : resolved;
    return readerContext.readerContentUrl(bucketUrl);
  }

  /** @param {import("../../../typings/reader-chapter-format-strict").ChapterManifest} manifest @param {string} manifestBase */
  function configureChapterSearch(manifest, manifestBase) {
    const searchIndex = manifest.search_index;
    readerContext.chapterSearchConfiguration = isChapterSearchIndex(searchIndex)
      ? {
        chapters: manifest.chapters,
        index: { ...searchIndex, url: chapterSearchIndexUrl(searchIndex.path, manifestBase) }
      }
      : null;
  }

  /** @param {Response | Promise<Response>} prepared */
  async function renderChapterManifest(prepared) {
    const response = await prepared;
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const manifestBytes = await VoiceOfMLReaderSecurity.readBytes(response, VoiceOfMLReaderSecurity.LIMITS.manifestBytes);
    const manifest = VoiceOfMLReaderSecurity.validateChapterManifest(JSON.parse(new TextDecoder().decode(manifestBytes)));
    readerContext.assertReaderActive();
    const frame = document.createElement("div");
    frame.className = "epub-frame";
    frame.style.overflowAnchor = "none";
    activeChapterFrame = frame;
    const layoutStyle = document.createElement("style");
    layoutStyle.textContent = EBOOK_LAYOUT_STYLE;
    frame.appendChild(layoutStyle);
    const openingGeneration = readerContext.readerRuntime.currentGeneration("navigation");
    const openingLanding = Promise.withResolvers();
    /** @type {Promise<void> | null} */
    let pendingOpeningJump = null;
    /** @type {((landed: boolean) => void) | null} */
    let finishPendingOpeningJump = null;
    const cancelOpeningJump = () => finishPendingOpeningJump?.(false);
    /** @param {number} generation */
    function trackOpeningJump(generation) {
      if (chapterWindowReady || !readerContext.isReaderGenerationCurrent("navigation", generation)) return null;
      cancelOpeningJump();
      const jump = Promise.withResolvers();
      pendingOpeningJump = jump.promise;
      const finish = (/** @type {boolean} */ landed) => {
        if (pendingOpeningJump !== jump.promise) return;
        pendingOpeningJump = null;
        finishPendingOpeningJump = null;
        stopWatching();
        if (landed && readerContext.isReaderGenerationCurrent("navigation", generation)) openingLanding.resolve(undefined);
        jump.resolve(undefined);
      };
      // A superseded jump can no longer land, even if its chapter is still loading.
      const runtime = /** @type {ReaderRuntime} */ (readerContext.readerRuntime);
      const stopWatching = runtime.events.on("generation", () => {
        if (!readerContext.isReaderGenerationCurrent("navigation", generation)) finish(false);
      });
      finishPendingOpeningJump = finish;
      return finish;
    }
    readerContext.content.appendChild(frame);
    const loaded = new Set(), retainedBytes = new Map(),
      manifestBase = readerContext.trustedReaderAssetManifestUrl(readerContext.chapterManifestUrl || readerContext.sourceUrl);
    const chapterByIndex = new Map(manifest.chapters.map((chapter) => [chapter.index, chapter]));
    const chapterPrefetchCount = 6;
    const chapterPrefetchMaxCount = 10, chapterPrefetchBytes = 128 * 1024;
    let chapterFocusIndex = 1, chapterWindowFrame = 0, chapterWindowReady = false;
    let navigationTargetChapter = 0;
    /** @type {(() => void) | null} */
    let navigationProtectionCleanup = null;
    let chapterNavigating = 0;
    /** @type {IntersectionObserver | null} */
    let chapterPreviousObserver = null;
    const chapterInsertPreservesPosition = () =>
      [chapterWindowReady, !readerContext.isReaderGenerationCurrent("navigation", openingGeneration)].some(Boolean);
    /** @param {() => void} change @param {number} index @param {boolean} preservePosition */
    function preserveChapterInsert(change, index, preservePosition) {
      const keep = [chapterWindowReady, !chapterNavigating, index >= chapterFocusIndex].every(Boolean);
      if ([!preservePosition, keep].some(Boolean)) return change();
      return readerContext.chapterScrollAnchors.preserve(change);
    }
    const chapterBudget = VoiceOfMLReaderSecurity.createByteBudget();
    if (!manifestBase) throw new Error("EPUB_INVALID_MANIFEST_PATH");
    configureChapterSearch(manifest, manifestBase);
    /** @type {Map<string, string | null>} */
    const resolvedChapterUrls = new Map();
    /** @param {import("../../../typings/reader-chapter-format-strict").Chapter} chapter */
    const chapterUrl = (chapter) => {
      let url = resolvedChapterUrls.get(chapter.path);
      if (url === undefined) {
        url = readerContext.trustedChapterUrl(chapter.path, manifestBase);
        resolvedChapterUrls.set(chapter.path, url);
      }
      return url;
    };
    /** @type {Map<string, import("../../../typings/reader-chapter-format-strict").Chapter>} */
    const chaptersByUrl = new Map();
    let indexedChapterCount = 0;
    /** @param {string} href */
    const chapterAtUrl = (href) => {
      const indexed = chaptersByUrl.get(href);
      if (indexed) return indexed;
      // Extend only on demand, in manifest order (not chapter load order),
      // so duplicate URLs still resolve to the first chapter.
      while (indexedChapterCount < manifest.chapters.length) {
        const chapter = /** @type {import("../../../typings/reader-chapter-format-strict").Chapter} */ (manifest.chapters[indexedChapterCount]);
        const url = chapterUrl(chapter);
        indexedChapterCount++;
        if ([url === null, chaptersByUrl.has(/** @type {string} */ (url))].some(Boolean)) continue;
        chaptersByUrl.set(/** @type {string} */ (url), chapter);
        if (url === href) return chapter;
      }
      return null;
    };
    /** @param {number} index */
    const chapterAt = (index) => chapterByIndex.get(index) || null;
    // Reader-owned rows are sorted direct children; don't search through chapter prose.
    /** @param {number} index @param {boolean} [skipArticleAtIndex] */
    const chapterRowAtOrAfter = (index, skipArticleAtIndex = false) => {
      for (let row = frame.firstElementChild; row; row = row.nextElementSibling) {
        if (row === layoutStyle) continue;
        const rowIndex = Number(/** @type {HTMLElement} */ (row).dataset.chapter);
        if (rowIndex > index || (rowIndex === index &&
            (!skipArticleAtIndex || row.classList.contains("reader-chapter-sentinel")))) return /** @type {HTMLElement} */ (row);
      }
      return null;
    };
    /** @param {string} raw @param {string} base */
    const resourceUrl = (raw, base) => {
      const value = String(raw || "").trim();
      if (!value || value.startsWith("#")) return null;
      return readerContext.trustedChapterResourceUrl(value, base, manifestBase);
    };
    /** @param {HTMLElement} article */
    const insertChapter = (article) => {
      const row = chapterRowAtOrAfter(Number(article.dataset.chapter));
      const marker = row?.dataset.chapter === article.dataset.chapter ? row : null;
      if (marker?.classList.contains("reader-epub-chapter")) return marker;
      const insert = () => {
        if (marker) {
          /** @type {IntersectionObserver} */ (readerContext.chapterManifestObserver).unobserve(marker);
          /** @type {IntersectionObserver} */ (chapterPreviousObserver).unobserve(marker);
          marker.replaceWith(article);
        } else frame.insertBefore(article, row);
      };
      const index = Number(article.dataset.chapter);
      const preservePosition = chapterInsertPreservesPosition();
      const landingTarget = [chapterNavigating > 0, index === navigationTargetChapter].every(Boolean);
      // The landing destination aligns right after this insert; capturing and
      // restoring the old anchor first would only measure the whole book twice.
      if (landingTarget) insert();
      else preserveChapterInsert(insert, index, preservePosition);
      /** @type {IntersectionObserver} */ (readerContext.chapterManifestObserver).observe(article);
      // Register the landing article for resize anchoring once it has landed;
      // observing it here would capture the old viewport before the jump.
      if ([preservePosition, !landingTarget].every(Boolean)) readerContext.chapterScrollAnchors.observe(article);
      return article;
    };
    /** @param {import("../../../typings/reader-chapter-format-strict").Chapter} chapter @param {boolean} [previous] @param {boolean} [skipPreserve] */
    const ensureSentinel = (chapter, previous = false, skipPreserve = false) => {
      if ([readerContext.readerAbortController.signal.aborted, loaded.has(chapter.index)].some(Boolean)) return null;
      // Virtualization creates the sentinel before it removes the old article.
      const row = chapterRowAtOrAfter(chapter.index, true);
      if (row?.dataset.chapter === String(chapter.index)) return row;
      const marker = document.createElement("button");
      marker.type = "button";
      marker.className = "reader-chapter-sentinel";
      marker.dataset.chapter = String(chapter.index);
      marker.textContent = `加载第 ${chapter.index} 章`;
      marker.setAttribute("aria-label", `重试加载第 ${chapter.index} 章`);
      marker.addEventListener("click", () => {
        marker.disabled = true;
        fetchChapter(chapter).catch((error) => {
          marker.disabled = false;
          console.warn("EPUB chapter could not be loaded", error);
        });
      });
      const insert = () => frame.insertBefore(marker, row);
      const preservePosition = chapterInsertPreservesPosition();
      if (skipPreserve) insert();
      else preserveChapterInsert(insert, chapter.index, preservePosition);
      /** @type {IntersectionObserver} */ (previous ? chapterPreviousObserver : readerContext.chapterManifestObserver).observe(marker);
      return marker;
    };
    /** @param {string} fragment */
    const decodeChapterFragment = fragment => {
      const id = fragment.replace(/^#/, "");
      try { return decodeURIComponent(id); } catch (_) { return id; }
    };
    /** @param {Element} article @param {string} fragment */
    const chapterTarget = (article, fragment) =>
      !fragment || article.id === fragment ? article :
        article.querySelector(`[id="${CSS.escape(fragment)}"], [name="${CSS.escape(fragment)}"]`);
    /** @param {HTMLElement} article @param {Map<string, Element | null>} targets @param {number} batchThreshold */
    function resolveChapterTocTargets(article, targets, batchThreshold) {
      if (targets.size < batchThreshold) {
        for (const fragment of targets.keys()) targets.set(fragment, chapterTarget(article, fragment));
        return;
      }
      // Like the selector list, the first exact ID or name in document
      // order wins, even when a name precedes a matching ID.
      let remaining = targets.size;
      for (const node of article.querySelectorAll("[id], [name]")) {
        for (const value of [node.getAttribute("id"), node.getAttribute("name")]) {
          if (value !== null && targets.get(value) === null) {
            targets.set(value, node);
            remaining--;
          }
        }
        if (!remaining) break;
      }
    }
    /** @param {HTMLElement} article @param {ChapterTocEntry[]} entries */
    const bindChapterTocTargets = (article, entries) => {
      const batchThreshold = 16;
      if (entries.length < batchThreshold) {
        for (const entry of entries) entry.target = chapterTarget(article, decodeChapterFragment(entry.fragment));
        return;
      }
      /** @type {Map<string, Element | null>} */
      const targets = new Map();
      const fragments = entries.map(entry => decodeChapterFragment(entry.fragment));
      for (const [index, entry] of entries.entries()) {
        const fragment = /** @type {string} */ (fragments[index]);
        if ([!fragment, fragment === article.id].some(Boolean)) entry.target = article;
        // With /u, the surrogate range matches only unpaired code units.
        // Keep the selector path for these and NUL, which CSS may replace.
        else if (/[\u0000\uD800-\uDFFF]/u.test(fragment)) entry.target = chapterTarget(article, fragment);
        else targets.set(fragment, null);
      }
      if (!targets.size) return;
      resolveChapterTocTargets(article, targets, batchThreshold);
      for (const [index, entry] of entries.entries()) {
        const target = targets.get(/** @type {string} */ (fragments[index]));
        if (target !== undefined) entry.target = target;
      }
    };
    /** @param {string | null} value */
    const normalizeTocLabel = value => String(value || "").replace(/\s+/gu, "").toLowerCase();
    /** @param {HTMLElement} article */
    function countChapterAnchorIds(article) {
      /** @type {Map<string, number>} */
      const idCounts = new Map();
      for (const node of article.querySelectorAll("[id], [name]"))
        for (const id of new Set([node.id, node.getAttribute("name")]))
          if (id) idCounts.set(id, (idCounts.get(id) || 0) + 1);
      return idCounts;
    }
    // Old merged CHM bundles can contain missing or stale TOC fragments.
    // Repair only a unique exact label pointing to an unambiguous generated
    // page in the same chapter, and never replace a working explicit anchor.
    /** @param {HTMLElement} article @param {ChapterTocEntry[]} entries */
    const repairMergedChmToc = (article, entries) => {
      if (!entries.length) return;
      const idCounts = countChapterAnchorIds(article);
      const missing = entries.filter(entry => {
        if (!normalizeTocLabel(entry.label)) return false;
        const fragment = decodeChapterFragment(entry.fragment);
        if (!fragment) return true;
        if ([fragment === article.id, idCounts.has(fragment)].some(Boolean)) return false;
        // Keep parity with the selector fallback for CSS-escaped edge cases.
        return [!/[\u0000\uD800-\uDFFF]/u.test(fragment), !chapterTarget(article, fragment)].some(Boolean);
      });
      if (!missing.length) return;
      const wanted = new Set(missing.map(entry => normalizeTocLabel(entry.label)));
      const targets = new Map();
      for (const link of article.querySelectorAll('a[href^="#chm-page-"]')) {
        const label = normalizeTocLabel(link.textContent);
        if (!wanted.has(label)) continue;
        const fragment = /** @type {string} */ (link.getAttribute("href")).slice(1);
        if (!/^chm-page-\d+$/.test(fragment)) continue;
        if (!targets.has(label)) targets.set(label, new Set());
        targets.get(label).add(fragment);
      }
      for (const entry of missing) {
        const candidates = targets.get(normalizeTocLabel(entry.label));
        if (candidates?.size !== 1) continue;
        const fragment = candidates.values().next().value;
        // The census already proves that exactly one descendant has this
        // generated ID or name. Binding still chooses the target separately.
        if (idCounts.get(fragment) === 1) entry.fragment = fragment;
      }
    };
    // Only the normalized array produced for this manifest has stable chapter
    // membership. Keep the scan for replacements and don't retain old arrays.
    /** @type {WeakMap<unknown[], Map<number, ChapterTocEntry[]>>} */
    const chapterTocIndex = new WeakMap();
    /** @type {ChapterTocEntry[]} */
    const noChapterToc = [];
    /** @param {number} index */
    const chapterTocEntries = index => {
      const entries = readerContext.navigationState.tocEntries;
      const byChapter = chapterTocIndex.get(entries);
      return byChapter ? byChapter.get(index) || noChapterToc : entries.filter(
        /** @returns {entry is ChapterTocEntry} */
        entry => isChapterTocEntry(entry) && entry.chapterIndex === index);
    };
    const setChapterToc = () => {
      const entries = (manifest.toc ?? manifest.chapters.map((item) => ({
          title: chapterOptionalText(/** @type {{title?: unknown}} */ (item).title) || `章节 ${item.index}`, chapter: item.index, depth: 0, fragment: ""
        }))).map((item) => ({
          label: item.title,
          chapterIndex: item.chapter,
          fragment: item.fragment,
          depth: item.depth,
          activate: (/** @type {number} */ generation) => activateChapter(/** @type {import("../../../typings/reader-chapter-format-strict").Chapter} */ (manifest.chapters[item.chapter - 1]), generation, item.fragment)
        }));
      const normalized = readerContext.setToc(entries);
      const current = readerContext.navigationState.tocEntries;
      /** @type {Map<number, ChapterTocEntry[]> | null} */
      const byChapter = current === normalized ? new Map() : null;
      const chapterEntries = current.filter(isChapterTocEntry);
      for (const entry of chapterEntries)
        entry.activate = generation => activateChapter(/** @type {import("../../../typings/reader-chapter-format-strict").Chapter} */ (chapterAt(entry.chapterIndex)), generation, entry);
      if (byChapter) {
        for (const entry of chapterEntries) {
          const bucket = byChapter.get(entry.chapterIndex);
          if (bucket) bucket.push(entry);
          else byChapter.set(entry.chapterIndex, [entry]);
        }
        chapterTocIndex.set(current, byChapter);
      }
    };
    /** @param {Response} response */
    function readChapterBytes(response) {
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return VoiceOfMLReaderSecurity.readBytes(response, VoiceOfMLReaderSecurity.LIMITS.chapterBytes, chapterBudget);
    }
    /** @param {Element} element @param {string} url @param {string} base */
    function rewriteChapterElementUrls(element, url, base) {
      for (const name of ["src", "href", "poster", "xlink:href"]) {
        if (!element.hasAttribute(name)) continue;
        const value = /** @type {string} */ (element.getAttribute(name));
        if (name === "href" && element.localName === "a" &&
            readerContext.trustedChapterReferenceUrl(value, url, base)) continue;
        const resolved = resourceUrl(value, url);
        if (resolved) element.setAttribute(name, resolved);
        else if (!["href", "xlink:href"].includes(name) || !value.trim().startsWith("#"))
          element.removeAttribute(name);
      }
      if (element.hasAttribute("srcset")) element.removeAttribute("srcset");
    }
    /** @param {number} count @param {NodeList} nodes @param {number} deadline */
    function chapterWorkNeedsYield(count, nodes, deadline) {
      return count % 256 === 0 && count < nodes.length && performance.now() >= deadline;
    }
    /** @template {Node} T @param {NodeListOf<T>} items @param {(item: T) => void} work @param {number} deadline
     * @param {() => Promise<number>} yieldWork */
    async function processChapterItems(items, work, deadline, yieldWork) {
      let count = 0;
      for (const item of items) {
        work(item);
        if (chapterWorkNeedsYield(++count, items, deadline)) deadline = await yieldWork();
      }
      return deadline;
    }
    /** @param {Document} doc @param {number} index */
    function createChapterArticle(doc, index) {
      const article = /** @type {ChapterArticle} */ (document.createElement("article"));
      article.className = "reader-markdown reader-epub-chapter";
      article.dataset.chapter = String(index);
      if (doc.body?.id) article.id = doc.body.id;
      return article;
    }
    /** @param {HTMLImageElement} image @param {"high" | "low"} priority */
    function prepareChapterImage(image, priority) {
      image.loading = priority === "high" ? "eager" : "lazy";
      image.fetchPriority = priority;
      image.decoding = "async";
    }
    /** @param {ChapterArticle} article @param {Document} doc @param {AbortSignal} signal */
    function insertChapterDocument(article, doc, signal) {
      // The generated text index includes head text (e.g. the chapter title).
      article._chapterSearchHead = doc.head ? document.importNode(doc.head, true) : null;
      signal.throwIfAborted();
      readerContext.assertReaderActive();
      insertChapter(article);
    }
    /** @param {ChapterArticle} article @param {Chapter} chapter */
    function finishChapterLoad(article, chapter) {
      const toc = chapterTocEntries(chapter.index);
      if ("source_path" in chapter && /(?:^|\/)chm-fallback\.html$/.test(String(chapter.source_path)))
        repairMergedChmToc(article, toc);
      bindChapterTocTargets(article, toc);
      const landingTarget = chapterNavigating > 0 && chapter.index === navigationTargetChapter;
      const next = chapterAt(chapter.index + 1);
      if (next) ensureSentinel(next, false, landingTarget);
      const previous = chapterAt(chapter.index - 1);
      if (previous) ensureSentinel(previous, true, landingTarget);
      scheduleChapterWindow();
    }
    const chapterScheduler = VoiceOfMLReaderChapters.createChapterScheduler({
      create: async (index, signal, priority) => {
        const chapter = /** @type {Chapter} */ (chapterAt(index));
        readerContext.assertReaderActive();
        const url = chapterUrl(chapter);
        if (!url) throw new Error("EPUB_INVALID_PATH");
        const result = await readerContext.fetchReaderUrl(url, { signal, priority }, {retryBucket:true});
        const bytes = await readChapterBytes(result);
        let inserted = false;
        try {
          readerContext.assertReaderActive();
          signal.throwIfAborted();
          const doc = readerContext.parseChapterDocument(new TextDecoder().decode(bytes));
          // Sanitization already visited the entire document. Only these nodes
          // can need URL rewriting. Match namespaced SVG hrefs as well as
          // literal xlink:href attributes in legacy HTML.
          const elements = doc.querySelectorAll("[src], [*|href], [poster], [xlink\\:href], [srcset]");
          let deadline = performance.now() + 8;
          // Call only after a batch reaches the deadline; keep the abort checks
          // on both sides of the actual task yield.
          const yieldChapterWork = async () => {
            signal.throwIfAborted();
            readerContext.assertReaderActive();
            await new Promise(resolve => setTimeout(resolve, 0));
            signal.throwIfAborted();
            readerContext.assertReaderActive();
            deadline = performance.now() + 8;
            return deadline;
          };
          deadline = await processChapterItems(elements, element => rewriteChapterElementUrls(element, url, manifestBase), deadline, yieldChapterWork);
          signal.throwIfAborted();
          readerContext.assertReaderActive();
          const article = createChapterArticle(doc, chapter.index);
          // The parser has already normalized and sanitized this HTML document.
          // Import nodes directly rather than serializing and parsing the body again.
          const children = doc.body?.childNodes;
          if (children) deadline = await processChapterItems(children, child => {
            article.appendChild(document.importNode(child, true));
          }, deadline, yieldChapterWork);
          wrapEbookTables(article);
          const images = article.querySelectorAll("img");
          deadline = await processChapterItems(images, image => prepareChapterImage(image, priority), deadline, yieldChapterWork);
          insertChapterDocument(article, doc, signal);
          loaded.add(chapter.index);
          retainedBytes.set(chapter.index, bytes.byteLength);
          inserted = true;
          finishChapterLoad(article, chapter);
        } catch (error) {
          if (!inserted) chapterBudget.release(bytes.byteLength);
          throw error;
        }
      }
    });
    /** @param {import("../../../typings/reader-chapter-format-strict").Chapter} chapter @param {boolean} [exclusive] */
    const fetchChapter = (chapter, exclusive = false) => {
      readerContext.assertReaderActive();
      if (loaded.has(chapter.index)) return Promise.resolve();
      return chapterScheduler.load(chapter.index, true, exclusive).then(() => {
        readerContext.chapterScrollAnchors.whenIdle(trimChapterWindow);
      }).catch(error => {
        if (![error.name === "AbortError", readerContext.readerAbortController.signal.aborted].some(Boolean)) {
          const marker = ensureSentinel(chapter);
          marker?.classList.add("reader-chapter-load-error");
          marker?.removeAttribute("aria-hidden");
        }
        throw error;
      });
    };
    /** @param {import("../../../typings/reader-chapter-format-strict").Chapter} chapter @param {number} generation @param {string | {fragment?: string}} destination */
    const activateChapter = async (chapter, generation, destination = "") => {
      const finishOpeningJump = trackOpeningJump(generation);
      let landed = false;
      chapterFocusIndex = chapter.index;
      navigationProtectionCleanup?.();
      navigationTargetChapter = chapter.index;
      chapterNavigating++;
      let landingProtected = false;
      try {
        await fetchChapter(chapter, chapterWindowReady);
        if (!readerContext.isReaderGenerationCurrent("navigation", generation)) return false;
        const node = frame.querySelector(`.reader-epub-chapter[data-chapter="${chapter.index}"]`);
        const id = decodeChapterFragment(typeof destination === "string" ? destination : destination.fragment || "");
        const anchor = chapterTarget(/** @type {Element} */ (node), id);
        if (!anchor) throw new Error("EPUB_MISSING_ANCHOR");
        readerContext.chapterScrollAnchors.invalidate();
        // Measure the anchor instead of using scrollIntoView: the demanded landing line is
        // this viewport's top edge, and scrollIntoView can also move ancestor scrollers.
        readerContext.alignReaderDestination(anchor);
        readerContext.chapterScrollAnchors.remember();
        readerContext.chapterScrollAnchors.observe(/** @type {Element} */ (node));
        // Chapter images and lazy placeholders keep changing height after the jump; hold
        // the anchor on the landing line until the layout settles.
        readerContext.holdReaderDestination(anchor);
        // Keep the demanded chapter out of the trim queue while its landing
        // stabilizes. Scroll-anchoring and delayed images can otherwise mark a
        // previous chapter as current and remove the destination mid-jump.
        let timer = 0;
        const unlock = () => {
          clearTimeout(timer);
          for (const name of ["wheel", "touchstart", "pointerdown", "keydown"])
            readerContext.viewport.removeEventListener(name, unlock);
          if (navigationTargetChapter === chapter.index) navigationTargetChapter = 0;
          if (navigationProtectionCleanup === unlock) navigationProtectionCleanup = null;
        };
        navigationProtectionCleanup = unlock;
        landingProtected = true;
        for (const name of ["wheel", "touchstart", "pointerdown", "keydown"])
          readerContext.viewport.addEventListener(name, unlock, { once: true, passive: true });
        timer = setTimeout(unlock, 16000);
        readerContext.syncHeadingLocation();
        readerContext.updateProgressTools();
        readerContext.scheduleSave();
        landed = true;
        return true;
      } finally {
        finishOpeningJump?.(landed);
        chapterNavigating--;
        if ([!landingProtected, navigationTargetChapter === chapter.index, !navigationProtectionCleanup].every(Boolean))
          navigationTargetChapter = 0;
        scheduleChapterWindow();
      }
    };
    /** @param {MouseEvent} event */
    function chapterLinkClickTarget(event) {
      const link = /** @type {Element} */ (event.target).closest?.("a[*|href]");
      const article = /** @type {HTMLElement | null | undefined} */ (link?.closest(".reader-epub-chapter"));
      if ([!link, !article, event.button !== 0, event.ctrlKey, event.metaKey,
        event.shiftKey, event.altKey].some(Boolean)) return null;
      return { link: /** @type {Element} */ (link), article: /** @type {HTMLElement} */ (article) };
    }
    frame.addEventListener("click", async (event) => {
      const target = chapterLinkClickTarget(event);
      if (!target) return;
      const { link, article } = target;
      const href = link.getAttribute("href") || link.getAttribute("xlink:href");
      const current = chapterAt(Number(article.dataset.chapter));
      const destination = readerContext.trustedChapterReferenceUrl(href, chapterUrl(/** @type {import("../../../typings/reader-chapter-format-strict").Chapter} */ (current)), manifestBase);
      const fragment = destination?.fragment || "";
      const chapter = destination && chapterAtUrl(new URL(destination.url).href);
      if (!chapter) {
        // A stale or missing book document must not navigate out to an asset 404.
        if (/\.(?:xhtml?|html?)(?:$|#)/i.test(/** @type {string} */ (href))) {
          event.preventDefault();
          let message = link.nextElementSibling;
          if (!message?.classList.contains("reader-chapter-link-error")) {
            message = document.createElement("span");
            message.className = "reader-chapter-link-error";
            message.setAttribute("role", "status");
            message.textContent = "（无法定位此书内链接）";
            link.after(message);
          }
        }
        return;
      }
      event.preventDefault();
      const generation = readerContext.beginReaderNavigation();
      try {
        await activateChapter(chapter, generation, fragment);
      } catch (error) {
        readerContext.reportNavigationError(error, generation);
      }
    });
    /** @type {DOMRect | null} */
    let trimViewportRect = null;
    const chapterVirtualizer = VoiceOfMLReaderVirtual.createSectionVirtualizer({
      limit: 12,
      getLoaded: () => {
        const loadedChapters = [];
        for (let row = frame.firstElementChild; row; row = row.nextElementSibling)
          if (row.classList.contains("reader-epub-chapter"))
            loadedChapters.push(/** @type {HTMLElement & {_chapterSearchHead?: Node | null}} */ (row));
        return loadedChapters;
      },
      getIndex: article => Number(article.dataset.chapter),
      getHeight: article => article.getBoundingClientRect().height,
      canVirtualize: (article, index) => {
        if (index === navigationTargetChapter) return false;
        const rect = article.getBoundingClientRect(),
          view = trimViewportRect ??= readerContext.viewport.getBoundingClientRect();
        const selection = window.getSelection();
        const outside = [rect.bottom < view.top - 800, rect.top > view.bottom + 800].some(Boolean);
        const selected = [!!selection, selection?.isCollapsed === false,
          selection?.containsNode(article, true)].every(Boolean);
        return [outside, !article.contains(document.activeElement),
          !article.querySelector("mark.full-search-highlight"), !selected].every(Boolean);
      },
      virtualize: (article, index, height) => {
        loaded.delete(index);
        const marker = /** @type {HTMLButtonElement} */ (ensureSentinel(/** @type {import("../../../typings/reader-chapter-format-strict").Chapter} */ (chapterAt(index))));
        const style = getComputedStyle(article);
        marker.classList.add("reader-chapter-placeholder");
        marker.style.height = `${height}px`;
        marker.style.marginTop = style.marginTop;
        marker.style.marginBottom = style.marginBottom;
        marker.setAttribute("aria-hidden", "true");
        /** @type {IntersectionObserver} */ (readerContext.chapterManifestObserver).unobserve(article);
        readerContext.chapterScrollAnchors.unobserve(article);
        for (const entry of chapterTocEntries(index)) entry.target = null;
        for (const image of article.querySelectorAll("img")) image.removeAttribute("src");
        article.replaceWith(marker);
        article._chapterSearchHead = null;
      },
      release: index => {
        chapterBudget.release(retainedBytes.get(index));
        retainedBytes.delete(index);
      },
      preserve: change => readerContext.chapterScrollAnchors.preserve(change)
    });
    function trimChapterWindow() {
      if (!chapterWindowReady || chapterNavigating || progressEnd) return;
      trimViewportRect = null;
      try { chapterVirtualizer.trim(navigationTargetChapter || chapterFocusIndex); }
      finally { trimViewportRect = null; }
    }
    function chapterPrefetchIndices() {
      if (document.hidden) return [];
      // A fixed opening prefix keeps extra front matter within the DOM retention target.
      const forwardCount = Math.max(chapterPrefetchCount, chapterPrefetchMaxCount + 1 - chapterFocusIndex);
      const chapters = manifest.chapters;
      const start = Math.max(0, chapterFocusIndex - 2);
      const end = Math.min(chapters.length, chapterFocusIndex + forwardCount);
      const indices = [];
      let bytes = 0;
      for (let position = start; position < end; position++) {
        const chapter = /** @type {import("../../../typings/reader-chapter-format-strict").Chapter} */ (chapters[position]);
        bytes += chapterPrefetchSize(chapter);
        if (chapter.index > chapterFocusIndex + chapterPrefetchCount && bytes > chapterPrefetchBytes) break;
        if (!loaded.has(chapter.index)) indices.push(chapter.index);
      }
      return indices;
    }
    /** @param {number} top */
    function chapterAtViewport(top) {
      const marker = top + 80;
      /** @type {{row: HTMLElement, top: number} | undefined} */
      let next;
      for (let row = frame.firstElementChild; row; row = row.nextElementSibling) {
        if (row === layoutStyle || /** @type {HTMLElement} */ (row).dataset.chapter === undefined) continue;
        const element = /** @type {HTMLElement} */ (row);
        const rect = element.getBoundingClientRect();
        if (rect.top <= marker && rect.bottom > marker) return { row: element, top: rect.top };
        if (!next && rect.top > top) next = { row: element, top: rect.top };
      }
      return next;
    }
    function refreshChapterWindow() {
      chapterWindowFrame = 0;
      if (!chapterWindowReady || readerContext.readerAbortController.signal.aborted) return;
      const view = readerContext.viewport.getBoundingClientRect();
      const current = chapterAtViewport(view.top);
      if (chapterNavigating === 0) {
        if (current) chapterFocusIndex = Number(current.row.dataset.chapter);
        const chapter = chapterAt(chapterFocusIndex);
        if (chapter && current && current.row.classList.contains("reader-chapter-sentinel") &&
            current.top < view.bottom)
          fetchChapter(chapter).catch(() => {});
        chapterScheduler.prefetch(chapterPrefetchIndices());
      }
      readerContext.chapterScrollAnchors.whenIdle(trimChapterWindow);
    }
    function scheduleChapterWindow() {
      if (!chapterWindowFrame) chapterWindowFrame = requestAnimationFrame(refreshChapterWindow);
    }
    function handleChapterVisibility() {
      if (document.hidden) chapterScheduler.prefetch([]);
      else scheduleChapterWindow();
    }
    readerContext.chapterManifestObserver = new IntersectionObserver(
      scheduleChapterWindow,
      { root: readerContext.viewport, rootMargin: "800px 0px" }
    );
    chapterPreviousObserver = new IntersectionObserver((entries) => {
      if ([!chapterWindowReady, Boolean(chapterNavigating), readerContext.readerAbortController.signal.aborted].some(Boolean)) return;
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const chapter = chapterAt(Number(/** @type {HTMLElement} */ (entry.target).dataset.chapter));
        if (chapter) fetchChapter(chapter).catch(() => {});
      }
    }, { root: readerContext.viewport });
    const viewport = readerContext.viewport;
    const progressScroll = () => {
      if (progressEnd && viewport.scrollHeight - viewport.clientHeight === progressEnd.limit &&
          progressEnd.limit - viewport.scrollTop > 1) releaseProgressEnd();
      scheduleChapterWindow();
    };
    const cancelProgressEnd = () => {
      if (!isProgressEnd()) return;
      releaseProgressEnd();
      if (viewport.scrollHeight === viewport.clientHeight) readerContext.updateProgressTools();
    };
    const scrollIntents = ["wheel", "touchstart", "pointerdown", "keydown"];
    for (const type of scrollIntents) viewport.addEventListener(type, cancelProgressEnd, { passive: true });
    viewport.addEventListener("scroll", progressScroll, { passive: true });
    window.addEventListener("resize", scheduleChapterWindow);
    document.addEventListener("visibilitychange", handleChapterVisibility);
    // Chapter arrivals, images and viewport reflow can change the reading marker
    // without a scroll event. Refresh the display without loading any content.
    const progressLayoutObserver = typeof ResizeObserver === "function"
      ? new ResizeObserver(() => {
        if (progressEnd && isProgressEnd()) {
          const limit = viewport.scrollHeight - viewport.clientHeight;
          if (limit !== progressEnd.limit || limit - viewport.scrollTop > 1) {
            progressEnd.limit = limit;
            viewport.scrollTop = limit;
            readerContext.chapterScrollAnchors.remember();
          }
        }
        readerContext.updateProgressTools();
      }) : null;
    progressLayoutObserver?.observe(frame);
    progressLayoutObserver?.observe(readerContext.viewport);
    let chapterCleaned = false;
    readerContext.chapterManifestCleanup = () => {
      if (chapterCleaned) return;
      chapterCleaned = true;
      navigationProtectionCleanup?.();
      chapterWindowReady = false;
      cancelAnimationFrame(chapterWindowFrame);
      viewport.removeEventListener("scroll", progressScroll);
      for (const type of scrollIntents) viewport.removeEventListener(type, cancelProgressEnd);
      window.removeEventListener("resize", scheduleChapterWindow);
      document.removeEventListener("visibilitychange", handleChapterVisibility);
      chapterScheduler.dispose();
      chapterVirtualizer.dispose();
      progressLayoutObserver?.disconnect();
      readerContext.chapterManifestObserver?.disconnect();
      chapterPreviousObserver?.disconnect();
      readerContext.chapterManifestObserver = null;
      readerContext.chapterManifestLoader = null;
      trackOpeningSeek = null;
      cancelOpeningJump();
      releaseProgressEnd();
      for (const bytes of retainedBytes.values()) chapterBudget.release(bytes);
      retainedBytes.clear();
      loaded.clear();
      if (activeChapterFrame === frame) activeChapterFrame = null;
    };
    readerContext.trackReaderResource(readerContext.chapterManifestCleanup);
    const chapterManifestLoader = async (/** @type {number} */ index) => {
      const chapter = chapterAt(index);
      if (!chapter) return null;
      chapterFocusIndex = index;
      chapterNavigating++;
      try { await fetchChapter(chapter, chapterWindowReady); }
      finally { chapterNavigating--; }
      return /** @type {import("../../../typings/reader-chapter-format-strict").ChapterArticle | null} */ (
        frame.querySelector(`.reader-epub-chapter[data-chapter="${index}"]`));
    };
    const progress = createChapterProgress(manifest.chapters);
    chapterManifestLoader.count = manifest.chapters.length;
    chapterManifestLoader.progressTarget = progress.locate;
    chapterManifestLoader.progressFraction = () => {
      const current = readChapterPosition();
      if (!current) return 0;
      const end = viewport.scrollHeight - viewport.clientHeight;
      const atEnd = end === 0 ? isProgressEnd() : [viewport.scrollTop > 0, end - viewport.scrollTop <= 1].every(Boolean);
      if ([atEnd, Boolean(frame.querySelector(`:scope > :is(.reader-epub-chapter, .reader-chapter-placeholder)[data-chapter="${manifest.chapters.length}"]`))].every(Boolean))
        return 1;
      const { position, rect, marker } = current;
      const span = chapterProgressHeight(rect, marker, position.chapterIndex === manifest.chapters.length);
      const fraction = span > 0 ? Math.max(0, Math.min(1, position.chapterOffset / span)) : 0;
      return progress.at(position.chapterIndex, fraction);
    };
    trackOpeningSeek = trackOpeningJump;
    readerContext.chapterManifestLoader = chapterManifestLoader;
    function selectOpeningChapter() {
      const savedChapter = readerContext.readerRestorationEntry?.chapterIndex;
      const hasSavedChapter = chapterIndexInRange(savedChapter, manifest.chapters.length);
      const initialChapter = hasSavedChapter ? savedChapter - 1 : 0;
      const initial = /** @type {Chapter} */ (manifest.chapters[initialChapter]);
      chapterFocusIndex = initial.index;
      if (initialChapter > 0) ensureSentinel(/** @type {Chapter} */ (manifest.chapters[initialChapter - 1]), true);
      return { initial, hasSavedChapter };
    }
    function startChapterWindow() {
      chapterWindowReady = true;
      trackOpeningSeek = null;
      cancelOpeningJump();
      if (readerContext.isReaderGenerationCurrent("navigation", openingGeneration)) readerContext.chapterScrollAnchors.invalidate();
      for (const row of frame.children)
        if (row.classList.contains("reader-epub-chapter")) readerContext.chapterScrollAnchors.observe(row);
      scheduleChapterWindow();
    }
    setChapterToc();
    await readerContext.getInitialReaderRestoration();
    const { initial, hasSavedChapter } = selectOpeningChapter();
    try {
      const firstChapter = fetchChapter(initial).catch(async error => {
        // If an explicit destination is still resolving, give it the chance
        // to take ownership before treating an obsolete chapter as fatal.
        while (pendingOpeningJump) await pendingOpeningJump;
        throw error;
      });
      chapterScheduler.prefetch(chapterPrefetchIndices());
      await readerContext.awaitReader(Promise.race([firstChapter, openingLanding.promise]));
    } catch (error) {
      if (!hasSavedChapter) throw error;
      throw Object.assign(new Error("阅读位置恢复失败，原进度已保留，请重试加载。", { cause: error }), {
        code: "READER_RESTORE"
      });
    }
    startChapterWindow();
    readerContext.assertReaderActive();
    readerContext.markReaderContentReady();
    readerContext.status.textContent = `EPUB · ${manifest.chapters.length} 章`;
  }

  function readChapterPosition() {
    if (readerContext.capability.mode !== "epub-chapters") return null;
    const marker = readerContext.viewport.getBoundingClientRect().top + markerInset;
    // A trimmed row retains the measured height of its original chapter.
    // Count it for snapshots as well as the slider, but not unloaded sentinels.
    const frame = activeChapterFrame || readerContext.content.querySelector(".epub-frame");
    let chapter = null, rect = null;
    for (let node = frame?.firstElementChild; node; node = node.nextElementSibling) {
      if (!node.matches(".reader-epub-chapter, .reader-chapter-placeholder")) continue;
      chapter = /** @type {HTMLElement} */ (node);
      rect = chapter.getBoundingClientRect();
      if (rect.bottom > marker) break;
    }
    if (!chapter) return null;
    const currentRect = /** @type {DOMRect} */ (rect);
    return {
      position: {
        chapterIndex: Number(chapter.dataset.chapter),
        chapterManifest: readerContext.chapterManifestUrl || readerContext.sourceUrl,
        chapterOffset: marker - currentRect.top
      }, rect: currentRect, marker
    };
  }

  function captureChapterPosition() {
    return readChapterPosition()?.position ?? null;
  }

  /** @param {ChapterArticle} chapter @param {import("../../../typings/reader-progress-strict").ProgressState} entry
   * @param {number} generation @param {import("../../../typings/reader-chapter-format-strict").ChapterLoader} loader
   * @param {number} [progressFraction] */
  function scrollToChapterPosition(chapter, entry, generation, loader, progressFraction) {
    const viewport = readerContext.viewport, last = entry.chapterIndex === loader.count;
    releaseProgressEnd();
    if ([progressFraction === 0, entry.chapterIndex === 1].every(Boolean)) viewport.scrollTop = 0;
    else if ([progressFraction === 1, last].every(Boolean)) {
      const limit = viewport.scrollHeight - viewport.clientHeight;
      progressEnd = { generation, limit };
      viewport.scrollTop = limit;
    } else {
      const rect = chapter.getBoundingClientRect(), marker = viewport.getBoundingClientRect().top + markerInset;
      const offset = progressFraction === undefined ? Number(entry.chapterOffset) || 0
        : chapterProgressHeight(rect, marker, last) * progressFraction;
      viewport.scrollTop += rect.top - marker + offset;
    }
  }

  /** @param {import("../../../typings/reader-progress-strict").ProgressState} entry @param {number} generation
   * @param {number} [progressFraction] A transient slider target, never stored in a bookmark or history entry. */
  async function restoreChapterPosition(entry, generation, progressFraction) {
    const loader = readerContext.chapterManifestLoader;
    if (!loader) return false;
    if ([!chapterIndexInRange(entry.chapterIndex, loader.count),
      !readerContext.isReaderGenerationCurrent("navigation", generation),
      !matchesChapterManifest(entry.chapterManifest, readerContext.chapterManifestUrl || readerContext.sourceUrl,
        readerContext.trustedReaderAssetManifestUrl)].some(Boolean)) return false;
    // Only a deliberate progress seek can replace the startup chapter, not saved-state restoration.
    const finishOpeningJump = progressFraction === undefined ? null : trackOpeningSeek?.(generation);
    let landed = false;
    try {
      const chapter = await loader(/** @type {number} */ (entry.chapterIndex));
      if ([!chapter?.isConnected, !readerContext.isReaderGenerationCurrent("navigation", generation)].some(Boolean)) return false;
      scrollToChapterPosition(/** @type {ChapterArticle} */ (chapter), entry, generation, loader, progressFraction);
      readerContext.chapterScrollAnchors.remember();
      readerContext.syncHeadingLocation();
      readerContext.updateProgressTools();
      readerContext.scheduleSave();
      landed = true;
      return true;
    } finally {
      finishOpeningJump?.(landed);
    }
  }

  return {
    renderChapterManifest,
    captureChapterPosition,
    restoreChapterPosition
  };
}
