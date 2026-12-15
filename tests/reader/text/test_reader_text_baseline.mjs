// Offline baseline for the actual text-format module; no source rewriting.
import assert from 'node:assert/strict';
import test from 'node:test';
import {createReaderTextFormat} from '../../../static/reader/formats/reader-text-format.mjs';
import {createReaderSpeech} from '../../../static/reader/ui/reader-speech.mjs';

class FakeText {
  constructor(value) { this.nodeType=3;this.data=value; }
  appendData(value) { this.data+=value; }
  get textContent() { return this.data; }
}
class FakeElement {
  constructor(tag) { this.tag=tag;this.children=[];this.className='';this.dataset={}; }
  appendChild(node) { this.children.push(node);return node; }
  replaceChildren(...nodes) { this.children=nodes; }
  get lastChild() { return this.children.at(-1) ?? null; }
  get textContent() { return this.children.map(child=>child.textContent).join(''); }
  set textContent(value) { this.children=value ? [new FakeText(value)] : []; }
}
function fixture({limit=1_000_000, waits=()=>Promise.resolve()}={}) {
  const old={document:globalThis.document,Node:globalThis.Node,security:globalThis.VoiceOfMLReaderSecurity};
  globalThis.document={createElement:tag=>new FakeElement(tag),createTextNode:value=>new FakeText(value)};
  globalThis.Node={TEXT_NODE:3};
  globalThis.VoiceOfMLReaderSecurity={LIMITS:{documentBytes:limit},assertResponseSize(response,max){
    const size=Number(response.headers.get('content-length'));
    if(size>max)throw Object.assign(new Error('READER_RESOURCE_LIMIT'),{code:'READER_RESOURCE_LIMIT'});
  }};
  const events=[],context={content:new FakeElement('content'),documentState:{title:'synthetic'},searchState:{query:''},
    nextReaderGeneration(name){events.push(name);},clearFullSearchMarks(){events.push('clear');},
    assertReaderActive(){},markReaderContentReady(){events.push('ready');},waitForReader:waits,
    trackReaderResource(cleanup){events.push('track');this.cleanup=cleanup;return()=>events.push('untrack');},
    readerAbortError:()=>new DOMException('closed','AbortError'),awaitReader:promise=>Promise.resolve(promise),
    status:new FakeElement('status'),fetchReaderResponse:async()=>{throw Error('unexpected retry');},
    setToc(toc){this.toc=toc;}};
  Object.assign(context,createReaderTextFormat(context));
  return {context,events,restore(){globalThis.document=old.document;globalThis.Node=old.Node;
    globalThis.VoiceOfMLReaderSecurity=old.security;}};
}
function responseChunks(chunks) {
  const stream = new ReadableStream({start(controller){for(const chunk of chunks)controller.enqueue(chunk);controller.close();}});
  return new Response(stream);
}

test('TXT layout retains raw text across streaming chunks, including hidden whitespace and chapters', async t => {
  const f=fixture(); t.after(f.restore);
  f.context.extension='txt';
  const line='            这是一段完整的正文。保留行内   空格。\r\n';
  const text='第一卷 总览\r\n'+line.repeat(5)+' \r\n\r\n　\r\n\t\r\n'+
    '第二节 续读\r\n'+line.repeat(8)+'第一章结束了。';
  const raw=encode(text), chunks=[];
  for(let i=0;i<raw.length;i+=43) chunks.push(raw.subarray(i,i+43));
  await f.context.renderPlainText(responseChunks(chunks));
  const root=f.context.content.children[0];
  assert.equal(root.textContent,text);
  const pieces=root.children.flatMap(block=>block.children);
  const hidden=pieces.filter(node=>node.className==='reader-text-padding');
  assert.equal(hidden.filter(node=>node.textContent===' '.repeat(10)).length,13);
  assert.ok(hidden.some(node=>node.textContent==='　\r\n\t\r\n'));
  assert.deepEqual(f.context.toc.map(({label,depth})=>[label,depth]),[['第一卷 总览',0],['第二节 续读',1]]);
  let activated=false;
  f.context.toc[1].target.scrollIntoView=()=>{activated=true;};
  f.context.toc[1].activate(); assert.ok(activated);
});

test('TXT layout leaves ordinary indents and one or two blank lines alone, and caps decoration', async t => {
  const f=fixture(); t.after(f.restore);
  f.context.extension='txt';
  const ordinary='标题\n  第一段。\n\n第二段\n\n\n          单行对齐';
  const large='第一章 绪论\n'+('字'.repeat(45000))+'\n\n\n\n结束';
  const dense='第一章 绪论\n'+('            这是测试段落。\n'.repeat(1030));
  const crossBlock='第一段\n'+'\n'.repeat(32800)+'第二段\n';
  for (const raw of [ordinary,large,dense,crossBlock]) {
    await f.context.renderPlainText(buffered(raw));
    const root=f.context.content.children.at(-1);
    assert.equal(root.textContent,raw);
    const hidden=root.children.flatMap(block=>block.children).filter(node=>node.className==='reader-text-padding');
    assert.equal(hidden.map(node=>node.textContent).join(''),raw===crossBlock?'\n'.repeat(32798):'');
    if (raw===large || raw===dense) assert.equal(f.context.toc[0].label,'第一章 绪论');
  }
});

