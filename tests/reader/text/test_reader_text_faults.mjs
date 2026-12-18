// Preserve failure and observable property-access behavior in the original module.
import assert from 'node:assert/strict';
import test from 'node:test';
import {createReaderTextFormat} from '../../../static/reader/formats/reader-text-format.mjs';

test('reader errors preserve the original reason and release the reader lock', async () => {
  const old={document:globalThis.document,security:globalThis.VoiceOfMLReaderSecurity};
  const failure=new Error('source failed'), events=[], reader={read:async()=>{throw failure;},
    cancel:async reason=>{events.push(['cancel',reason]);throw new Error('cancel also failed');},
    releaseLock:()=>events.push('release')};
  globalThis.document={createElement:()=>({className:'',dataset:{},appendChild(){}})};
  globalThis.VoiceOfMLReaderSecurity={LIMITS:{documentBytes:32},assertResponseSize(){}};
  const context={content:{appendChild(){}},documentState:{title:''},assertReaderActive(){},
    trackReaderResource(){events.push('track');return()=>events.push('untrack');},
    readerAbortError:()=>new DOMException('closed','AbortError'),awaitReader:promise=>Promise.resolve(promise)};
  try {
    await assert.rejects(createReaderTextFormat(context).renderPlainText({body:{getReader:()=>reader}}), error=>error===failure);
    assert.deepEqual(events,['track',['cancel',failure],'untrack','release']);
    // startDecoder can reject both during BOM detection and after EOF; neither
    // path may flush an unassigned decoder, mask the error, or leak the lock.
    for (const chunks of [[Uint8Array.of(0xef,0xbb,0xbf)], [Uint8Array.of(0x61)], []]) {
      events.length=0;
      const reason=new Error('encoding detection failed');let index=0, detections=0;
      const failingReader={read:async()=>index<chunks.length ? {value:chunks[index++],done:false} : {done:true},
        cancel:async error=>events.push(['cancel',error]),releaseLock:()=>events.push('release')};
      context.detectTextEncoding=()=>{detections++;throw reason;};
      await assert.rejects(createReaderTextFormat(context).renderPlainText({body:{getReader:()=>failingReader}}),
        error=>error===reason);
      assert.equal(detections,1);assert.deepEqual(events,['track',['cancel',reason],'untrack','release']);
    }
  } finally {globalThis.document=old.document;globalThis.VoiceOfMLReaderSecurity=old.security;}
});

test('decoder detection preserves observable indexed getter order', () => {
  const calls=[];
  const bytes={get 0(){calls.push(0);return 0xef;},get 1(){calls.push(1);return 0xbb;},
    get 2(){calls.push(2);return 0xbf;}};
  assert.equal(createReaderTextFormat({}).detectTextEncoding(bytes),'utf-8');
  assert.deepEqual(calls,[0,1,2]);
  const error=new Error('getter failed');
  assert.throws(()=>createReaderTextFormat({}).detectTextEncoding({get 0(){throw error;}}), actual=>actual===error);
});

test('buffered header limit fails before accessing the response body', async () => {
  const old={document:globalThis.document,security:globalThis.VoiceOfMLReaderSecurity};
  const failure=new Error('header limit'),events=[];
  globalThis.document={createElement:()=>({className:'',appendChild(){}})};
  globalThis.VoiceOfMLReaderSecurity={LIMITS:{documentBytes:4},assertResponseSize(response,limit){
    events.push(['header',response,limit]);throw failure;
  }};
  const context={content:{appendChild(){}},assertReaderActive(){}};
  const response={get body(){events.push('body');throw new Error('unexpected body access');}};
  try {
    await assert.rejects(createReaderTextFormat(context).renderPlainText(response), error=>error===failure);
    assert.deepEqual(events,[['header',response,4]]);
  } finally {globalThis.document=old.document;globalThis.VoiceOfMLReaderSecurity=old.security;}
});

test('VCF header rejection survives a failed stream cancellation without publishing text', async t => {
  const old={document:globalThis.document,security:globalThis.VoiceOfMLReaderSecurity};
  t.after(()=>{globalThis.document=old.document;globalThis.VoiceOfMLReaderSecurity=old.security;});
  const limit=64*1024, failure=new Error('header limit'), cancelError=new Error('cancel failed');
  let cancelled=0;
  const response=new Response(new ReadableStream({cancel(){cancelled++;throw cancelError;}}),
    {headers:{'Content-Length':limit+1}});
  globalThis.document={createElement:()=>({className:''})};
  globalThis.VoiceOfMLReaderSecurity={LIMITS:{documentBytes:2*limit},assertResponseSize(candidate,max){
    assert.equal(candidate,response);
    assert.equal(max,limit);
    assert.ok(Number(candidate.headers.get('content-length'))>max);
    throw failure;
  }};
  const context={extension:'vcf',assertReaderActive(){},content:{appendChild(){assert.fail('partial VCF');}}};
  await assert.rejects(createReaderTextFormat(context).renderPlainText(response), error=>error===failure);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(cancelled,1);
  assert.equal(response.bodyUsed,true);
  assert.equal(response.body.locked,false);
});

