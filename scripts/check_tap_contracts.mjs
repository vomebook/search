// Shared TAP contract checks for coverage gates; percentages stay gate-owned.

const TAP_HEADER = /^(?:# )?TAP version\b/;
const TAP_SUMMARY = /^(?:# )?1\.\.|^# (?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\b/;
const TAP_RESULT = /^\s*(?:not ok|ok)\b/;

/** @param {string[]} lines @returns {boolean} */
function hasFlatTapHeader(lines) {
  const headers = lines.filter(line => TAP_HEADER.test(line));
  return lines[0] === "TAP version 13" && headers.length === 1;
}

/** @param {unknown} object @param {string} key */
const PROP = (object, key) => Object(object) === object ? /** @type {Record<string, unknown>} */ (object)[key] : undefined;

/** @param {string[]} lines @returns {{count: string, plan: number} | null} */
function parseFlatTapSummary(lines) {
  const summary = lines.filter(line => TAP_SUMMARY.test(line));
  const planLine = /** @type {string} */ (summary[0]);
  const count = /^1\.\.([1-9]\d*)$/.exec(planLine)?.[1];
  if (![Boolean(count), summary.length === 9, /^# duration_ms \d+(?:\.\d+)?$/.test(String(summary[8]))].every(Boolean)) return null;
  const expected = [`# tests ${count}`, '# suites 0', `# pass ${count}`, '# fail 0', '# cancelled 0', '# skipped 0', '# todo 0'];
  const matchesExpected = expected.every((line, index) => line === summary[index + 1]);
  const plan = lines.indexOf(planLine);
  const contiguous = summary.every((line, index) => lines[plan + index] === line);
  if (![matchesExpected, contiguous].every(Boolean)) return null;
  return {count: /** @type {string} */ (count), plan};
}

/** @param {string[]} lines @param {number} plan @param {string} count @returns {boolean} */
function hasMatchingFlatTapResults(lines, plan, count) {
  const results = lines.filter(line => TAP_RESULT.test(line));
  if ([String(results.length) !== count, lines.slice(plan).some(line => TAP_RESULT.test(line))].some(Boolean)) return false;
  return results.every((line, index) => [line.startsWith(`ok ${index + 1} - `),
    line.length > `ok ${index + 1} - `.length, !/\s+#\s*(?:SKIP|TODO)\b/i.test(line)].every(Boolean));
}

/** Verify a complete flat Node TAP report, independently of a fixed test count.
 * @param {string} text @returns {boolean} */
export function hasCompleteFlatTapReport(text) {
  const lines = text.split(/\r?\n/);
  if (!hasFlatTapHeader(lines)) return false;
  const summary = parseFlatTapSummary(lines);
  if (!summary) return false;
  return hasMatchingFlatTapResults(lines, summary.plan, summary.count);
}
/** @param {string} text @param {{name: string, marker?: string}[]} required */
export function hasPassingTapContracts(text, required) {
  const lines = text.split(/\r?\n/);
  const skipped = lines.filter(line => /^# skipped(?:\s|$)/.test(line));
  const todo = lines.filter(line => /^# todo(?:\s|$)/.test(line));
  if (![skipped.length === 1, skipped[0] === "# skipped 0", todo.length === 1, todo[0] === "# todo 0"].every(Boolean)) return false;
  /** @param {unknown} contract */
  const validContract = contract => [Boolean(contract), typeof contract === "object",
    typeof PROP(contract, "name") === "string", Boolean(PROP(contract, "name")),
    [!("marker" in Object(contract)), typeof PROP(contract, "marker") === "string"].some(Boolean)].every(Boolean);
  const contractsValid = Array.isArray(required) ? [required.length > 0, required.every(validContract)].every(Boolean) : false;
  if (!contractsValid) return false;
  if (new Set(required.map(contract => contract.name)).size !== required.length) return false;
  return required.every(({name, marker}) => {
      const index = lines.indexOf(`# Subtest: ${name}`);
      return [index >= 0, lines.lastIndexOf(`# Subtest: ${name}`) === index,
        [marker === undefined, lines[index - 1] === `# ${marker}`].some(Boolean),
        new RegExp(`^ok \\d+ - ${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`).test(String(lines[index + 1]))].every(Boolean);
    });
}
