// Node 26/V8: the PDF book-search client under synthetic Worker contracts only.
import {spawnSync} from 'node:child_process';
import {hasPassingCoverage} from "../check_tap_contracts.mjs";

const minimum=[100,100,100];
const required=[
  'worker starts with module URL and forwards the unchanged configuration',
  'search progress and page requests preserve request and session identity',
  'a newer request rejects the previous one and ignores stale replies',
  'a page requested during progress uses the current partial session',
  'cancel before ready terminates the owner and retries with a fresh worker',
  'cancel after ready keeps the owner and clears the page session',
  'worker error rejects current and future requests until cancellation resets it',
  'worker result errors reject once without permanently marking the client failed',
  'dispose cancels the pending request, terminates the owner and rejects new work',
  'prefetch cannot interrupt pending search or consume sequence',
  'prefetch cannot interrupt pending page or consume sequence',
  'prefetch reentered from progress cannot interrupt search',
  'repeated prefetch replaces prefetch'
].map(name=>({name}));
const result=spawnSync(process.execPath,[
  '--test','--test-isolation=none','--test-concurrency=1','--test-reporter=tap','--experimental-test-coverage',
  '--test-coverage-include=**/static/reader/search/reader-pdf-book-search.mjs',
  ...minimum.map((value,index)=>`--test-coverage-${['lines','branches','functions'][index]}=${value}`),
  'tests/reader/pdf-search/test_pdf_book_client.mjs'
],{encoding:'utf8',timeout:45000,killSignal:'SIGKILL'});
if(result.stdout)process.stdout.write(result.stdout);
if(result.stderr)process.stderr.write(result.stderr);
if(result.error)throw result.error;
const text = result.stdout || "";
if (result.status !== 0 || !hasPassingCoverage(text, {source: "reader-pdf-book-search.mjs", minimum, required, completeReport: true, coverageMarkers: true})) {
  console.error('PDF book-search client requires named contracts and exactly one source row above each minimum');
  process.exitCode = 1;
}
