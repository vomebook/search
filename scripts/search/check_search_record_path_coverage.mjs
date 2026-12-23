import {spawnSync} from "node:child_process";
import {hasPassingCoverage} from "../check_tap_contracts.mjs";

// Node 26/V8: only the extracted path module and its compatibility vectors.
// Require a real source row as well as passing tests and full coverage.
const result = spawnSync(process.execPath, [
  "--test", "--test-reporter=tap", "--experimental-test-coverage",
  "--test-coverage-include=**/static/search/catalog/domain/record-path.js",
  "--test-coverage-lines=100", "--test-coverage-branches=100", "--test-coverage-functions=100",
  "tests/search/record-path/test_search_record_path.js"
], {encoding: "utf8"});
if (result.stdout) process.stdout.write(result.stdout);
if (result.stderr) process.stderr.write(result.stderr);
if (result.error) throw result.error;
const text = result.stdout || "";
const required = [{name: "tests/search/record-path/test_search_record_path.js",
  marker: "search record paths preserve filenames, separators and URL encoding"}];
if (result.status !== 0 || !hasPassingCoverage(text, {source: "record-path.js", required})) {
  console.error("Search record path coverage gate requires passing named tests and exactly one fully covered source row");
  process.exitCode = 1;
}
