// V8 coverage of historical PDF OCR book validation, not complete Reader.
import {spawnSync} from 'node:child_process';
import {hasPassingCoverage} from "../check_tap_contracts.mjs";
const minimum=[100,100,100];
const test='tests/reader/pdf-search/test_pdf_book_validate.mjs';
const required=[
  'validated OCR book and nested geometry preserve reference identity',
  'book envelope fails closed for corrupt or mismatched identity',
  'page and Unicode mapping bounds reject invalid records',
  'box-free large text avoids Unicode iteration and invalid mappings publish nothing'
].map(name=>({name}));
const result=spawnSync(process.execPath,['--test','--test-concurrency=1','--test-reporter=tap',
  '--experimental-test-coverage','--test-coverage-include=**/static/reader/search/reader-pdf-book-validate.mjs',
  ...minimum.map((value,index)=>`--test-coverage-${['lines','branches','functions'][index]}=${value}`),test],
  {encoding:'utf8',timeout:45000,killSignal:'SIGKILL'});
if(result.stdout)process.stdout.write(result.stdout);
if(result.stderr)process.stderr.write(result.stderr);
if(result.error)throw result.error;
const text = result.stdout || "";
if (result.status !== 0 || !hasPassingCoverage(text, {source: "reader-pdf-book-validate.mjs", minimum, required, completeReport: true, coverageMarkers: true})) {
  console.error('PDF book validation requires named contracts and one coverage row above each minimum');
  process.exitCode = 1;
}