test('large TXT keeps streaming and builds exact chapter anchors across packet and storage boundaries', async t => {
  const f=fixture(); t.after(f.restore);
  f.context.extension='txt';
  const first='第一章　开头', third='第三节 末尾';
  const prefix='\ufeff'+first+'\r\n'+'字😀'.repeat(11000)+'第二章 不是新行\n';
  const body=prefix+' '.repeat(33000)+'第二章　中段'+'\t'.repeat(500)+'\r\n'+
    '文'.repeat(42000)+'\r\n'+third;
  const raw=encode(body);
  const cut=encode('\ufeff'+first+'\r\n'+('字😀'.repeat(128))).length;
  let controller;
  const stream=new ReadableStream({start(active){controller=active;}});
  const pending=f.context.renderPlainText(new Response(stream));
  controller.enqueue(raw.subarray(0,cut));
  await new Promise(resolve=>setImmediate(resolve));
  assert.ok(f.events.includes('ready'));
  assert.equal(f.context.content.textContent,body.slice(1,1+first.length+2+128*3));
  assert.equal(f.context.toc,undefined);
  f.context.searchState.query='中段';
  for(let i=cut;i<raw.length;i+=719) controller.enqueue(raw.subarray(i,i+719));
  controller.close();
  await pending;
  const expected=[[first,0],['第二章　中段',0],[third,1]];
  assert.equal(f.context.content.textContent,body.slice(1));
  assert.deepEqual(f.context.toc.map(({label,depth})=>[label,depth]),expected);
  for (const {label,target} of f.context.toc) {
    assert.ok(label.startsWith(target.textContent));
    assert.equal(target.className,'reader-text-chapter-anchor');
  }
  assert.deepEqual(f.events.filter(e=>e==='search'||e==='clear'),['search','clear']);
  await f.context.renderPlainText(buffered(body));
  assert.equal(f.context.content.children.at(-1).textContent,body.slice(1));
  assert.deepEqual(f.context.toc.map(({label,depth})=>[label,depth]),expected);
});

test('large TXT outline caps entries without clipping the body', async t => {
  const f=fixture(); t.after(f.restore);
  f.context.extension='txt';
  const raw=Array.from({length:520},(_,i)=>`第${i+1}章 标题\n`).join('')+'文'.repeat(50000);
  await f.context.renderPlainText(buffered(raw));
  assert.equal(f.context.content.textContent,raw);
  assert.equal(f.context.toc.length,512);
  assert.equal(f.context.toc.at(-1).label,'第512章 标题');
});

const vCard = [
  'BEGIN:VCARD', 'VERSION:3.0', 'N:Example;Test;;;', 'FN:测试 Example', 'TITLE:Example role',
  'ORG:Team\\;A;Division', 'EMAIL;TYPE=WORK,INTERNET:work@example.invalid',
  'EMAIL;TYPE=HOME:home@example.invalid', 'TEL;TYPE="Work:Voice":+1-555-0100',
  'item1.ADR;TYPE=WORK:;;One Example St;Example City;;;', 'URL:https://example.invalid/',
  'NOTE:<img src="https://example.invalid/image">; folded', '\t文字\\nNew\\, line\\\\',
  'PHOTO;VALUE=URI:https://example.invalid/photo', 'END:VCARD', ''
].join('\r\n');

const encode = value => new TextEncoder().encode(value);
const buffered = value => ({headers:new Headers(),body:null,arrayBuffer:async()=>encode(value).buffer});

test('original VCF gets a text-only summary through direct and derived text paths', async t => {
  const f=fixture(); t.after(f.restore);
  const requests=[];
  t.mock.method(globalThis,'fetch',(...args)=>{requests.push(args);throw Error('unexpected fetch');});
  for (const [extension,metadata,response] of [
    ['vcf',null,responseChunks([encode(vCard.slice(0,32)),encode(vCard.slice(32))])],
    ['txt',{original_extension:'.VCF'},new Response(encode('\ufeff'+vCard))],
    ['txt',{original_extension:'vcf'},buffered(vCard)]
  ]) {
    Object.assign(f.context,{extension,resolvedReaderData:metadata});
    f.context.content.children.length=0;
    await f.context.renderPlainText(response);
    const root=f.context.content.children[0];
    assert.equal(root.className,'reader-text');
    assert.deepEqual(root.children.map(block=>[block.tag,block.className,...block.children.map(node=>node.nodeType)]),
      [['pre','reader-text-block',3]]);
    assert.equal(root.textContent,[
      '姓名：测试 Example','职务：Example role','单位：Team;A · Division',
      '电子邮箱：work@example.invalid','电子邮箱：home@example.invalid','电话：+1-555-0100',
      '地址：One Example St · Example City','网址：https://example.invalid/',
      '备注：<img src="https://example.invalid/image">; folded文字','New, line\\'
    ].join('\n'));
  }
  assert.deepEqual(requests,[]);
  await f.context.renderPlainText(new Response('begin:vcard\nn:Park;Min;;;\nfn:  \nversion:3.0\nend:vcard'));
  assert.equal(f.context.content.children.at(-1).textContent,'姓名：Park · Min');
});

