// Shared TAP contract checks for coverage gates; percentages stay gate-owned.
import {spawnSync} from "node:child_process";

const TAP_HEADER = /^(?:# )?TAP version\b/;
const TAP_SUMMARY = /^(?:# )?1\.\.|^# (?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\b/;
const TAP_RESULT = /^\s*(?:not ok|ok)\b/;

/** @param {string[]} lines @returns {boolean} */
function hasFlatTapHeader(lines) {
  const headers = lines.filter(line => TAP_HEADER.test(line));
  return lines[0] === "TAP version 13" && headers.length === 1;
}

/** @param {string[]} lines @returns {{count: string, plan: number} | null} */
function parseFlatTapSummary(lines) {
  const summary = lines.filter(line => TAP_SUMMARY.test(line));
  const planLine = summary[0] || '';
  const count = /^1\.\.([1-9]\d*)$/.exec(planLine)?.[1];
  if (!count || summary.length !== 9 || !/^# duration_ms \d+(?:\.\d+)?$/.test(summary[8] || '')) return null;
  const expected = [`# tests ${count}`, '# suites 0', `# pass ${count}`, '# fail 0', '# cancelled 0', '# skipped 0', '# todo 0'];
  if (expected.some((line, index) => line !== summary[index + 1])) return null;
  const plan = lines.indexOf(planLine);
  if (summary.some((line, index) => lines[plan + index] !== line)) return null;
  return {count, plan};
}

/** @param {string[]} lines @param {number} plan @param {string} count @returns {boolean} */
function hasMatchingFlatTapResults(lines, plan, count) {
  const results = lines.filter(line => TAP_RESULT.test(line));
  if (String(results.length) !== count || lines.slice(plan).some(line => TAP_RESULT.test(line))) return false;
  return results.every((line, index) => line.startsWith(`ok ${index + 1} - `) &&
    line.length > `ok ${index + 1} - `.length && !/\s+#\s*(?:SKIP|TODO)\b/i.test(line));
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
  if (!(skipped.length === 1 && skipped[0] === "# skipped 0" && todo.length === 1 && todo[0] === "# todo 0")) return false;
  if (!Array.isArray(required) || required.length === 0 ||
      required.some(contract => !contract || typeof contract !== "object" || typeof contract.name !== "string" || !contract.name ||
        ("marker" in contract && typeof contract.marker !== "string"))) return false;
  if (new Set(required.map(contract => contract.name)).size !== required.length) return false;
  return required.every(({name, marker}) => {
      const index = lines.indexOf(`# Subtest: ${name}`);
      return index >= 0 && lines.lastIndexOf(`# Subtest: ${name}`) === index &&
        (marker === undefined || lines[index - 1] === `# ${marker}`) &&
        new RegExp(`^ok \\d+ - ${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`).test(lines[index + 1] || "");
    });
}

/** @param {string} text @param {string} source @returns {number[][]} */
export function parseCoverageRows(text, source) {
  const escaped = source.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(
    `^\\s*#\\s*${escaped}\\s*\\|\\s*(\\d+(?:\\.\\d+)?)\\s*\\|\\s*(\\d+(?:\\.\\d+)?)\\s*\\|\\s*(\\d+(?:\\.\\d+)?)\\s*\\|`);
  return text.split(/\r?\n/).flatMap(line => {
    const match = pattern.exec(line);
    return match ? [match.slice(1).map(Number)] : [];
  });
}

/** @param {string} text @param {{source: string, minimum?: number[], required: {name: string, marker?: string}[],
 *   completeReport?: boolean, coverageMarkers?: boolean}} gate @returns {boolean} */
export function hasPassingCoverage(text, gate) {
  const minimum = gate.minimum || [100, 100, 100];
  const rows = parseCoverageRows(text, gate.source);
  const row = rows[0];
  if (rows.length !== 1 || !row || row.some((value, index) => value < (minimum[index] ?? 100))) return false;
  if (!hasPassingTapContracts(text, gate.required)) return false;
  if (gate.completeReport && !hasCompleteFlatTapReport(text)) return false;
  if (gate.coverageMarkers) {
    const lines = text.split(/\r?\n/);
    if (["# start of coverage report", "# end of coverage report"]
      .some(marker => lines.filter(line => line === marker).length !== 1)) return false;
  }
  return true;
}
