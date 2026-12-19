const assert = require("assert");
const fs = require("fs");
const html = fs.readFileSync("static/reader.html", "utf8");
const css = fs.readFileSync("static/reader.css", "utf8");
for (const value of ['role="status"', 'id="page-number"', 'id="page-total"']) assert.ok(html.includes(value), value);
for (const [id, label] of [['back', '返回'], ['page-number', '页码'], ['zoom', '缩放百分比']]) {
  const control = html.match(new RegExp(`<(?:button|input)\\b[^>]*\\bid="${id}"[^>]*>`));
  assert.ok(control?.[0].includes(`aria-label="${label}"`), `${id} needs its accessible label in the shell`);
}
assert.match(html, /<div\b[^>]*\bid="bookmark-popover"[^>]*\brole="dialog"[^>]*\baria-modal="true"/);
assert.match(css, /prefers-contrast\s*:\s*more/);
for (const value of ['aria-label="下载原文件"', 'role="tablist"', 'role="tab"', 'aria-controls="toc-panel"', 'role="tabpanel"']) assert.ok(html.includes(value), value);
assert.doesNotMatch(html, /id=["']ocr["']/i);
for (const value of ['class="reader-skip-link"', 'tabindex="-1" aria-label="正文"',
  'aria-controls="history-panel" aria-expanded="false"', 'aria-label="关闭阅读选项"',
  'aria-labelledby="reader-panel-title" hidden inert']) assert.ok(html.includes(value), value);
console.log("reader accessibility contracts passed");