test('vCard 4.0 supports grouped fields, quoted parameter lists and literal URIs', async t => {
  const f=fixture(); t.after(f.restore);
  const fetch=t.mock.method(globalThis,'fetch',()=>{throw Error('unexpected fetch');});
  Object.assign(f.context,{extension:'txt',resolvedReaderData:{original_extension:'.VCF',filename:'address-book.VCF'},
    documentState:{title:'Different display name'}});
  await f.context.renderPlainText(buffered([
    'BEGIN:VCARD', 'VERSION:4.0', 'FN;LANGUAGE=fr:Zoë Martin',
    'item2.TEL;TYPE="work","voice";VALUE=uri;PREF=1:tel:+1-202-555-0146;ext=7',
    'ADR;TYPE=work;LABEL="Floor 2, East; Wing":;;14 Sample\\; Road;Montréal;;;Canada',
    'NOTE;X-META="metadata;encoding=b":<b>literal</b>\\nSecond\\, line',
    'PHOTO:data:image/png;base64,AA==', 'URL:https://example.invalid/contact', 'END:VCARD', ''
  ].join('\r\n')));
  const [root]=f.context.content.children, [block]=root.children;
  assert.equal(block.tag,'pre');
  assert.deepEqual(block.children.map(node=>node.nodeType),[3]);
  assert.equal(root.textContent,[
    '姓名：Zoë Martin','电话：tel:+1-202-555-0146;ext=7','地址：14 Sample; Road · Montréal · Canada',
    '备注：<b>literal</b>','Second, line','网址：https://example.invalid/contact'
  ].join('\n'));
  assert.equal(fetch.mock.callCount(),0);
});

test('VCF fallback and non-VCF plain text preserve the original whitespace', async t => {
  const f=fixture(); t.after(f.restore);
  for (const value of [
    '', vCard.trimEnd().replace('END:VCARD',''), vCard+vCard,
    vCard.replace('VERSION:3.0\r\n',''), vCard.replace('3.0','5.0'),
    'BEGIN:VCARD\r\nVERSION:2.1\r\nN:Lee;Kai;;;\r\nFN;ENCODING=QUOTED-PRINTABLE:Kai=20Lee\r\nTEL;HOME:123\r\nEND:VCARD\r\n',
    vCard.replace('TITLE:Example role','not a field'), vCard.replace('TITLE:', 'TITLE;ENCODING=b:'),
    vCard.replace('3.0','4.0').replace('TITLE:', 'TITLE;ENCODING=b:'),
    vCard.replace('FN:', 'FN;CHARSET=ISO-8859-1:'),
    'BEGIN:VCARD\nVERSION:3.0\nTEL:123\nEND:VCARD',
    'BEGIN:VCARD\nVERSION:4.0\nN:Lee;Kai;;;\nEND:VCARD',
    'BEGIN:VCARD\nFN:Kai Lee\nVERSION:4.0\nEND:VCARD',
    'BEGIN:VCARD\nVERSION:3.0\nVERSION:4.0\nFN:Kai Lee\nEND:VCARD',
    ' \tfirst\r\n  second\r\n\r\n'
  ]) {
    f.context.content.children.length=0;
    f.context.extension='vcf';
    await f.context.renderPlainText(new Response(value));
    assert.equal(f.context.content.textContent,value);
    assert.ok(f.context.content.children[0].children.every(block=>
      block.tag==='pre' && block.children.every(node=>node.nodeType===3)));
  }
  for (const [extension,original_extension] of [['txt','txt'],['ini',null],['vcf','txt'],['txt','notvcf'],
    ['txt','vcf.exe'],['txt','vcf '],['txt',{toString(){throw Error('metadata must not be coerced');}}]]) {
    f.context.content.children.length=0;
    Object.assign(f.context,{extension,resolvedReaderData:{original_extension},documentState:{title:'looks-like.vcf'}});
    await f.context.renderPlainText(new Response(vCard));
    assert.equal(f.context.content.textContent,vCard);
  }
});

test('VCF preview bounds both headers and bytes without publishing partial contact data', async t => {
  const f=fixture(); t.after(f.restore);
  f.context.extension='vcf';
  let cancelCount=0;
  const unopened=new Response(new ReadableStream({cancel(){cancelCount++;}}),{headers:{'Content-Length':65537}});
  await assert.rejects(f.context.renderPlainText(unopened),{code:'READER_RESOURCE_LIMIT'});
  assert.equal(cancelCount,1);
  const oversized=new Response(new ReadableStream({
    start(controller){controller.enqueue(encode(vCard));controller.enqueue(new Uint8Array(65536));},
    cancel(){cancelCount++;}
  }));
  await assert.rejects(f.context.renderPlainText(oversized),{code:'READER_RESOURCE_LIMIT'});
  assert.equal(cancelCount,2);
  assert.equal(oversized.body.locked,false);
  await assert.rejects(f.context.renderPlainText(buffered('x'.repeat(65537))),{code:'READER_RESOURCE_LIMIT'});
  assert.equal(f.context.content.children.length,0);
  assert.ok(!f.events.includes('ready'));
  let controller;
  const atLimit=encode(vCard.replace('END:VCARD','X-PADDING:'+'x'.repeat(65536-encode(vCard).length-12)+'\r\nEND:VCARD'));
  assert.equal(atLimit.length,65536);
  const pending=f.context.renderPlainText(new Response(new ReadableStream({start(c){controller=c;}})));
  controller.enqueue(atLimit);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.context.content.children.length,0);
  controller.close();
  await pending;
  assert.match(f.context.content.textContent,/^姓名：/);
});

