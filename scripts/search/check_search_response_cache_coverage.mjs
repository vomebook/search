import {spawnSync} from "node:child_process";
import {hasPassingCoverage} from "../check_tap_contracts.mjs";

// Node 26/V8 scope: the extracted response cache and its contract vectors.
// A missing source row or a failed test must never pass as empty coverage.
const result = spawnSync(process.execPath, [
  "--test", "--test-reporter=tap", "--experimental-test-coverage",
  "--test-coverage-include=**/static/search/requests/infrastructure/response-cache.js",
  "--test-coverage-lines=100", "--test-coverage-branches=100", "--test-coverage-functions=100",
  "tests/search/response-cache/test_search_response_cache_contract.js"
], {encoding: "utf8"});
if (result.stdout) process.stdout.write(result.stdout);
if (result.stderr) process.stderr.write(result.stderr);
if (result.error) throw result.error;
const text = result.stdout || "";
const required = [
  "cache preserves LRU access order and exact expiration boundary",
  "has promotes live entries and undefined values throw without insertion",
  "byte accounting bounds entries and bypasses oversize without corrupting survivors",
  "replacement resets TTL, byte count and LRU position",
  "oversize replacement and serialization errors retire the previous key",
  "the independent one-MiB entry cap rejects larger entries even with a larger total budget"
].map(name => ({name}));
if (result.status !== 0 || !hasPassingCoverage(text, {
  source: "response-cache.js", required, completeReport: true, coverageMarkers: true
})) {
  console.error("Search response cache coverage requires passing named tests and exactly one fully covered source row");
  process.exitCode = 1;
}
