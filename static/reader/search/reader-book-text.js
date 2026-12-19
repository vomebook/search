/** @import * as BookText from "../../../typings/reader-book-text-strict" */
// One complete, validated text file per PDF. Offsets in generated mappings are
// Unicode code points; JavaScript RegExp returns UTF-16 offsets.
import {codePointLength, hitBoxesAtOffsets} from "./reader-pdf-hit-projection.mjs";
import {aborted} from "./reader-search-abort.mjs";

/** @param {string} query */
function pattern(query) {
  return new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
}

const CHECKPOINT_STRIDE = 256;
const CHECKPOINT_PROJECTION_UNITS = 256 * 1024;
const CHECKPOINT_PROJECTION_COUNT = 4096;
const SEARCH_YIELD_MS = 8;
const SEARCH_YIELD_UNITS = 256 * 1024;
const FIRST_PAGE_SIZE = 50;

/** @param {BookText.TextPage} page @param {number} start @param {number} length @param {BookText.Box[]} boxes @returns {BookText.Hit} */
function searchHit(page, start, length, boxes) {
  const begin = Math.max(0, start - 72), end = Math.min(page.text.length, start + length + 88);
  return { page: page.page, start, length, boxes,
    snippet: { text: page.text.slice(begin, end), matchStart: start - begin,
      matchLength: length, prefix: begin ? "…" : "", suffix: end < page.text.length ? "…" : "" } };
}

/** @param {BookText.TextPage} page @returns {boolean} */
function pageHasBoxes(page) { return !!page.text_spans?.length; }

/** @param {BookText.TextPage} page @param {string} match @param {number} index @param {BookText.Projection} previous @param {boolean} hasBoxes */
function matchBoxes(page, match, index, previous, hasBoxes) {
  return hasBoxes ? projectMatchBoxes(page, match, index, previous) : [];
}

/** @param {BookText.TextPage} page @param {string} match @param {number} index @param {BookText.Projection} previous */
function projectMatchBoxes(page, match, index, previous) {
  // Recover the start of a match already counted by its checkpoint.
  const matchPoints = codePointLength(match);
  const pointEnd = index < previous.end ? previous.point :
    previous.point + codePointLength(page.text.slice(previous.end, index)) + matchPoints;
  previous.end = index + match.length;
  previous.point = pointEnd;
  return hitBoxesAtOffsets(page, pointEnd - matchPoints, pointEnd);
}