test('Reader speech never loads a player or offers VCF text, including on handoff', async t => {
  const previous={window:globalThis.window,document:globalThis.document,CCRDSpeech:globalThis.CCRDSpeech};
  t.after(()=>Object.assign(globalThis,previous));
  globalThis.window={addEventListener(){}};
  let readCount=0, offers=0, loadCount=0;
  globalThis.document={querySelector(selector){if(selector!=='#back')readCount++;return null;}};
  const player={previewClosed(){},previewLoaded(){offers++;},readFrom(){offers++;}};
  for (const [extension,resolvedReaderData,existingPlayer] of [
    ['vcf',null,false],['txt',{original_extension:'.VCF'},true]
  ]) {
    globalThis.CCRDSpeech=existingPlayer ? player : undefined;
    let phase;
    const speech=createReaderSpeech({extension,resolvedReaderData,capability:{mode:'text'},
      get content(){readCount++;throw Error('unexpected text access');},
      isReaderOverlayFrame:()=>true,readerRuntime:{events:{on(name,fn){phase=fn;}}}},
    async()=>{loadCount++;},'{"unit":0,"offset":0}');
    speech.installReaderSpeech(true);
    phase({phase:'ready'});
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(speech.readerSpeechAdapter(),null);
  }
  assert.deepEqual([readCount,offers,loadCount],[0,0,0]);
});

test('encoding detection handles BOMs, valid UTF-8, UTF-16 heuristics and legacy hints',()=>{
  const f=fixture();try {
    const detect=f.context.detectTextEncoding;
    assert.equal(detect(Uint8Array.of(0xef,0xbb,0xbf)),'utf-8');
    assert.equal(detect(Uint8Array.of(0xef,0xbb,0xbf,0xff),'中文'),'utf-8',
      'UTF-8 BOM wins even when the following payload is malformed');
    assert.equal(detect(Uint8Array.of(0xff,0xfe)),'utf-16le');
    assert.equal(detect(Uint8Array.of(0xfe,0xff)),'utf-16be');
    assert.equal(detect(Uint8Array.of(65,0,66,0,67,0)),'utf-16le');
    assert.equal(detect(Uint8Array.of(0,65,0,66,0,67)),'utf-16be');
    assert.equal(detect(new TextEncoder().encode('汉字 and emoji 😀')),'utf-8');
    assert.equal(detect(Uint8Array.of(0xff),'Русский'),'windows-1251');
    assert.equal(detect(Uint8Array.of(0xc4,0xe3,0xba,0xc3),'中文'),'gb18030');
    assert.equal(detect(Uint8Array.of(0xa4,0xa4,0xa4,0xe5),'中文'),'big5');
    assert.equal(detect(Uint8Array.of(0xcf,0xf0,0xe8,0xe2,0xe5,0xf2,0x21)),'windows-1251',
      'legacy Cyrillic text can be detected without a language hint in the title');
    // Compare the original two-filter heuristic on random bytes, BOMs and
    // threshold edges. Only the zero scan is replaced; decoder scoring stays.
    const oldHeuristic=bytes=>{
      if(bytes[0]===0xef&&bytes[1]===0xbb&&bytes[2]===0xbf)return 'utf-8';
      if(bytes[0]===0xff&&bytes[1]===0xfe)return 'utf-16le';
      if(bytes[0]===0xfe&&bytes[1]===0xff)return 'utf-16be';
      const even=bytes.filter((value,index)=>!value&&index%2===0).length;
      const odd=bytes.filter((value,index)=>!value&&index%2===1).length;
      return odd>bytes.length/8&&odd>even*4?'utf-16le':even>bytes.length/8&&even>odd*4?'utf-16be':null;
    };
    let seed=0x7621ac39;
    const random=n=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed%n;};
    for(let trial=0;trial<500;trial++) {
      const bytes=new Uint8Array(random(300));
      for(let i=0;i<bytes.length;i++)bytes[i]=random(5)?random(255)+1:0;
      const expected=oldHeuristic(bytes);
      if(expected)assert.equal(detect(bytes,'中文'),expected,`zero heuristic case ${trial}`);
    }
    const savedFilter=Uint8Array.prototype.filter;
    try {
      Uint8Array.prototype.filter=function(){throw new Error('unexpected copied byte array');};
      const bytes=new TextEncoder().encode('中文 plain text\n'.repeat(10000));
      const observed=[];
      // Count indexed reads without replacing the native NUL search or decode.
      const probe=new Proxy(bytes,{get(target,key){
        if(typeof key==='string'&&/^\d+$/.test(key))observed.push(Number(key));
        return key==='indexOf'?target.indexOf.bind(target):Reflect.get(target,key,target);
      }});
      const originalDecode=TextDecoder.prototype.decode;
      try {
        TextDecoder.prototype.decode=function(input,options){return originalDecode.call(this,input===probe?bytes:input,options);};
        assert.equal(detect(probe),'utf-8');
        assert.deepEqual(observed,[0,0,0]);
      } finally {TextDecoder.prototype.decode=originalDecode;}
    } finally {Uint8Array.prototype.filter=savedFilter;}
    // Sparse NULs do not imply UTF-16; late NULs retain their original parity.
    assert.equal(detect(new TextEncoder().encode('prefix\u0000'+'ASCII tail'.repeat(20))),'utf-8');
    for(const parity of [0,1]){
      const delayed=new Uint8Array(48).fill(65);
      for(let i=16+parity;i<delayed.length;i+=2)delayed[i]=0;
      assert.equal(detect(delayed),oldHeuristic(delayed));
    }
    for(const size of [0,1,7,8,9,63,64,65,65536,65540]) {
      const sample=new Uint8Array(size).fill(65);
      for(let i=1;i<size;i+=2)sample[i]=0;
      const expected=oldHeuristic(sample);
      if(expected)assert.equal(detect(sample),expected,`UTF-16 threshold ${size}`);
    }
  } finally {f.restore();}
});

