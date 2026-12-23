// V8 coverage of legacy PDF book-page compaction only.
import {spawnSync} from 'node:child_process';
import {hasPassingCoverage} from "../check_tap_contracts.mjs";
const minimum=[100,100,100];
const test='tests/reader/pdf-search/test_pdf_book_compact.mjs';
const required=[
  'legacy text and geometry survive without duplicate layout',
  'empty spans and absent optional fields preserve old representation'
].map(name=>({name}));
const result=spawnSync(process.execPath,['--test','--test-concurrency=1','--test-reporter=tap',
  '--experimental-test-coverage','--test-coverage-include=**/static/reader/search/reader-pdf-book-compact.mjs',
  ...minimum.map((value,index)=>`--test-coverage-${['lines','branches','functions'][index]}=${value}`),test],
  {encoding:'utf8',timeout:45000,killSignal:'SIGKILL'});
if(result.stdout)process.stdout.write(result.stdout);
if(result.stderr)process.stderr.write(result.stderr);
if(result.error)throw result.error;
const text = result.stdout || "";
if (result.status !== 0 || !hasPassingCoverage(text, {source: "reader-pdf-book-compact.mjs", minimum, required, completeReport: true, coverageMarkers: true})) {
  console.error('PDF book compaction requires named contracts and one coverage row above each minimum');
  process.exitCode = 1;
}
