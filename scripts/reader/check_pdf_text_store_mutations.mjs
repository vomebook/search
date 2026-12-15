// Targeted cache safety mutants. The temporary fixture never edits production.
import {spawnSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync, writeFileSync, symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';

const source=readFileSync('static/reader/pdf/reader-pdf-text-store.mjs','utf8');
const contracts=readFileSync('tests/reader/pdf-search/test_pdf_text_store.mjs','utf8');

const probes=[
  {name:'sync throw does not abort',before:'catch (_) { fail(); }\n        }).catch(reject);',
    after:'catch (_) {}\n        }).catch(reject);',diagnostic:'sync abort must precede settlement',test:'synchronous work throw aborts queued write before promise settles'},
  {name:'transaction error handler removed',before:'tx.onerror = event => { failed = true; if (event.defaultPrevented) fail(); };',
    after:'tx.onerror = () => {};',diagnostic:'synthetic transaction error must fail',test:'synthetic transaction error completes before settlement'},
  {name:'prevented error does not abort',before:'tx.onerror = event => { failed = true; if (event.defaultPrevented) fail(); };',
    after:'tx.onerror = event => { failed = true; };',diagnostic:'prevented error must abort before settlement',test:'synthetic transaction error aborts before settlement'},
  {name:'transaction error resolves early',before:'tx.onerror = event => { failed = true; if (event.defaultPrevented) fail(); };',
    after:'tx.onerror = event => { resolve(null); };',diagnostic:'default abort must precede settlement',test:'duplicate add defaults to abort before promise settles'},
  {name:'cache key omits version',before:'["pdf-search-han-space-v1",source,version,pageCount,engine]',
    after:'["pdf-search-han-space-v1",source,pageCount,engine]',diagnostic:'key must bind every identity field',test:'keys are stable, identity-bound and reject invalid inputs'},
  {name:'page identity not checked',before:'entry.key === key && entry.page === page &&',
    after:'entry.key === key && true &&',diagnostic:'corrupt page must be rejected',test:'corrupt records fail closed and a bad ledger resets the shared budget'},
  {name:'expired page accepted',before:'now()-entry.savedAt < limits.ttl',
    after:'true',diagnostic:'TTL is exclusive at the boundary',test:'entry, age, time reversal and invalid arguments fail closed'},
  {name:'future page accepted',before:'entry.savedAt <= now() &&',
    after:'true &&',diagnostic:'future savedAt is not accepted',test:'entry, age, time reversal and invalid arguments fail closed'},
  {name:'corrupt ledger retained',before:'!ledger || !Number.isSafeInteger(ledger.bytes) || !Number.isSafeInteger(ledger.count) || ledger.bytes < 0 || ledger.count < 0',
    after:'!ledger',diagnostic:'corrupt ledger must purge old page',test:'corrupt records fail closed and a bad ledger resets the shared budget'},
  {name:'count sync throw treated as empty',before:'const count = pages.count();',
    after:'let count; try { count = pages.count(); } catch (_) { proceed(); return; }',diagnostic:'count failure must fail',test:'zero ledger count sync failure rolls back before settlement'},
  {name:'count success handler ignores thrown work',before:'count.onsuccess = () => {\n                try { if (count.result !== 0) reset(); else proceed(); }\n                catch (_) { fail(); }',
    after:'count.onsuccess = () => {\n                try { if (count.result !== 0) reset(); else proceed(); }\n                catch (_) {}',diagnostic:'count handler abort must precede settlement',test:'zero ledger count handler throw aborts before settlement'},
  {name:'zero ledger ignores hidden pages',before:'if (count.result !== 0) reset(); else proceed();',
    after:'if (false) reset(); else proceed();',diagnostic:'zero ledger must purge hidden pages',test:'zero ledger detects hidden pages and asymmetric counters'},
  {name:'zero byte mismatch ignored',before:'if ((ledger.bytes === 0) !== (ledger.count === 0)) return reset();',
    after:'if (ledger.count === 0 && ledger.bytes !== 0) return reset();',diagnostic:'zero ledger must purge hidden pages',test:'zero ledger detects hidden pages and asymmetric counters'},
  {name:'zero count mismatch ignored',before:'if ((ledger.bytes === 0) !== (ledger.count === 0)) return reset();',
    after:'if (ledger.bytes === 0 && ledger.count !== 0) return reset();',diagnostic:'zero ledger must purge hidden pages',test:'zero ledger detects hidden pages and asymmetric counters'},
  {name:'in-flight limit removed',before:'writes >= 2 || pendingBytes+bytes > 1024*1024',
    after:'false',diagnostic:'in-flight writes must be bounded',test:'concurrent writes share the ledger and bound in-flight writes'},
  {name:'stored byte count not validated',before:'entry.bytes === cost(entry.id,entry.text) &&',
    after:'true &&',diagnostic:'corrupt page must be rejected',test:'corrupt records fail closed and a bad ledger resets the shared budget'},
  {name:'corrupt replacement accounting',before:'if (!validStoredCost(previous.result) || previous.result.bytes > ledger.bytes || ledger.count < 1) return reset();',
    after:'if (false) return reset();',diagnostic:'replacement must purge untrusted accounting',test:'corrupt replacement and eviction reset accounting before committing new data'},
  {name:'full replacement commits deletion',before:'if (!full()) commit(); else tx.abort();',
    after:'if (!full()) commit();',diagnostic:'failed replacement must preserve original page',test:'full replacement rolls back when damaged rows are absent from the index'},
  {name:'corrupt eviction accounting',before:'if (!validStoredCost(row.value) || row.value.bytes > ledger.bytes || ledger.count < 1) return reset();',
    after:'if (false) return reset();',diagnostic:'eviction must purge untrusted accounting',test:'corrupt replacement and eviction reset accounting before committing new data'}
];
function validTap(text,target,passing,diagnostic){
  const lines=(text||'').replace(/\r\n/g,'\n').split('\n');
  const results=lines.filter(line=>/^(?:not )?ok \d+ - /.test(line));
  const active=results.filter(line=>!/# SKIP(?: |$)/.test(line));
  const skipped=results.length-active.length;
  const summary={tests:results.length,pass:passing?1:0,fail:passing?0:1,skipped,cancelled:0,todo:0,suites:0};
  return lines[0] === 'TAP version 13' && active.length === 1 && active[0] === `${passing ? 'ok' : 'not ok'} 1 - ${target}` &&
    lines.filter(line => line === `# Subtest: ${target}`).length === 1 && hasExpectedTapPlan(lines, summary) &&
    (passing || hasExpectedAssertion(lines, target, diagnostic));
}

function hasExpectedTapPlan(lines, summary) {
  return lines.filter(line => /^# Subtest: /.test(line)).length === summary.tests &&
    lines.filter(line => /^1\.\.\d+$/.test(line)).length === 1 && lines.includes(`1..${summary.tests}`) &&
    Object.entries(summary).every(([key, value]) =>
      lines.filter(line => line.startsWith(`# ${key} `)).length === 1 && lines.includes(`# ${key} ${value}`));
}

function hasExpectedAssertion(lines, target, diagnostic) {
  const start = lines.indexOf(`not ok 1 - ${target}`);
  const end = lines.findIndex((line, i) => i > start && (/^# Subtest: /.test(line) || /^1\.\.\d+$/.test(line)));
  const failure = lines.slice(start, end < 0 ? undefined : end).join('\n');
  return (failure.includes(`  error: '${diagnostic}'`) || failure.includes(`  error: |-\n    ${diagnostic}\n`)) &&
    /^  code: 'ERR_ASSERTION'$/m.test(failure) && /^  name: 'AssertionError'$/m.test(failure);
}

function classifyMutant(probe, result) {
  if (result.error || result.signal || result.stderr || result.status === null) {
    console.error(`${probe.name}: timed out or failed to execute`);
    return 'halt';
  }
  if (result.status === 0) {
    if (!validTap(result.stdout, probe.test, true)) {
      console.error(`${probe.name}: unexpected passing output`);
      return 'errors';
    }
    console.error(`${probe.name} mutant survived`);
    return 'survived';
  }
  if (!validTap(result.stdout, probe.test, false, probe.diagnostic)) {
    console.error(`${probe.name}: unexpected failure\n${result.stdout || ''}`);
    return 'errors';
  }
  return 'killed';
}

const originalImport='../../../static/reader/pdf/reader-pdf-text-store.mjs';
function runMutant(probe, mutant) {
  const temp=mkdtempSync(join(tmpdir(),'pdf-text-store-mutant-'));
  try{
    symlinkSync(resolve('node_modules'),join(temp,'node_modules'),'dir');
    const target=join(temp,'reader-pdf-text-store.mjs');
    if(contracts.split(originalImport).length!==2)throw new Error('expected exactly one text-store import');
    writeFileSync(join(temp,'test.mjs'),contracts.replace(originalImport,'./reader-pdf-text-store.mjs'));
    // Node's in-process runner can swallow module evaluation errors; report
    // them outside TAP so they cannot masquerade as a valid mutant kill.
    const runner=join(temp,'runner.mjs');
    writeFileSync(runner, "try { await import('./test.mjs'); } catch (error) { console.error('fixture import failure', error); process.exitCode = 1; }\n");
    // Run the fixture in the directly spawned process so the timeout cannot orphan
    // a test-runner worker. SIGKILL also handles a blocked event loop or handler.
    const args=['--test','--test-isolation=none','--test-reporter=tap',`--test-name-pattern=^${probe.test.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')}$`,runner];
    const run=()=>spawnSync(process.execPath,args,{encoding:'utf8',timeout:15000,killSignal:'SIGKILL'});
    writeFileSync(target,source);
    const baseline=run();
    if (baseline.error || baseline.signal || baseline.stderr || baseline.status !== 0 || !validTap(baseline.stdout, probe.test, true)) {
      console.error(`${probe.name}: baseline failed`);
      return 'halt';
    }
    writeFileSync(target,mutant);
    const result=run();
    return classifyMutant(probe, result);
  } finally {rmSync(temp,{recursive:true,force:true});}
}

function countMutantResults(probes) {
  const counts = {killed: 0, survived: 0, errors: 0};
  const mutants = new Set();
  for(const probe of probes){
    const pieces = source.split(probe.before);
    if (pieces.length !== 2) {
      console.error(`${probe.name}: expected exactly one target`);
      counts.errors++;
      continue;
    }
    const mutant = pieces.join(probe.after);
    if (mutant === source || mutants.has(mutant)) {
      console.error(`${probe.name}: unchanged or duplicate mutant`);
      counts.errors++;
      continue;
    }
    mutants.add(mutant);
    const outcome = runMutant(probe, mutant);
    if (outcome === 'halt') {
      counts.errors++;
      break;
    }
    counts[outcome]++;
  }
  return counts;
}

const counts = countMutantResults(probes);
console.log(JSON.stringify({scope:'targeted PDF text-store safety mutations',total:probes.length,...counts}));
if (counts.killed !== probes.length || counts.survived || counts.errors) process.exitCode = 1;