test('legacy decoding preserves control bytes and layout whitespace',async t=>{
  const f=fixture(); t.after(f.restore);
  // Windows-1251 for «Привет», with a literal control character and legal whitespace.
  const bytes=Uint8Array.of(0x01,0x09,0x0a,0x0d,0xcf,0xf0,0xe8,0xe2,0xe5,0xf2);
  await f.context.renderPlainText(responseChunks([bytes]));
  assert.equal(f.context.content.textContent,'\u0001\t\n\rПривет');
});

test('plain fallback preserves Unicode replacement characters and enforces actual byte limit',async()=>{
  const f=fixture({limit:64});try {
    const bytes=new TextEncoder().encode('literal � and 中文');
    await f.context.renderPlainText({headers:new Headers(),body:null,arrayBuffer:async()=>bytes.buffer});
    assert.equal(f.context.content.textContent,'literal � and 中文');assert.ok(f.events.includes('ready'));
    await assert.rejects(f.context.renderPlainText({headers:new Headers(),body:null,arrayBuffer:async()=>new Uint8Array(65).buffer}),
      {code:'READER_RESOURCE_LIMIT'});
  } finally {f.restore();}
});

test('stream handles split UTF-8 BOM and codepoints and releases its resource',async()=>{
  const f=fixture();try {
    const bytes=new TextEncoder().encode('\ufeffsplit 😀 literal � 汉字');
    const chunks=[bytes.subarray(0,1),bytes.subarray(1,2),bytes.subarray(2,8),bytes.subarray(8,11),bytes.subarray(11)];
    await f.context.renderPlainText(responseChunks(chunks));
    assert.equal(f.context.content.textContent,'split 😀 literal � 汉字');
    assert.deepEqual(f.events.filter(event=>event==='track'||event==='untrack'),['track','untrack']);
    // Even an empty stream reaches EOF with no decoder selected. The host's
    // detection callback must still be called once before the decoder is flushed.
    f.context.content.children.length=0;f.events.length=0;
    const detect=f.context.detectTextEncoding, samples=[];
    f.context.detectTextEncoding=(sample,...args)=>{samples.push([...sample]);return detect(sample,...args);};
    await f.context.renderPlainText(responseChunks([]));
    assert.deepEqual(samples,[[]]);assert.equal(f.context.content.textContent,'');
    assert.deepEqual(f.events.filter(event=>event==='track'||event==='untrack'),['track','untrack']);

    for (const [encoding, bom, a, b] of [
      ['utf-16le', [0xff,0xfe], [0x41,0], [0x42,0]],
      ['utf-16be', [0xfe,0xff], [0,0x41], [0,0x42]]
    ]) {
      f.context.content.children.length=0;f.events.length=0;samples.length=0;
      const response=responseChunks([Uint8Array.of(bom[0]),Uint8Array.of(),Uint8Array.of(bom[1]),
        Uint8Array.of(a[0]),Uint8Array.of(a[1],b[0]),Uint8Array.of(b[1])]);
      await f.context.renderPlainText(response);
      assert.equal(f.context.content.textContent,'AB',encoding);
      assert.deepEqual(samples,[bom],`${encoding} decoder selected at the split BOM`);
      assert.equal(response.body.locked,false);
      assert.deepEqual(f.events.filter(event=>event==='track'||event==='untrack'),['track','untrack']);
    }
  } finally {f.restore();}
});

test('stream rejects an oversized body and cancels its reader',async()=>{
  const f=fixture({limit:8});let cancelled=false;
  try {
    const stream=new ReadableStream({start(controller){
      controller.enqueue(Uint8Array.of(1,2,3,4,5,6,7,8,9));
      setImmediate(()=>{if(!cancelled)controller.close();});
    },
      cancel(){cancelled=true;}});
    await assert.rejects(f.context.renderPlainText(new Response(stream)),{code:'READER_RESOURCE_LIMIT'});
    assert.equal(cancelled,true);assert.ok(f.events.includes('untrack'));
  } finally {f.restore();}
});

