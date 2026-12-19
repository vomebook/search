import fs from "node:fs";
import path from "node:path";
import { parse } from "parse5";
import * as espree from "espree";
import postcss from "postcss";

// Parse own HTML/CSS as well as inline styles. External/vendor assets are
// checksum-checked by the Reader release gate, not treated as project source.
const root = path.resolve(process.argv[2] || ".");
const sources = path.join(root, "static");
let count = 0;
let errors = 0;
const PROP = (object, key) => Object(object) === object ? object[key] : undefined;
const listOf = value => value || [];
const SCRIPT_TYPES = new Set(["text/javascript", "application/javascript", "module"]);

function report(file, detail) {
  errors++;
  console.error(`${path.relative(root, file)}: ${detail}`);
}

function css(file, text, label = "") {
  try {
    postcss.parse(text, { from: file });
    count++;
  } catch (error) {
    report(file, `${label}CSS ${error.line}:${error.column}: ${error.reason || error.message}`);
  }
}

function textChildren(node) {
  return listOf(node.childNodes).filter(child => child.nodeName === "#text").map(child => child.value).join("");
}

function checkAttributes(file, ids, node, label) {
  for (const attribute of listOf(node.attrs)) {
    if ([attribute.name === "id", Boolean(attribute.value)].every(Boolean)) {
      if (ids.has(attribute.value)) report(file, `${label}duplicate id ${JSON.stringify(attribute.value)}`);
      ids.add(attribute.value);
    }
    if (attribute.name === "style") css(file, `x{${attribute.value}}`, label);
  }
}

function checkStyleElement(file, node, label) {
  if (node.tagName !== "style") return;
  css(file, textChildren(node), label);
}

function checkInlineScript(file, node, label) {
  const attrs = listOf(node.attrs);
  if ([node.tagName !== "script", attrs.some(attribute => attribute.name === "src")].some(Boolean)) return;
  const typeAttr = attrs.find(attribute => attribute.name === "type");
  const type = typeAttr ? typeAttr.value.toLowerCase() : "";
  const text = textChildren(node);
  if (type === "application/ld+json") {
    try { JSON.parse(text); count++; }
    catch (error) { report(file, `${label}invalid JSON-LD: ${error.message}`); }
  } else if ([!type, SCRIPT_TYPES.has(type)].some(Boolean)) {
    try { espree.parse(text, { ecmaVersion: "latest", sourceType: type === "module" ? "module" : "script" }); count++; }
    catch (error) { report(file, `${label}inline JavaScript ${error.lineNumber}:${error.column}: ${error.message}`); }
  } else report(file, `${label}unrecognized inline script type ${JSON.stringify(type)}`);
}

function visitMarkupNode(file, ids, node) {
  const loc = PROP(PROP(node, "sourceCodeLocation"), "startTag");
  const label = loc ? `HTML ${loc.startLine}:${loc.startCol}: ` : "";
  checkAttributes(file, ids, node, label);
  checkStyleElement(file, node, label);
  checkInlineScript(file, node, label);
  for (const child of listOf(node.childNodes)) visitMarkupNode(file, ids, child);
  if (node.content) visitMarkupNode(file, ids, node.content);
}

function html(file) {
  const ids = new Set();
  const document = parse(fs.readFileSync(file, "utf8"), {
    sourceCodeLocationInfo: true,
    onParseError(error) { report(file, `HTML ${error.startLine}:${error.startCol}: ${error.code}`); }
  });
  count++;
  visitMarkupNode(file, ids, document);
}

function visitDirectory(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === "vendor") continue;
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) visitDirectory(file);
    else if ([entry.isFile(), entry.name.endsWith(".html")].every(Boolean)) html(file);
    else if ([entry.isFile(), entry.name.endsWith(".css")].every(Boolean)) css(file, fs.readFileSync(file, "utf8"));
  }
}

if (!fs.statSync(sources).isDirectory()) throw new Error("Static source directory is missing");
visitDirectory(sources);
if (errors) process.exitCode = 1;
else console.log(`Markup syntax and unique IDs: ${count} HTML/CSS, inline script and JSON-LD units checked`);
