import {spawnSync} from 'node:child_process';
import {hasCompleteFlatTapReport, hasPassingTapContracts} from '../check_tap_contracts.mjs';

// Seven pre-existing file-level Node scripts, not seven unit cases or a claim
// of coverage over the complete DjVu implementation.
const markers = {
  only: 'PDF and DjVu primary reading, no legacy image fallback, OCR retention passed',
  png: 'Pages historical PNG metadata and zoom anchor passed',
  range: 'DjVu range bounds, identity, retries, caching and cancellation passed',
  range_fallback: 'ignored Range falls back to full original, never page images',
  scheduler: 'DjVu scheduler cancellation, ordering, deduplication, LRU and closure passed',
  source_integrity: 'DjVu dataset source size, hash, cancellation and map-failure guards passed',
  worker: 'DjVu Worker bounds, errors, timeout, cancellation and geometry checks passed'
};

// File names are literal data so the CI test inventory can account for every
// script this contract runs; a computed name would hide them from that check.
const testScripts = {
  only: 'tests/reader/djvu/test_reader_djvu_only.mjs',
  png: 'tests/reader/djvu/test_reader_djvu_png.mjs',
  range: 'tests/reader/djvu/test_reader_djvu_range.mjs',
  range_boundaries: 'tests/reader/djvu/test_reader_djvu_range_boundaries.mjs',
  range_fallback: 'tests/reader/djvu/test_reader_djvu_range_fallback.mjs',
  scheduler: 'tests/reader/djvu/test_reader_djvu_scheduler.mjs',
  source_integrity: 'tests/reader/djvu/test_reader_djvu_source_integrity.mjs',
  worker: 'tests/reader/djvu/test_reader_djvu_worker.mjs'
};

/** @param {keyof typeof testScripts} name */
const testScript = name => testScripts[name];
const fileContract = name => ({name: testScript(name), marker: markers[name]});

function runTap(args, forward = true) {
  const result = spawnSync(process.execPath, args, {encoding: 'utf8'});
  if (forward) {
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
  }
  if (result.error) throw result.error;
  return result;
}

// The audit scripts are named literally so the CI test inventory can account
// for each file; a computed name would hide them from that evidence check.
const auditScripts = ['tests/reader/djvu/test_reader_djvu_audit.mjs',
  'tests/reader/djvu/test_reader_djvu_text_runtime.mjs',
  'tests/reader/djvu/test_reader_djvu_engine_cleanup.mjs'];

function checkAuditContracts() {
  const audit = runTap(['--test', '--test-reporter=tap', ...auditScripts], false);
  const complete = audit.status === 0 && hasCompleteFlatTapReport(audit.stdout || '');
  if (!complete) process.stderr.write((audit.stdout || '') + (audit.stderr || ''));
  return complete;
}

function hasBaseContractMarkers(text) {
  const lines = text.split(/\r?\n/);
  return Object.keys(markers).map(fileContract).every(({name, marker}) => {
    const index = lines.indexOf(`# Subtest: ${name}`);
    const expected = '# ' + marker;
    return index > 0 && (lines[index - 1] === expected || lines[index - 1].startsWith(expected + ' '));
  });
}

function hasScopedCoverage(text, filename, minimum) {
  const lines = text.split(/\r?\n/);
  const reportMarkers = ['# start of coverage report', '# end of coverage report'];
  if (!reportMarkers.every(marker => lines.filter(line => line === marker).length === 1)) return false;
  const rows = lines.flatMap(line => {
    const match = /^\s*#\s*(reader-djvu-[a-z]+\.mjs)\s*\|\s*(\d+(?:\.\d+)?)\s*\|\s*(\d+(?:\.\d+)?)\s*\|\s*(\d+(?:\.\d+)?)\s*\|/.exec(line);
    return match?.[1] === filename ? [match.slice(2).map(Number)] : [];
  });
  return rows.length === 1 && rows[0].every((value, index) => value >= minimum[index]);
}

function checkModuleCoverage({module, minimum, scripts, required, serial = true}) {
  const filename = `reader-djvu-${module}.mjs`;
  const result = runTap(['--test', ...(serial ? ['--test-concurrency=1'] : []), '--test-reporter=tap',
    '--experimental-test-coverage', `--test-coverage-include=**/static/reader/pdf/${filename}`,
    ...minimum.map((value, index) => `--test-coverage-${['lines', 'branches', 'functions'][index]}=${value}`),
    ...scripts]);
  const text = result.stdout || '';
  return result.status === 0 && hasPassingTapContracts(text, required) &&
    hasCompleteFlatTapReport(text) && hasScopedCoverage(text, filename, minimum);
}

function coverageContracts() {
  const worker = fileContract('worker');
  const scheduler = fileContract('scheduler');
  const identity = fileContract('source_integrity');
  const loaderRequired = [identity, fileContract('range_fallback')];
  // Each floor applies only to the named module. Range also requires the
  // synthetic transport regression and the two named boundary cases.
  return [
    {module: 'range', minimum: [100, 88, 80], serial: false,
      scripts: [testScript('range'), testScript('range_boundaries')],
      required: [fileContract('range'), {name: 'reads reject invalid lengths and offsets without dispatching new windows'},
        {name: 'Content-Range decimal coordinates are bounded and identity-pinned'}]},
    {module: 'worker', minimum: [100, 93, 100], scripts: [worker.name], required: [worker]},
    {module: 'scheduler', minimum: [100, 92, 100], scripts: [scheduler.name], required: [scheduler]},
    {module: 'adapter', minimum: [99, 90, 100], scripts: [worker.name], required: [worker]},
    {module: 'identity', minimum: [100, 96, 100], scripts: [identity.name], required: [identity]},
    {module: 'loader', minimum: [100, 85, 100], scripts: loaderRequired.map(({name}) => name), required: loaderRequired}
  ];
}

function main() {
  const required = Object.keys(markers).map(name => ({name: testScript(name)}));
  const result = runTap(['--test', '--test-concurrency=1', '--test-reporter=tap', ...required.map(({name}) => name)]);
  const auditComplete = checkAuditContracts();
  // Run every module even if a different check fails so all reports remain visible.
  const coverageComplete = coverageContracts().map(checkModuleCoverage).every(Boolean);
  const text = result.stdout || '';
  if (result.status !== 0 || !auditComplete || !coverageComplete || !hasBaseContractMarkers(text) ||
      !hasPassingTapContracts(text, required) || !hasCompleteFlatTapReport(text)) {
    console.error('DjVu contracts require seven named scripts, completion markers and zero skipped/TODO');
    process.exitCode = 1;
  }
}

main();