test('TXT entry streams the prepared response and completes only after EOF',async t=>{
  const f=fixture(); t.after(f.restore);
  const {context,events}=f;
  let controller;
  const response=new Response(new ReadableStream({start(c){controller=c;}}));
  const ready=context.markReaderContentReady;
  context.markReaderContentReady=()=>{assert.equal(context.status.textContent,'');ready();};
  const pending=context.renderTextDocument({response:Promise.resolve(response)});
  const value='  plain <b>&amp;</b>\t\r\n\r\n';
  controller.enqueue(encode(value));
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(context.content.textContent,value);
  assert.equal(context.status.textContent,'');
  assert.deepEqual(events,['track','ready']);
  controller.close();
  await pending;
  assert.equal(context.content.textContent,value);
  assert.equal(context.status.textContent,'已加载');
  assert.deepEqual(events,['track','ready','untrack','ready']);
});

test('TXT entry retries a non-OK response once and leaves failed reads unfinished',async t=>{
  const f=fixture(); t.after(f.restore);
  const {context,events}=f;
  const retry=t.mock.method(context,'fetchReaderResponse',async()=>new Response(null,{status:503}));
  await assert.rejects(context.renderTextDocument({response:new Response(null,{status:404})}),{message:'HTTP 503'});
  const failure=new Error('request failed');
  await assert.rejects(context.renderTextDocument({response:Promise.reject(failure)}),error=>error===failure);
  assert.equal(retry.mock.callCount(),1);
  assert.deepEqual(events,[]);
  assert.deepEqual(context.content.children,[]);
  assert.equal(context.status.textContent,'');

  const recovered=t.mock.method(context,'fetchReaderResponse',async()=>new Response('recovered'));
  await context.renderTextDocument({response:new Response(null,{status:404})});
  assert.equal(recovered.mock.callCount(),1);
  assert.equal(context.content.textContent,'recovered');
  assert.equal(context.status.textContent,'已加载');
});

test('split UTF-16 prefix clears an early ASCII preview before publishing final text',async()=>{
  const f=fixture();let controller;
  try {
    const stream=new ReadableStream({start(value){controller=value;}});
    const pending=f.context.renderPlainText(new Response(stream));
    controller.enqueue(Uint8Array.of(0x61,0x62,0x63,0x64));
    for(let i=0;i<10&&f.context.content.textContent!=='abcd';i++)await new Promise(resolve=>setImmediate(resolve));
    assert.equal(f.context.content.textContent,'abcd');
    controller.enqueue(Uint8Array.of(0));controller.close();await pending;
    assert.notEqual(f.context.content.textContent,'abcd');
    assert.ok(!f.context.content.textContent.startsWith('abcd'));
    assert.ok(f.events.includes('untrack'));
  } finally {f.restore();}
});

test('block boundaries preserve surrogate pairs and CRLF without creating oversized blocks',async()=>{
  const f=fixture();try {
    const value='x'.repeat(32767)+'😀'+'y'.repeat(32765)+'\r\n'+'end';
    const bytes=new TextEncoder().encode(value);
    await f.context.renderPlainText({headers:new Headers(),body:null,arrayBuffer:async()=>bytes.buffer});
    assert.equal(f.context.content.textContent,value);
    assert.ok(f.events.filter(event=>event==='ready').length>0);
    const blocks=f.context.content.children[0].children;
    assert.ok(blocks.length>=2);assert.ok(blocks.every(block=>block.textContent.length<=32768));
    for(const block of blocks.slice(0,-1)) {
      const last=block.textContent.charCodeAt(block.textContent.length-1);
      assert.ok(!(last>=0xd800&&last<=0xdbff));assert.notEqual(last,13);
    }

    f.context.content.children.length=0;
    const before='x'.repeat(32767), after='\r\n'+'y'.repeat(32763)+'\nend';
    const encode=text=>new TextEncoder().encode(text);
    await f.context.renderPlainText(responseChunks([encode('\ufeff'+before),encode(after)]));
    assert.equal(f.context.content.textContent,before+after);
    const streamed=f.context.content.children[0].children.map(block=>block.textContent);
    assert.deepEqual(streamed,[before,after.slice(0,-3),'end']);
  } finally {f.restore();}
});

test('long unbroken chunks never search preceding blocks for newlines',async()=>{
  const f=fixture(), original=String.prototype.lastIndexOf;
  const sizes=[];
  const size=32768, prefix='lead\n', value=prefix+'x'.repeat(size*5)+'末尾';
  const bytes=new TextEncoder().encode(value);
  try {
    String.prototype.lastIndexOf=function(search,...rest){
      if(search==='\n') sizes.push(this.length);
      return original.call(this,search,...rest);
    };
    await f.context.renderPlainText({headers:new Headers(),body:null,arrayBuffer:async()=>bytes.buffer});
  } finally { String.prototype.lastIndexOf=original;f.restore(); }
  const blocks=f.context.content.children[0].children.map(block=>block.textContent);
  assert.equal(f.context.content.textContent,value);
  assert.deepEqual(blocks,[prefix,...Array(5).fill('x'.repeat(size)),'末尾']);
  assert.ok(sizes.length>=5);
  assert.ok(sizes.every(length=>length<=size),`newline search lengths: ${sizes}`);
});

