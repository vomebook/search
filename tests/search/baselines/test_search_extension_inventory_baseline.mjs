// Expectations were pinned against the original inline declarations before extraction.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { readSearchAppSource } from '../../support/search_app_source.js';

const context = vm.createContext({});
const filename = path.join(process.cwd(), 'static/search/catalog/domain/file-types.js');
vm.runInContext(fs.readFileSync(filename, 'utf8'), context, {filename});
const host = readSearchAppSource(process.cwd());
for (const pattern of [/^const ORDERED_EXTENSIONS = [^\n]+/m, /^const FILE_ICON_MAP = [^\n]+/m,
  /^function getFileIconType\([^]*?^}/m]) {
  const match = host.match(pattern);
  assert.ok(match, `host declaration missing: ${pattern}`);
  vm.runInContext(match[0], context);
}
const evaluate = code => vm.runInContext(code, context);
const local = value => JSON.parse(JSON.stringify(value));

const extensions = ['pdf', 'djvu', 'txt', 'md', 'epub', 'mobi', 'azw', 'azw3', 'fb2', 'fbz', 'chm',
  'doc', 'docx', 'odt', 'rtf', 'wps', 'caj', 'kdh', 'nh', 'pdz', 'xls', 'xlsx', 'csv', 'ods', 'ppt', 'pptx', 'pps',
  'odp', 'ps', 'jpg', 'jpeg', 'png', 'gif', 'bmp', 'tif', 'tiff', 'webp', 'psd', 'html', 'htm', 'mht',
  'mhtml', 'markdown', 'vcf', 'ini', 'mp3', 'wav', 'm4a', 'aac', 'flac', 'mpga', 'wma', 'asf', 'ape', 'amr',
  'mp4', 'm4v', 'mov', 'flv', 'f4v', 'rm', 'rmvb', 'mkv', 'avi', 'mpg', 'mpeg', 'mts', 'ts', 'wmv', 'asx', 'swf'];
const expectedIcons = {
  pdf: 'pdf', txt: 'text', mht: 'text', epub: 'book', mobi: 'book', azw: 'book',
  azw3: 'book', fb2: 'book', fbz: 'book', djvu: 'pdf', djv: 'pdf', chm: 'book',
  caj: 'book', kdh: 'book', nh: 'book', pdz: 'book', ccrd: 'book', bha: 'book', doc: 'doc', docx: 'doc',
  odt: 'doc', rtf: 'doc', wps: 'doc', ppt: 'ppt', pptx: 'ppt', pps: 'ppt',
  odp: 'ppt', xls: 'xls', xlsx: 'xls', ods: 'xls', csv: 'xls', jpg: 'image',
  jpeg: 'image', png: 'image', gif: 'image', tif: 'image', tiff: 'image', bmp: 'image',
  webp: 'image', svg: 'image', psd: 'image', html: 'code', htm: 'code', mhtml: 'text',
  aspx: 'code', css: 'code', js: 'code', xml: 'code', json: 'code', ini: 'code',
  bat: 'code', mp4: 'video', m4v: 'video', mov: 'video', flv: 'video', swf: 'video', asx: 'video',
  rm: 'video', rmvb: 'video', wmv: 'video', mpg: 'video', mpeg: 'video', mkv: 'video',
  avi: 'video', mts: 'video', ts: 'video', f4v: 'video', mp3: 'audio', wav: 'audio',
  wma: 'audio', asf: 'audio', ape: 'audio', m4a: 'audio', aac: 'audio', amr: 'audio', flac: 'audio',
  mpga: 'audio', iso: 'archive', msi: 'archive', dat: 'archive', zip: 'archive', rar: 'archive',
  '7z': 'archive', tar: 'archive', gz: 'archive', tgz: 'archive', bz2: 'archive', tbz: 'archive',
  tbz2: 'archive', xz: 'archive', txz: 'archive', zst: 'archive', lz: 'archive', lzma: 'archive',
  lzh: 'archive', lha: 'archive', ace: 'archive', arj: 'archive', cab: 'archive', cpio: 'archive',
  z: 'archive', jar: 'archive', war: 'archive', apk: 'archive', xpi: 'archive', crx: 'archive',
  deb: 'archive', rpm: 'archive', dmg: 'archive', pkg: 'archive', xar: 'archive', zipx: 'archive',
  alz: 'archive', egg: 'archive', exe: 'exe', db: 'database', itf: 'database', url: 'text',
  vcf: 'text', hhc: 'text', ps: 'pdf', md: 'markdown', markdown: 'markdown',
};