/** @param {BookText.Book} book @param {string} query @param {BookText.Options} [options] @returns {Promise<BookText.SearchIndex>} */
export async function searchBookText(book, query, options = {}) {
  const { current = () => true, yieldTask = () => new Promise(r => setTimeout(r, 0)), progress } = options;
  /** @type {number[]} */
  const counts = [];
  /** @type {BookText.Checkpoint[]} */
  const checkpoints = [];
  /** @type {BookText.Hit[]} */
  const firstHits = [];
  const re = pattern(query);
  let total = 0, deadline = performance.now() + SEARCH_YIELD_MS, pendingUnits = 0;
  if (!query) return { total: 0, page: () => ({ total: 0, offset: 0, pageSize: 50, results: [] }) };
  /** @type {Map<string, BookText.ResultPage>} */
  const pageCache = new Map();
  // Materialize code-point checkpoints only as the reader opens each page.
  /** @type {BookText.ProjectionPage | null} */
  let projectionPage = null;
  /** @param {BookText.ProjectionPage} state @param {BookText.TextPage} page @param {number} pageIndex @param {number} checkpointPosition */
  function extendProjection(state, page, pageIndex, checkpointPosition) {
    // Locate this page's prefix in the existing match checkpoints, then
    // count code points only in the gaps between those checkpoints.
    let low = 0, high = checkpointPosition + 1;
    while (low < high) {
      const middle = (low + high) >> 1;
      const candidate = checkpoints[middle];
      if (candidate && candidate.pageIndex < pageIndex) low = middle + 1;
      else high = middle;
    }
    for (let position = low; position <= checkpointPosition; position++) {
      const candidate = checkpoints[position];
      if (!candidate || candidate.start < state.end) continue;
      const end = candidate.end;
      state.point += codePointLength(page.text.slice(state.end,end));
      state.end = end;
      state.checkpoints.set(candidate.start,{end,point:state.point});
      if (state.checkpoints.size >= CHECKPOINT_PROJECTION_COUNT) break;
    }
  }
  /** @param {BookText.TextPage} page @param {number} pageIndex @param {number} target @param {number} checkpointPosition */
  function projectionFor(page, pageIndex, target, checkpointPosition) {
    if (page.text.length > CHECKPOINT_PROJECTION_UNITS || target < CHECKPOINT_STRIDE) return null;
    if (!projectionPage || projectionPage.text !== page.text || projectionPage.pageIndex !== pageIndex)
      projectionPage = {text:page.text, pageIndex, end:0, point:0, checkpoints:new Map()};
    const state = projectionPage;
    if (state.checkpoints.has(target)) return state.checkpoints.get(target);
    if (state.end > target || state.checkpoints.size >= CHECKPOINT_PROJECTION_COUNT) return null;
    extendProjection(state, page, pageIndex, checkpointPosition);
    return state.checkpoints.get(target) || null;
  }
  /** @param {number} offset */
  function findPageCheckpoint(offset) {
    let position = -1;
    for (let low = 0, high = checkpoints.length - 1; low <= high;) {
      const middle = (low + high) >> 1;
      const candidate = checkpoints[middle];
      if (candidate && candidate.ordinal <= offset) {
        position = middle;
        low = middle + 1;
      } else high = middle - 1;
    }
    return position;
  }
  /** @param {number} offset @param {number} pageSize */
  function collectResults(offset, pageSize) {
    /** @type {BookText.Hit[]} */
    const results = [];
    const checkpointPosition = findPageCheckpoint(offset);
    const checkpoint = checkpoints[checkpointPosition];
    let passed = checkpoint ? checkpoint.ordinal : 0;
    const firstPage = checkpoint ? checkpoint.pageIndex : 0;
    /** @param {BookText.TextPage} page @param {number} pageIndex @param {BookText.Checkpoint | undefined} pageCheckpoint */
    function appendPageMatches(page, pageIndex, pageCheckpoint) {
      const start = pageCheckpoint ? pageCheckpoint.start : 0;
      // Partitioned v3 text carries no boxes and needs no code-point projection.
      const hasBoxes = pageHasBoxes(page);
      const projection = hasBoxes ? projectionFor(page, pageIndex, start, checkpointPosition) : null;
      const previous = projection ? {...projection} : {end: 0, point: 0};
      for (const match of page.text.slice(start).matchAll(re)) {
        const matchIndex = start + match.index;
        if (passed++ < offset) continue;
        const boxes = matchBoxes(page, match[0], matchIndex, previous, hasBoxes);
        results.push(searchHit(page, matchIndex, match[0].length, boxes));
        if (results.length === pageSize) break;
      }
    }
    for (let index = firstPage; index < counts.length && results.length < pageSize; index++) {
      // The checkpoint ordinal already includes the prefix of its page.
      const count = counts[index], page = book.pages[index];
      if (count === undefined || !page) break;
      const pageCheckpoint = index === firstPage ? checkpoint : undefined;
      if (!pageCheckpoint && passed + count <= offset) { passed += count; continue; }
      appendPageMatches(page, index, pageCheckpoint);
    }
    return results;
  }
  /** @type {BookText.SearchIndex} */
  const indexResult = { get total() { return total; }, page(offset = 0, pageSize = 50) {
    offset = Math.max(0, Math.min(Math.max(0, total - 1), Math.floor(offset)));
    offset = Math.floor(offset / pageSize) * pageSize;
    const key = `${offset}:${pageSize}`;
    const cached = pageCache.get(key);
    if (cached?.total === total) {
      pageCache.delete(key);
      pageCache.set(key, cached);
      return cached;
    }
    const results = !offset && pageSize <= FIRST_PAGE_SIZE
      ? firstHits.slice(0, pageSize) : collectResults(offset, pageSize);
    const page = { total, offset, pageSize, results };
    if (pageSize <= FIRST_PAGE_SIZE) {
      pageCache.delete(key);
      pageCache.set(key, page);
      if (pageCache.size > 4) {
        const oldest = pageCache.keys().next();
        if (!oldest.done) pageCache.delete(oldest.value);
      }
    }
    return page;
  } };
  function assertSearchCurrent() {
    if (!current()) throw aborted();
  }
  /** @param {number} index @param {number} count */
  function shouldReportProgress(index, count) {
    return index === 0 || (count && total <= FIRST_PAGE_SIZE) || index % 16 === 15 || index === book.pages.length - 1;
  }
  /** @param {number} index */
  function scanBudgetReached(index) {
    // Check at the 16-page boundaries. The volume guard covers coarse clocks.
    return index % 16 === 0 && (performance.now() >= deadline || pendingUnits >= SEARCH_YIELD_UNITS);
  }
  /** @param {BookText.TextPage} page @param {number} pageIndex @param {string} text */
  async function scanPageMatches(page, pageIndex, text) {
    let count = 0;
    const hasBoxes = pageHasBoxes(page);
    const firstPrevious = { end: 0, point: 0 };
    for (const match of text.matchAll(re)) {
      if ((total + count) % CHECKPOINT_STRIDE === 0)
        checkpoints.push({ ordinal: total + count, pageIndex, start: match.index, end: match.index + match[0].length });
      if (total + count < FIRST_PAGE_SIZE)
        firstHits.push(searchHit(page, match.index, match[0].length,
          matchBoxes(page, match[0], match.index, firstPrevious, hasBoxes)));
      count++;
      if (count % 2048 === 0) {
        await yieldTask();
        deadline = performance.now() + SEARCH_YIELD_MS;
        pendingUnits = 0;
        assertSearchCurrent();
      }
    }
    return count;
  }
  for (const [index, page] of book.pages.entries()) {
    assertSearchCurrent();
    const text = page.text;
    const count = await scanPageMatches(page, index, text);
    pendingUnits += text.length;
    counts.push(count);
    total += count;
    if (progress && shouldReportProgress(index, count))
      await progress(indexResult, index + 1, book.pages.length);
    if (scanBudgetReached(index)) {
      await yieldTask();
      assertSearchCurrent();
      deadline = performance.now() + SEARCH_YIELD_MS;
      pendingUnits = 0;
    }
  }
  return indexResult;
}
