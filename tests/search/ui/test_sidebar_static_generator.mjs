import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

test('sidebar static generator writes one lazy payload per directory with shallow tree and order', () => {
  const root = mkdtempSync(join(tmpdir(), 'sidebar-static-'));
  try {
    const data = join(root, 'data'), output = join(root, 'static');
    mkdirSync(data, { recursive: true });
    mkdirSync(output, { recursive: true });
    const gz = (name, value) => writeFileSync(join(data, name), gzipSync(JSON.stringify(value)));
    gz('folder_browser.json.gz', { 'VoiceOfML/Demo': {
      '': { d: [{ n: 'docs', c: 2 }], f: [] },
      'docs': { d: [{ n: 'sub', c: 2 }], f: [{ n: 'readme', e: 'txt', t: true, s: 2, p: '0/1' }] },
      'docs/sub': { d: [], f: [{ n: 'book', e: 'pdf', t: false, s: 3 }] },
    } });
    gz('folder_tree.json.gz', { 'VoiceOfML/Demo': [{ n: 'Demo', c: 3, df: false, ch: [
      { n: 'docs', c: 2, df: true, ch: [{ n: 'sub', c: 1, df: true }] },
    ] }] });
    gz('search_data.json.gz', {
      rp: ['VoiceOfML/Demo'], fd: [['docs'], ['docs', 'sub']],
      rc: [[0, 'book', 'pdf', 1, 3, 0], [0, 'readme', 'txt', 0, 2, 1, '0/1']],
    });
    writeFileSync(join(data, 'generation-manifest.json'), JSON.stringify({ generation: 'gen-test-1' }));
    const run = spawnSync(process.execPath, ['scripts/build/build_sidebar_browser.mjs', output, data], { cwd: process.cwd(), encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    const base = join(output, 'sidebar-static', 'Demo');
    const rootPayload = JSON.parse(readFileSync(join(base, 'root.json'), 'utf8'));
    assert.deepEqual(Object.keys(rootPayload).sort(), ['files', 'folders', 'generation', 'node', 'path', 'repo']);
    assert.equal(rootPayload.generation, 'gen-test-1');
    assert.equal(rootPayload.path, '');
    assert.equal(rootPayload.node.isRoot, true);
    assert.deepEqual(rootPayload.node.children.map(child => child.name), ['docs']);
    assert.equal(Object.prototype.hasOwnProperty.call(rootPayload.node.children[0], 'children'), false);
    const docs = JSON.parse(readFileSync(join(base, 'p646f6373.json'), 'utf8'));
    assert.equal(docs.path, 'docs');
    assert.equal(docs.node.name, 'docs');
    assert.equal(docs.node.showSelfToggle, true);
    assert.equal(docs.files[0].o, 1);
    const sub = JSON.parse(readFileSync(join(base, 'p646f63732f737562.json'), 'utf8'));
    assert.equal(sub.path, 'docs/sub');
    assert.equal(sub.files[0].o, 0);
    assert.equal(sub.node.children.length, 0);
    const bundle = JSON.parse(readFileSync(join(base, 'p646f6373.bundle.json'), 'utf8'));
    assert.deepEqual(Object.keys(bundle).sort(), ['entries', 'generation', 'path', 'repo']);
    assert.equal(bundle.repo, 'VoiceOfML/Demo');
    assert.equal(bundle.path, 'docs');
    assert.equal(bundle.generation, 'gen-test-1');
    assert.deepEqual(Object.keys(bundle.entries).sort(), ['docs', 'docs/sub']);
    assert.deepEqual(bundle.entries['docs'].folders, [{ n: 'sub', c: 2 }]);
    assert.equal(bundle.entries['docs'].files[0].o, 1);
    assert.equal(bundle.entries['docs/sub'].files[0].o, 0);
    assert.equal(bundle.entries['docs'].node.name, 'docs');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