test('all 71 ordered filter extensions are pinned, including case-sensitive lookup', () => {
  assert.equal(extensions.length, 71);
  assert.deepEqual(local(evaluate('ORDERED_EXTENSIONS')), extensions);
  assert.equal(evaluate(`ORDERED_EXTENSIONS.indexOf('pdf')`), 0);
  assert.equal(evaluate(`ORDERED_EXTENSIONS.indexOf('PDF')`), -1);
  assert.equal(evaluate(`ORDERED_EXTENSIONS.indexOf('new-format')`), -1);
});

test('all 123 icon mappings and their case-insensitive lookup are pinned', () => {
  assert.equal(Object.keys(expectedIcons).length, 123);
  assert.deepEqual(local(evaluate('FILE_ICON_MAP')), expectedIcons);
  for (const [extension, icon] of Object.entries(expectedIcons)) {
    context.input = extension;
    assert.equal(evaluate('getFileIconType(input)'), icon, extension);
    context.input = extension.toUpperCase();
    assert.equal(evaluate('getFileIconType(input)'), icon, extension.toUpperCase());
  }
});

test('fallback, inherited keys, errors and lowercase invocation match the original', () => {
  for (const value of [undefined, null, false, 0, '', 'unknown']) {
    context.input = value;
    assert.equal(evaluate('getFileIconType(input)'), 'file');
  }
  assert.equal(evaluate(`typeof getFileIconType('__proto__')`), 'object');
  assert.equal(evaluate(`typeof getFileIconType('constructor')`), 'function');
  for (const value of [true, 1, {}, Symbol('x')]) {
    context.input = value;
    assert.throws(() => evaluate('getFileIconType(input)'), {name: 'TypeError'});
  }
  assert.deepEqual(local(evaluate(`(() => {
    let calls = 0;
    const input = {toLowerCase() { calls++; return 'pdf'; }};
    return {value:getFileIconType(input), calls};
  })()`)), {value: 'pdf', calls: 1});
  assert.throws(() => evaluate(`getFileIconType({toLowerCase(){throw new Error('lowercase');}})`),
    {message: 'lowercase'});
});

test('original lexical inventories cannot be reassigned or shadowed through global properties', () => {
  assert.equal(evaluate("Object.hasOwn(globalThis, 'ORDERED_EXTENSIONS')"), false);
  assert.equal(evaluate("Object.hasOwn(globalThis, 'FILE_ICON_MAP')"), false);
  assert.throws(() => evaluate('ORDERED_EXTENSIONS = []'), {name: 'TypeError'});
  assert.throws(() => evaluate('FILE_ICON_MAP = {}'), {name: 'TypeError'});
  assert.throws(() => evaluate('const ORDERED_EXTENSIONS = []'), {name: 'SyntaxError'});
  assert.throws(() => evaluate('const FILE_ICON_MAP = {}'), {name: 'SyntaxError'});
});

test('const bindings retain their original mutable array and map contents', () => {
  evaluate("ORDERED_EXTENSIONS.push('probe-extension'); FILE_ICON_MAP['probe-extension'] = 'audio'");
  assert.equal(evaluate("ORDERED_EXTENSIONS.indexOf('probe-extension')"), 71);
  assert.equal(evaluate("getFileIconType('PROBE-EXTENSION')"), 'audio');
  evaluate("ORDERED_EXTENSIONS.pop(); delete FILE_ICON_MAP['probe-extension']");
});

test('inventory data is isolated between script evaluations', () => {
  const other = vm.createContext({});
  vm.runInContext(fs.readFileSync(filename, 'utf8'), other, {filename});
  evaluate("ORDERED_EXTENSIONS.push('temporary'); FILE_ICON_MAP.temporary = 'audio'");
  assert.equal(vm.runInContext('VoiceOfMLSearchFileTypes.orderedExtensions.length', other), 71);
  assert.equal(vm.runInContext("Object.hasOwn(VoiceOfMLSearchFileTypes.fileIconMap, 'temporary')", other), false);
  evaluate("ORDERED_EXTENSIONS.pop(); delete FILE_ICON_MAP.temporary");
});