// Sparse large-outline heading isolation and dense outline contracts.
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
function fixture() {
  const old={document:globalThis.document,Node:globalThis.Node,security:globalThis.VoiceOfMLReaderSecurity};
  globalThis.document={createElement:tag=>new FakeElement(tag),createTextNode:value=>new FakeText(value)};
  globalThis.Node={TEXT_NODE:3};
  globalThis.VoiceOfMLReaderSecurity={LIMITS:{documentBytes:8_000_000},assertResponseSize(){}};
  const context={content:new FakeElement('content'),documentState:{title:'synthetic'},searchState:{query:''},
    nextReaderGeneration(){},clearFullSearchMarks(){},assertReaderActive(){},markReaderContentReady(){},
    waitForReader:()=>Promise.resolve(),trackReaderResource(){return()=>{};},
    readerAbortError:()=>new DOMException('closed','AbortError'),awaitReader:promise=>Promise.resolve(promise),
    status:new FakeElement('status'),fetchReaderResponse:async()=>{throw Error('unexpected retry');},
    setToc(toc){this.toc=toc;}};
  Object.assign(context,createReaderTextFormat(context));
  return {context,restore(){globalThis.document=old.document;globalThis.Node=old.Node;
    globalThis.VoiceOfMLReaderSecurity=old.security;}};
}
const encode = value => new TextEncoder().encode(value);
const buffered = value => ({headers:new Headers(),body:null,arrayBuffer:async()=>encode(value).buffer});
const streamed = value => new Response(new ReadableStream({
  start(controller) {
    const bytes=encode(value);
    for(let i=0;i<bytes.length;i+=97)controller.enqueue(bytes.subarray(i,i+97));
    controller.close();
  }
}));

test('sparse large TXT isolates chapter lines without changing streamed text or anchors', async t => {
  const f=fixture(); t.after(f.restore);
  f.context.extension='txt';
  const paragraph='　　这是用于测试流式大文档章节定位的正文段落，包含中文标点与😀表情。\r\n';
  const chapters=Array.from({length:12},(_,i)=>`第${i+1}章 章节标题${i+1}\r\n${paragraph.repeat(160)}`);
  const raw=chapters.join('');
  await f.context.renderPlainText(streamed(raw));
  const root=f.context.content.children[0];
  assert.equal(root.textContent,raw);
  assert.deepEqual(f.context.toc.map(({label,depth})=>[label,depth]),
    Array.from({length:12},(_,i)=>[`第${i+1}章 章节标题${i+1}`,0]));
  assert.ok(root.children.length>f.context.toc.length,'chapter lines should be isolated from large blocks');
  for(const {label,target} of f.context.toc) {
    const line=`${label}\r\n`;
    const block=root.children.find(child=>child.children.includes(target));
    assert.ok(block,'chapter target must remain attached to its block');
    assert.equal(block.textContent,line);
    assert.equal(target.className,'reader-text-chapter-anchor');
    assert.equal(target.textContent,label);
  }
  await f.context.renderPlainText(buffered(raw));
  assert.equal(f.context.content.children.at(-1).textContent,raw);
  assert.deepEqual(f.context.toc.map(({label,depth})=>[label,depth]),
    chapters.map((_,i)=>[`第${i+1}章 章节标题${i+1}`,0]));
});

test('dense large TXT keeps original block grouping and exact outline entries', async t => {
  const f=fixture(); t.after(f.restore);
  f.context.extension='txt';
  const headings=Array.from({length:220},(_,i)=>`第${i+1}章 标题${i+1}\r\n`);
  const body='正文内容。'.repeat(650);
  const raw=headings.map(heading=>heading+body+'\r\n').join('');
  await f.context.renderPlainText(buffered(raw));
  const root=f.context.content.children[0];
  assert.equal(root.textContent,raw);
  assert.equal(f.context.toc.length,220);
  assert.deepEqual(f.context.toc.map(({label})=>label),headings.map(heading=>heading.trimEnd()));
  assert.ok(root.children.length<f.context.toc.length,'dense outline should keep existing block grouping');
  assert.ok(root.children.every(block=>block.textContent.length<=32768));
});