test('resource cleanup cancels an outstanding stream and always releases ownership',async()=>{
  const f=fixture();let cancelled=0;
  try {
    const stream=new ReadableStream({cancel(){cancelled++;}});
    const pending=f.context.renderPlainText(new Response(stream));
    assert.equal(typeof f.context.cleanup,'function');f.context.cleanup();await pending;
    assert.equal(cancelled,1);assert.deepEqual(f.events.filter(event=>event==='track'||event==='untrack'),['track','untrack']);
  } finally {f.restore();}
  // If stream cancellation itself rejects, cleanup still consumes the error.
  const rejected=fixture(), cancelFailure=new Error('cancel failed');
  try {
    const stream=new ReadableStream({cancel(){return Promise.reject(cancelFailure);}});
    const pending=rejected.context.renderPlainText(new Response(stream));
    rejected.context.cleanup();await pending;
    assert.deepEqual(rejected.events.filter(event=>event==='track'||event==='untrack'),['track','untrack']);
  } finally {rejected.restore();}
});

test('large samples select the decoder before EOF and retain all streamed text',async()=>{
  const f=fixture();let controller;
  try {
    const detect=f.context.detectTextEncoding;let detections=0;const detected=[];
    f.context.detectTextEncoding=(...args)=>{detections++;const value=detect(...args);detected.push(value);return value;};
    const stream=new ReadableStream({start(value){controller=value;}});
    const pending=f.context.renderPlainText(new Response(stream));
    // At the sample boundary a UTF-8 character can still be incomplete.
    // Selecting the final decoder must retain its pending bytes without
    // repeating the ASCII preview or emitting a replacement character.
    const first='a'.repeat(65538), suffix='😀尾', bytes=new TextEncoder().encode(first+suffix);
    controller.enqueue(bytes.subarray(0,65540));
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(f.context.content.textContent,first);assert.equal(detections,1,'decoder must be selected before EOF');
    assert.deepEqual(detected,['utf-8']);
    controller.enqueue(bytes.subarray(65540));controller.close();await pending;
    assert.equal(f.context.content.textContent,first+suffix);assert.equal(detections,1);
    assert.equal(stream.locked,false);
    assert.ok(f.events.includes('untrack'));
  } finally {f.restore();}
});

test('a large single-chunk stream reuses the encoding sample and keeps every text block',async()=>{
  const f=fixture({limit:4_000_000});
  try {
    const line='中文首屏，正文 😀 �\r\n\r\n';
    const value=line.repeat(84000)+'末尾';
    // Model a buffered response whose view is not the entire backing buffer.
    const source=new TextEncoder().encode('!!'+value+'??');
    const chunk=source.subarray(2,-2);
    const samples=[], detect=f.context.detectTextEncoding;
    f.context.detectTextEncoding=(bytes,title)=>{samples.push(bytes);return detect(bytes,title);};
    const response=responseChunks([chunk]);
    await f.context.renderPlainText(response);
    assert.equal(samples.length,1);
    assert.equal(samples[0].buffer,chunk.buffer,'single-chunk sample is still zero-copy');
    assert.equal(samples[0].byteOffset,chunk.byteOffset);
    assert.equal(samples[0].byteLength,65540,'large chunk must not extend the detection window');
    const root=f.context.content.children[0];
    assert.equal(root.textContent,value);
    assert.equal(root.dataset.textPreview,undefined);
    assert.equal(response.body.locked,false);
    assert.ok(root.children.length>32);
    for(const block of root.children.slice(0,-1)){
      assert.equal(block.children.length,1);
      assert.ok(block.textContent.length<=32768);
      assert.ok(block.textContent.endsWith('\n'));
    }
  } finally {f.restore();}
});

test('long ASCII preface does not force UTF-8 and encoding is independent of packet boundaries',async()=>{
  const f=fixture();
  try {
    const lead='a'.repeat(70001)+'\n', expected=lead+'Привет, мир!';
    const bytes=Uint8Array.from([...new TextEncoder().encode(lead),
      207,240,232,226,229,242,44,32,236,232,240,33]);
    f.context.documentState.title='Русский';
    for (const cuts of [[], [65540], [1000,65539,70002,70003], [70008]]) {
      f.context.content.children.length=0;
      const chunks=[0,...cuts].map((start,i)=>bytes.subarray(start,cuts[i] ?? bytes.length));
      await f.context.renderPlainText(responseChunks(chunks));
      assert.equal(f.context.content.textContent,expected);
    }
    f.context.content.children.length=0;
    await f.context.renderPlainText({headers:new Headers(),body:null,arrayBuffer:async()=>bytes.buffer});
    assert.equal(f.context.content.textContent,expected);
  } finally {f.restore();}
});

test('a committed ASCII stream samples only the suffix and skips post-commit NULs for detection',async t=>{
  const f=fixture(); t.after(f.restore);
  const prefix='a'.repeat(65540)+'more\0ASCII';
  const cases=[
    [encode('\ufeff😀尾'),'\ufeff😀尾'],
    [Uint8Array.of(0xcf,0xf0,0xe8,0xe2,0xe5,0xf2),'Привет'],
    [new Uint8Array(),'']
  ];
  const detect=f.context.detectTextEncoding, samples=[];
  f.context.documentState.title='Русский';
  f.context.detectTextEncoding=(sample,title,leading)=>{
    samples.push([[...sample],title,leading]);
    return detect(sample,title,leading);
  };
  for(const [tail,text] of cases){
    f.context.content.children.length=0;samples.length=0;
    const bytes=encode(prefix);
    const response=responseChunks([bytes.subarray(0,3),bytes.subarray(3),...Array.from(tail,byte=>Uint8Array.of(byte))]);
    await f.context.renderPlainText(response);
    assert.equal(f.context.content.textContent,prefix+text);
    assert.deepEqual(samples,[[[...tail],'Русский',false]]);
    assert.equal(response.body.locked,false);
  }
});

