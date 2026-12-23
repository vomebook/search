// Node 26/V8: scoped URL trust boundary, not the complete PDF Worker.
import {spawnSync} from 'node:child_process';
import {hasPassingCoverage} from "../check_tap_contracts.mjs";
const minimum=[100,100,100];
const test='tests/reader/pdf-search/test_pdf_book_url.mjs';
const required=[{name:'immutable origins, scopes and credentials are constrained'}];
const result=spawnSync(process.execPath,['--test','--test-concurrency=1','--test-reporter=tap',
  '--experimental-test-coverage','--test-coverage-include=**/static/reader/search/reader-pdf-book-url.mjs',
  ...minimum.map((value,index)=>`--test-coverage-${['lines','branches','functions'][index]}=${value}`),test],
  {encoding:'utf8',timeout:45000,killSignal:'SIGKILL'});
if(result.stdout)process.stdout.write(result.stdout);
if(result.stderr)process.stderr.write(result.stderr);
if(result.error)throw result.error;
const text = result.stdout || "";
if (result.status !== 0 || !hasPassingCoverage(text, {source: "reader-pdf-book-url.mjs", minimum, required, completeReport: true})) {
  console.error('PDF book URL requires its named passing contract and one coverage row above each minimum');
  process.exitCode = 1;
}