test('Chinese UTF-8 preview is bounded and keeps authoritative stream text exact',async()=>{
  const f=fixture();
  const encode=text=>new TextEncoder().encode(text);
  try {
    const open=()=>{
      f.context.content.children.length=0;
      let controller;
      const task=f.context.renderPlainText(new Response(new ReadableStream({start(c){controller=c;}})));
      return {controller,task,pre:f.context.content.children[0]};
    };
    const tick=()=>new Promise(resolve=>setImmediate(resolve));
    const first='中文首屏😀', giant='文'.repeat(2044)+'😀';
    {
      const {controller,task,pre}=open();
      const bytes=encode(first);
      for(const byte of bytes.subarray(0,bytes.length-1)) controller.enqueue(Uint8Array.of(byte));
      await tick();
      assert.equal(pre.dataset.textPreview,'中文首屏');
      assert.equal(pre.textContent,'','provisional glyphs are not document text');
      controller.enqueue(bytes.subarray(bytes.length-1)); await tick();
      assert.equal(pre.dataset.textPreview,first);
      controller.close(); await task;
      assert.equal(pre.dataset.textPreview,undefined);
      assert.equal(pre.textContent,first);
    }
    for(const tail of [Uint8Array.of(0xc4,0xe3,0xba,0xc3), Uint8Array.of(0)]) {
      const {controller,task,pre}=open();
      const prefix=encode(first);
      const bytes=Uint8Array.from([...prefix,...tail]);
      const decoder=new TextDecoder(f.context.detectTextEncoding(bytes));
      const decoded=decoder.decode(bytes);
      controller.enqueue(prefix); await tick();
      assert.equal(pre.dataset.textPreview,first);
      controller.enqueue(tail); await tick();
      assert.equal(pre.dataset.textPreview,undefined);
      controller.close(); await task;
      assert.equal(pre.textContent,decoder.encoding.startsWith('utf-')?decoded:decoded.replace(/\ufffd/g,''));
    }
    {
      const {controller,task,pre}=open();
      // The preview cap would split the emoji after its leading surrogate.
      controller.enqueue(encode('中文首'+giant)); await tick();
      assert.equal(pre.dataset.textPreview.length,2047);
      assert.equal(pre.dataset.textPreview,'中文首'+'文'.repeat(2044));
      controller.enqueue(encode('更多')); await tick();
      assert.ok(pre.dataset.textPreview.length<=2048);
      controller.enqueue(encode('尾'.repeat(22500))); await tick();
      assert.equal(pre.dataset.textPreview,undefined);
      controller.close(); await task;
      assert.equal(pre.textContent,'中文首'+giant+'更多'+'尾'.repeat(22500));
    }
    {
      f.context.extension='txt';
      const {controller,task,pre}=open();
      const firstBytes=Uint8Array.of(0x61,0x62,0x63,0x64,0xe0,0x4e);
      const heading='第一章 重新解码', suffix=`\r\n${heading}\r\nASCII body text`;
      // The ASCII preview has already stopped at 0xe0 when the later NULs
      // determine UTF-16LE. Rebuild both the text and the outline from byte zero.
      controller.enqueue(firstBytes); await tick();
      assert.equal(pre.textContent,'abcd');
      f.context.searchState.query=heading;
      controller.enqueue(Buffer.from(suffix,'utf16le')); controller.close(); await task;
      assert.equal(pre.textContent,new TextDecoder('utf-16le').decode(firstBytes)+suffix);
      assert.deepEqual(f.context.toc.map(({depth,label,target})=>[depth,label,target.textContent]),
        [[0,heading,heading]]);
      assert.deepEqual(f.events.filter(e=>e==='search'||e==='clear'),['search','clear','search','clear']);
    }
  } finally {f.restore();}
});

test('long text yields to the host before completing subsequent blocks',async()=>{
  let now=0,yields=0;const old=globalThis.performance;
  const f=fixture({waits:async()=>{yields++;}});
  try {
    globalThis.performance={now:()=>{now+=10;return now;}};
    const value='z'.repeat(70000), bytes=new TextEncoder().encode(value);
    await f.context.renderPlainText({headers:new Headers(),body:null,arrayBuffer:async()=>bytes.buffer});
    assert.ok(yields>=1);assert.equal(f.context.content.textContent,value);
  } finally {globalThis.performance=old;f.restore();}
});

test('host abort while yielding stops future blocks without swallowing the error',async()=>{
  let now=0;const failure=new Error('reader closed'),old=globalThis.performance;
  const f=fixture({waits:async()=>{throw failure;}});
  try {
    globalThis.performance={now:()=>{now+=10;return now;}};
    const value='q'.repeat(70000),bytes=new TextEncoder().encode(value);
    await assert.rejects(f.context.renderPlainText({headers:new Headers(),body:null,arrayBuffer:async()=>bytes.buffer}),
      error=>error===failure);
    assert.ok(f.context.content.textContent.length>0);
    assert.ok(f.context.content.textContent.length<value.length);
  } finally {globalThis.performance=old;f.restore();}
});
