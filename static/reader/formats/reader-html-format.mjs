import { bindReaderScrollIntent } from "../core/reader-bindings.mjs";
import { CLEAN_WEB_HTML_STYLE, HTML_PROSE_STYLE, PHPWIND_HTML_STYLE, wrapEbookTables } from "../ui/reader-document-styles.mjs";
import { normalizeWengeArchivesDatasetUrl } from "./reader-wengearchives.mjs";
import { isArchiveOrInstallerExtension } from "./reader-dataset-formats.mjs";

// Reading view styles for the reviewed Tieba archive.
const TIEBA_READING_STYLE = `<style>
.reader-tieba-post{margin:1.25rem 0;padding-block-start:.85rem;border-block-start:1px solid currentColor}
.reader-tieba-post>h2{font-size:1rem;margin:.25rem 0 .75rem}
.reader-tieba-reply{font-size:.9rem;margin:.8rem 0;padding-inline-start:1rem;border-inline-start:2px solid currentColor}
.reader-tieba-note,.reader-tieba-missing-emoticon{font-size:.875em}
</style>`;

/** @param {Element} root @param {string} selector */
const textFrom = (root, selector) => root.querySelector(selector)?.textContent.trim();

/** @param {Document} doc @param {string} tag @param {string} label */
function labeledElement(doc, tag, label) {
  const node = doc.createElement(tag);
  node.textContent = label;
  return node;
}

/** @param {Element} reply @param {Document} doc */
function tiebaReplySection(reply, doc) {
  const content = reply.querySelector(".lzl_content_main");
  const author = textFrom(reply, ".lzl_cnt > a.at.j_user_card");
  const stamp = textFrom(reply, ".lzl_time");
  if (!content || !author || !stamp) return null;
  const nested = doc.createElement("section");
  nested.className = "reader-tieba-reply";
  nested.append(labeledElement(doc, "p", `${author} · ${stamp}`), content.cloneNode(true));
  return nested;
}

/** @param {Element} post @param {Document} doc */
function tiebaPostSection(post, doc) {
  const body = post.querySelector(":scope > .d_post_content_main > .p_content > .j_d_post_content");
  const author = textFrom(post, ".p_author_name");
  const tail = [...post.querySelectorAll(".post-tail-wrap > span.tail-info")].map(node => node.textContent.trim());
  const floor = tail.find(label => /^\d+楼$/.test(label));
  const time = tail.find(label => /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(label));
  if (!body || !/^post_content_\d+$/.test(body.id) || !author || !floor || !time) return null;
  const section = doc.createElement("section");
  section.className = "reader-tieba-post";
  section.append(labeledElement(doc, "h2", `${floor} · ${author} · ${time}`), body.cloneNode(true));
  const replies = [...post.querySelectorAll(".j_lzl_s_p")].map(reply => tiebaReplySection(reply, doc));
  if (replies.some(reply => reply === null)) return null;
  section.append(.../** @type {HTMLElement[]} */ (replies));
  return section;
}

/** @param {DocumentFragment} root */
function buildReviewedTiebaView(root) {
  const threadTitle = root.querySelector("h3.core_title_txt")?.textContent.trim();
  const doc = root.ownerDocument;
  const posts = [...root.querySelectorAll("#j_p_postlist > .j_l_post")].map(post => tiebaPostSection(post, doc));
  if (!threadTitle || !posts.length || !posts.every(post => post !== null)) return false;
  const article = doc.createElement("article");
  article.className = "reader-clean-web reader-tieba-view";
  const heading = labeledElement(doc, "h1", threadTitle);
  article.append(heading, ...posts);
  const gaps = article.querySelectorAll("img.BDE_Smiley:not([src])");
  for (const img of gaps) {
    const gap = labeledElement(doc, "span", "[原帖表情图片未收录]");
    gap.className = "reader-tieba-missing-emoticon";
    img.replaceWith(gap);
  }
  if (gaps.length) {
    const note = labeledElement(doc, "p", `此存档未收录 ${gaps.length} 处原帖表情图片，已在对应位置标记。`);
    note.className = "reader-tieba-note";
    heading.after(note);
  }
  root.replaceChildren(article);
  return true;
}

/** @param {string | null | undefined} markdown */
function stripMarkdownFrontMatter(markdown) {
  // Marxists-Library Markdown carries YAML metadata for EPUB generation and
  // source provenance. It is not article text; remove only a leading, keyed
  // block so a body that starts with a horizontal rule is left untouched.
  const text = String(markdown ?? "").replace(/^\uFEFF/, "");
  const match = text.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
  if (!match?.[1] || !/^[A-Za-z][\w-]*[ \t]*:/m.test(match[1])) return text;
  return text.slice(match[0].length);
}

/** @param {import('../../../typings/reader-html-format-strict').HtmlFormatContext} readerContext */
export function createReaderHtmlFormat(readerContext) {
  /** @param {Document} doc */
  function normalizeEpubDocument(doc) {
    // Legacy CHM conversions can use an XHTML prefix even in HTML content.
    for (const element of doc.querySelectorAll("*")) {
      const tagName = element.tagName.toLowerCase();
      const localName = tagName.slice(tagName.lastIndexOf(":") + 1);
      if (tagName === localName || !readerContext.EPUB_HTML_TAGS.has(localName)) continue;
      const replacement = doc.createElementNS("http://www.w3.org/1999/xhtml", localName);
      for (const attribute of [...element.attributes]) {
        if (!attribute.name.toLowerCase().startsWith("xmlns:"))
          replacement.setAttribute(attribute.name, attribute.value);
      }
      // HTML parsing treats prefixed void tags as containers. Keep the following
      // content as siblings: serializing real <br>/<hr>/<img> drops their children.
      const fragment = doc.createDocumentFragment();
      fragment.appendChild(replacement);
      const destination = readerContext.EPUB_HTML_VOID_TAGS.has(localName) ? fragment : replacement;
      while (element.firstChild) destination.appendChild(element.firstChild);
      element.replaceWith(fragment);
    }
    return doc;
  }

  /** @param {Element} node */
  function retargetsSvgLink(node) {
    // SMIL can retarget a link's href after sanitizing; drop animations that do.
    if (!SVG_ANIMATION_ELEMENTS.has(node.localName.toLowerCase())) return false;
    const target = String(node.getAttribute("attributeName")).trim();
    return /(?:^on|(?:^|:)href$)/i.test(target);
  }

  /** @param {Element} link */
  function isChapterStylesheet(link) {
    const rel = String(link.getAttribute("rel")).toLowerCase().split(/\s+/);
    return rel.includes("stylesheet") && !rel.includes("alternate") &&
      /^blob:/i.test(String(link.getAttribute("href")));
  }

  /** @param {Attr} attribute */
  function isChapterUrlAttribute(attribute) {
    // XHTML may bind the XLink namespace to any prefix (x:href), so match the
    // attribute's namespace and local name rather than its qualified name.
    const namespace = attribute.namespaceURI;
    return (!namespace || namespace === XLINK_NAMESPACE) &&
      ["href", "src", "poster", "data"].includes(attribute.localName.toLowerCase());
  }

  /** @param {Element} element @param {Attr} attribute */
  function sanitizeChapterAttribute(element, attribute) {
    const name = attribute.name.toLowerCase();
    const value = attribute.value.trim();
    // Check a normalized copy of the scheme, but retain the original value
    // for safe relative URLs. Keep legacy background images on the CSS policy.
    if (/^(?:on|srcdoc$)/.test(name) || (isChapterUrlAttribute(attribute) &&
        /^(?:javascript|vbscript):/i.test(normalizeCssReference(value)))) {
      element.removeAttributeNode(attribute);
    } else if (CSS_VALUE_ATTRIBUTES.has(name)) {
      const clean = sanitizeCssReferences(attribute.value);
      if (clean !== attribute.value) element.setAttribute(attribute.name, clean);
    } else if (name === "background" && !attribute.namespaceURI && !safeCssReference(value)) {
      element.removeAttributeNode(attribute);
    }
  }

  /** @param {Element} meta */
  function isMetaRefresh(meta) {
    return String(meta.getAttribute("http-equiv")).trim().toLowerCase() === "refresh";
  }

  /** @param {Document} doc */
  function sanitizeReaderDocument(doc) {
    const blocked = "script,iframe,object,embed,base,form";
    for (const node of doc.querySelectorAll(blocked)) node.remove();
    for (const meta of doc.querySelectorAll("meta"))
      if (isMetaRefresh(meta)) meta.remove();
    for (const link of doc.querySelectorAll("link")) {
      if (!isChapterStylesheet(link)) link.remove();
    }
    for (const style of doc.querySelectorAll("style"))
      style.textContent = sanitizeCssReferences(style.textContent);
    for (const element of doc.querySelectorAll("*")) {
      if (retargetsSvgLink(element)) element.remove();
      for (let index = element.attributes.length - 1; index >= 0; index--)
        sanitizeChapterAttribute(element, /** @type {Attr} */ (element.attributes[index]));
    }
    return doc;
  }

  const XLINK_NAMESPACE = "http://www.w3.org/1999/xlink";
  const SVG_ANIMATION_ELEMENTS = new Set(["animate", "animatemotion", "animatetransform", "set", "discard"]);
  // Offline HTML may embed only inline images and link within its own document.
  // Ordinary attributes (colspan, width, lang...) keep DOMPurify defaults.
  const OFFLINE_URL_ATTRIBUTES = new Set([
    "href", "xlink:href", "src", "srcset", "poster", "action", "formaction", "background",
    "cite", "data", "longdesc", "ping", "usemap", "codebase", "manifest", "lowsrc", "dynsrc"
  ]);
  const OFFLINE_INLINE_IMAGE = /^data:image\/(?:gif|png|jpeg|webp|svg\+xml);/i;
  /** @param {string | null} value */
  function isLocalFragment(value) {
    return /^#[^\u0000-\u001f\u007f-\u009f]*$/.test(String(value));
  }

  /** @param {Element} node @param {{attrName: string, attrValue: string, keepAttr: boolean}} data */
  function restrictOfflineUrlAttribute(node, data) {
    if (data.attrName === "href" && node.localName === "a" && isLocalFragment(data.attrValue)) return;
    if (OFFLINE_URL_ATTRIBUTES.has(data.attrName) &&
        !OFFLINE_INLINE_IMAGE.test(normalizeCssReference(data.attrValue)))
      data.keepAttr = false;
  }

  /** @param {MouseEvent} event */
  function modifiedClick(event) {
    return event.ctrlKey || event.metaKey || event.shiftKey || event.altKey;
  }

  /** @param {MouseEvent} event */
  function clickedLink(event) {
    return /** @type {HTMLAnchorElement | null | undefined} */ (/** @type {Element | null} */ (event.target)?.closest?.("a[href]"));
  }

  /** @param {string} fragment */
  function fragmentName(fragment) {
    const name = fragment.slice(1);
    try { return decodeURIComponent(name); } catch (_) { return name; }
  }

  /** @param {HTMLElement | Document} root @param {string} fragment @param {MouseEvent} event */
  function jumpWithoutHistory(root, fragment, event) {
    // Never let a nested document navigate, even for a missing fragment. A
    // child fragment traversal joins the tab's history and consumes its Back.
    event.preventDefault();
    const name = fragmentName(fragment);
    const target = [...root.querySelectorAll("[id]")].find(node => node.id === name) ||
      [...root.querySelectorAll("a[name]")].find(node => node.getAttribute("name") === name);
    if (!target && !/^(?:top)?$/i.test(name)) return;
    readerContext.beginReaderNavigation(event);
    if (target) {
      target.closest("details.reader-clean-web-reply")?.setAttribute("open", "");
      target.scrollIntoView({ block: "start" });
    } else {
      if ("scrollingElement" in root) root.defaultView?.scrollTo(0, 0);
      else root.scrollIntoView({ block: "start" });
    }
  }

  // Style attributes and SVG presentation attributes that accept CSS url().
  const CSS_VALUE_ATTRIBUTES = new Set([
    "style", "fill", "stroke", "filter", "mask", "clip-path",
    "marker-start", "marker-mid", "marker-end", "cursor"
  ]);
  // Functions whose string arguments are resource URLs (CSS Images 4/Fonts 4).
  const CSS_REFERENCE_FUNCTIONS = new Set([
    "url", "src", "image", "image-set", "-webkit-image-set", "cross-fade", "-webkit-cross-fade"
  ]);

  // CSS Syntax's name code points, whitespace, and non-printable characters.
  const cssNameChar = /[a-zA-Z0-9_\u0080-\uFFFF-]/;
  const cssWhitespace = /[ \t\n\r\f]/;
  const cssNonPrintable = /[\x00-\x08\x0b\x0e-\x1f\x7f]/;
  const cssNewline = /[\n\r\f]/;
  const cssQuote = /["']/;
  const cssAbsoluteReference = /^(?:[a-z][a-z0-9+.-]*:|[\\/]{2})/i;

  /** @param {string} value */
  function normalizeCssReference(value) {
    return value.replace(/[\u0000-\u0020\u007f-\u009f]/g, "");
  }

  // Resource policy: fragments, blob:, data: and same-origin relative paths only.
  // data: cannot fetch, blob: is an unguessable same-origin object, and any scheme
  // (https:, javascript:, file:...) or protocol-relative reference is rejected
  // after control/whitespace normalization, matching URL parser leniency.
  /** @param {string} raw @param {boolean} [strict] */
  function safeCssReference(raw, strict = false) {
    if (strict) return false;
    const value = normalizeCssReference(raw);
    // Fragments and relative paths have no absolute prefix.
    return /^(?:blob|data):/i.test(value) || !cssAbsoluteReference.test(value);
  }

  // Minimal CSS Syntax 3 scanner: decodes escapes and honours strings/comments
  // exactly where the browser does, so escaped names (`\75rl(`), comments
  // (`@import/**/"x"`) and quoted references cannot hide a remote fetch.
  // Unsafe url()/image-set()/image() become `none` ("" in strict mode), unsafe
  // custom-property URL strings become "", and unsafe
  // @import rules are removed. Everything else is copied byte-for-byte.
  /** @param {string | null} source @param {import('../../../typings/reader-html-format-strict').CssOptions} [options] */
  function sanitizeCssReferences(source, { strict = false } = {}) {
    const css = String(source || "");
    // The scanner only edits reference functions, @import rules, custom
    // properties and escaped identifiers; skip the byte-wise pass otherwise.
    if (!/[\\@]|url|src|image|cross-fade|--/i.test(css)) return css;
    const length = css.length;
    /** @type {[number, number, string][]} */
    const edits = [];
    /** @type {{start: number, reference: boolean, unsafe: boolean}[]} */
    const stack = [];
    let i = 0, customValueDepth = -1;
    // Offline HTML historically deletes references; EPUB styles keep a valid
    // `none` so shorthand declarations stay parseable.
    const removed = strict ? "" : "none";
    /** @param {number} start */
    const removeReference = (start) => {
      edits.push([start, i, removed]);
      const parent = stack[stack.length - 1];
      if (parent?.reference) parent.unsafe = true;
    };

    const hexEscape = /([0-9a-f]{1,6})(?:\r\n|[ \t\n\r\f])?/iy;
    const readEscape = () => {
      // css[i] is a backslash that is not followed by a newline.
      hexEscape.lastIndex = ++i;
      const hex = hexEscape.exec(css);
      if (hex) {
        i = hexEscape.lastIndex;
        const code = parseInt(/** @type {string} */ (hex[1]), 16);
        return code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)
          ? "\ufffd" : String.fromCodePoint(code);
      }
      const char = String.fromCodePoint(css.codePointAt(i) ?? 0xfffd);
      i += char.length;
      return char;
    };
    /** @param {number} at */
    const validEscape = (at) => css[at] === "\\" && at + 1 < length && !cssNewline.test(css.charAt(at + 1));
    /** @param {number} at */
    const skipWhitespace = (at) => {
      while (cssWhitespace.test(css.charAt(at))) at++;
      return at;
    };
    /** @param {number} at */
    const stringAt = (at) => cssQuote.test(css.charAt(at));
    /** @param {number} at */
    const commentAt = (at) => css.startsWith("/*", at);
    /** @param {number} at */
    const nameAt = (at) => cssNameChar.test(css.charAt(at)) || validEscape(at);
    const readName = () => {
      let name = "";
      while (i < length) {
        if (cssNameChar.test(css.charAt(i))) name += css[i++];
        else if (validEscape(i)) name += readEscape();
        else break;
      }
      return name;
    };
    const readString = () => {
      const quote = css[i++];
      let value = "";
      while (i < length) {
        const char = css[i];
        if (char === quote) { i++; return value; }
        if (cssNewline.test(css.charAt(i))) return value; // bad-string
        if (char === "\\") {
          if (i + 1 >= length) { i++; continue; }
          if (css[i + 1] === "\r" && css[i + 2] === "\n") { i += 3; continue; }
          if (cssNewline.test(css.charAt(i + 1))) { i += 2; continue; }
          value += readEscape();
          continue;
        }
        value += char;
        i++;
      }
      return value;
    };
    const skipComment = () => {
      const end = css.indexOf("*/", i + 2);
      i = end < 0 ? length : end + 2;
    };
    // Unquoted url( token; `i` is just after "(". Returns null for bad-url.
    const readUrlToken = () => {
      let value = "", bad = false;
      while (i < length) {
        const char = css.charAt(i);
        if (char === ")") { i++; break; }
        if (cssWhitespace.test(char)) {
          i = skipWhitespace(i);
          if (/[^)]/.test(css.charAt(i))) bad = true;
          continue;
        }
        if (cssQuote.test(char) || char === "(" || cssNonPrintable.test(char)) {
          bad = true; i++; continue;
        }
        if (char === "\\") {
          if (validEscape(i)) value += readEscape();
          else { bad = true; i++; }
          continue;
        }
        value += css[i++];
      }
      return bad ? null : value;
    };
    // Skip to the end of an @import prelude (`;`) or past a stray `{...}` block.
    const skipAtRule = () => {
      let depth = 0;
      while (i < length) {
        const char = css.charAt(i);
        if (commentAt(i)) { skipComment(); continue; }
        if (cssQuote.test(char)) { readString(); continue; }
        if (char === "\\") { if (validEscape(i)) readEscape(); else i++; continue; }
        i++;
        if (/[([{]/.test(char)) depth++;
        else if (/[)\]]/.test(char)) depth = Math.max(0, depth - 1);
        else if (char === "}") { if (--depth <= 0) return; }
        else if (char === ";" && depth === 0) return;
      }
    };
    // Called with `i` just after "@import". Leave the prelude terminator
    // to skipAtRule, including when there was no recognizable target.
    const readImportTarget = () => {
      while (i < length) {
        i = skipWhitespace(i);
        if (!commentAt(i)) break;
        skipComment();
      }
      if (stringAt(i)) return readString();
      const cursor = i;
      const name = nameAt(i) ? readName() : "";
      if (name.toLowerCase() !== "url" || css[i] !== "(") {
        i = cursor;
        return null;
      }
      i = skipWhitespace(i + 1);
      if (!stringAt(i)) return readUrlToken();
      const target = readString();
      i = skipWhitespace(i);
      if (css[i] !== ")") return null;
      i++;
      return target;
    };
    /** @param {number} start */
    const handleImport = (start) => {
      const target = readImportTarget();
      skipAtRule();
      // Only non-empty same-origin relative sheets may be imported, never
      // fragments, absolute/protocol-relative URLs, or blob/data URLs.
      const value = normalizeCssReference(target ?? "");
      if (strict || !value || value.startsWith("#") || cssAbsoluteReference.test(value))
        edits.push([start, i, ""]);
    };

    const scanString = () => {
      const start = i, value = readString();
      const frame = stack[stack.length - 1];
      // Custom properties can later be substituted into image-set()/image();
      // treat absolute or protocol-relative strings there as references.
      const reference = frame?.reference || (customValueDepth >= 0 &&
        cssAbsoluteReference.test(normalizeCssReference(value)));
      if (reference && !safeCssReference(value, strict)) {
        if (frame?.reference) frame.unsafe = true;
        else edits.push([start, i, "\"\""]);
      }
    };
    const scanName = () => {
      const start = i, name = readName().toLowerCase();
      if (css[i] === "(") {
        i++;
        if (name === "url") {
          const probe = skipWhitespace(i);
          if (!stringAt(probe)) {
            i = probe;
            const value = readUrlToken();
            if (value === null || !safeCssReference(value, strict)) removeReference(start);
            return;
          }
        }
        stack.push({ start, reference: CSS_REFERENCE_FUNCTIONS.has(name), unsafe: false });
      } else if (name.startsWith("--") && customValueDepth < 0) {
        const probe = skipWhitespace(i);
        if (css[probe] === ":") { customValueDepth = stack.length; i = probe + 1; }
      }
    };
    /** @param {string} char */
    const scanDelimiter = (char) => {
      if (char === "(") { stack.push({ start: i, reference: false, unsafe: false }); i++; return; }
      if (char === ")") {
        const frame = stack.pop();
        i++;
        if (frame?.unsafe) removeReference(frame.start);
        return;
      }
      if ((char === ";" || char === "}") && customValueDepth >= 0 && stack.length <= customValueDepth) customValueDepth = -1;
      if (char === "{" || char === "}") stack.length = 0;
      i++; // Other delimiters (including invalid escapes) are copied unchanged.
    };
    const scanToken = () => {
      const char = css.charAt(i);
      if (commentAt(i)) skipComment();
      else if (stringAt(i)) scanString();
      else if (char === "@" && nameAt(i + 1)) {
        const start = i++;
        if (readName().toLowerCase() === "import" && !stack.length) handleImport(start);
      } else if (nameAt(i)) scanName(); // Includes hyphens, even a lone '-'.
      else scanDelimiter(char);
    };

    while (i < length) scanToken();
    for (const frame of stack) if (frame.unsafe) edits.push([frame.start, length, removed]);
    return applyCssReferenceEdits(css, edits);
  }

  /** @param {string} css @param {[number, number, string][]} edits */
  function applyCssReferenceEdits(css, edits) {
    if (!edits.length) return css;
    edits.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
    let output = "", cursor = 0;
    for (const [start, end, replacement] of edits) {
      if (start < cursor) continue; // nested inside an earlier replacement
      output += css.slice(cursor, start) + replacement;
      cursor = end;
    }
    return output + css.slice(cursor);
  }

  /** @param {Document} doc */
  function sanitizeEpubDocument(doc) {
    return sanitizeReaderDocument(normalizeEpubDocument(doc));
  }

  /** @param {string} text */
  function parseChapterDocument(text) {
    // Parse generated XHTML before HTML's void-element rules can swallow children
    // of prefixed elements such as <html:meta/> (including the following title).
    const xml = new DOMParser().parseFromString(text, "application/xhtml+xml");
    if (!xml.querySelector("parsererror"))
      text = new XMLSerializer().serializeToString(normalizeEpubDocument(xml));
    return sanitizeEpubDocument(new DOMParser().parseFromString(text, "text/html"));
  }

  /** @param {URL} url */
  function isPublicWebUrl(url) {
    return /^https?:$/.test(url.protocol) && !url.username && !url.password;
  }

  function originalDocumentUrl() {
    try { return new URL(readerContext.downloadUrl || readerContext.sourceUrl); }
    catch (_) { return null; }
  }

  const absoluteReference = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;
  const invalidLinkCharacters = /[\u0000-\u001f\u007f-\u009f\\]/;

  /** @param {URL} url */
  function isReaderDatasetFile(url) {
    // The caller has already required an HTTP(S) URL without credentials.
    return url.protocol === "https:" && ["huggingface.co", "hf-mirror.com"].includes(url.hostname) &&
      !url.port && !url.search &&
      /^\/datasets\/VoiceOfML\/[^/]+\/(?:resolve|raw)\/[^/]+\/.+/.test(url.pathname);
  }

  /** @param {URL} url @returns {URL | null} */
  function readerDatasetFile(url) {
    return normalizeWengeArchivesDatasetUrl(url) ?? (isReaderDatasetFile(url) ? url : null);
  }

  /** @param {URL} url */
  function canonicalDatasetSource(url) {
    const canonical = new URL(url.href);
    canonical.hostname = "huggingface.co";
    canonical.search = "";
    canonical.hash = "";
    return canonical.href;
  }

  /** @param {URL} url @param {string | undefined} baseHref @param {URL} reader */
  function readerMarkdownLink(url, baseHref, reader) {
    try {
      const datasetFile = readerDatasetFile(url);
      if (!datasetFile) return null;
      const filename = decodeURIComponent(datasetFile.pathname.slice(datasetFile.pathname.lastIndexOf("/") + 1));
      const ext = /\.[a-z0-9]+$/i.exec(filename)?.[0].slice(1).toLowerCase();
      if (!ext || isArchiveOrInstallerExtension(ext)) return null;
      const fragment = url.hash;
      if (fragment && !["md", "markdown"].includes(ext)) return null;
      const target = datasetFile.href.replace(/#.*$/, "");
      if (fragment && target === baseHref) return fragment;
      reader.search = "";
      reader.hash = "";
      const native = !["tif", "tiff"].includes(ext) &&
        VoiceOfMLReader.capability(ext).readerMode === VoiceOfMLReader.ReaderMode.ORIGINAL;
      if (native) {
        reader.searchParams.set("url", target);
        reader.searchParams.set("ext", ext);
      } else {
        // Converted formats are resolved by the Reader through the source ID;
        // the backend attaches the converted bucket asset and extension.
        reader.searchParams.set("id", VoiceOfMLReader.shortSourceId(canonicalDatasetSource(datasetFile)));
        reader.searchParams.set("title", filename);
        reader.searchParams.set("ext", ext);
      }
      reader.hash = fragment;
      return reader.href;
    } catch (_) {
      return null;
    }
  }

  /** @param {string} value @param {URL | null} base @param {boolean} relative */
  function resolveMarkdownDestination(value, base, relative) {
    if (!value || invalidLinkCharacters.test(value)) return null;
    try {
      const url = new URL(value, base ?? undefined);
      return isPublicWebUrl(url) && (!relative || url.origin === base?.origin) ? url : null;
    } catch (_) {
      return null;
    }
  }

  /** @param {Element} node @param {string} attribute @param {URL | null} base */
  function rewriteMarkdownResource(node, attribute, base) {
    if (!base) return;
    const value = (node.getAttribute(attribute) || "").trim();
    if (!value || isLocalFragment(value) || absoluteReference.test(value)) return;
    const destination = resolveMarkdownDestination(value, base, true);
    if (destination) node.setAttribute(attribute, destination.href);
  }

  /** @param {Element} link @param {URL | null} base @param {string | undefined} baseHref @param {URL} reader */
  function rewriteMarkdownLink(link, base, baseHref, reader) {
    const value = (link.getAttribute("href") || "").trim();
    if (isLocalFragment(value)) return false;
    const relative = !absoluteReference.test(value);
    const destination = resolveMarkdownDestination(value, base, relative);
    const target = destination && !link.hasAttribute("download") ?
      readerMarkdownLink(destination, baseHref, reader) : null;
    if (target) {
      link.setAttribute("href", target);
      return !target.startsWith("#"); // Only document changes need host navigation.
    }
    // Keep absolute links as sanitized; relative links must not use the Reader's URL.
    if (relative) {
      if (destination) link.setAttribute("href", destination.href);
      else link.removeAttribute("href");
    }
    return false;
  }

  /** @param {HTMLElement} article @param {WeakSet<Element>} readerLinks @param {HTMLAnchorElement} link @param {MouseEvent} event */
  function followMarkdownOverlayLink(article, readerLinks, link, event) {
    const href = (link.getAttribute("href") || "").trim();
    if (isLocalFragment(href)) {
      jumpWithoutHistory(article, href, event);
      return;
    }
    if (!readerLinks.has(link)) return;
    try {
      const target = new URL(link.href);
      if (target.origin !== location.origin || target.pathname !== location.pathname || !target.searchParams.has("url")) return;
      // The overlay host replaces the child Reader and updates its own URL.
      event.preventDefault();
      readerContext.navigateReader(target.href);
    } catch (_) {}
  }

  /** @param {HTMLElement} article @param {WeakSet<Element>} readerLinks @param {MouseEvent} event */
  function handleMarkdownClick(article, readerLinks, event) {
    if (event.defaultPrevented || event.button !== 0 || modifiedClick(event)) return;
    const link = clickedLink(event);
    if (!link || !article.contains(link) || link.hasAttribute("download") ||
        (link.target && link.target.toLowerCase() !== "_self") || !readerContext.isReaderOverlayFrame()) return;
    followMarkdownOverlayLink(article, readerLinks, link, event);
  }

  /** @param {HTMLElement} article */
  function prepareMarkdownLinks(article) {
    // Cache-backed text still resolves relative links against the original file.
    const base = originalDocumentUrl();
    const baseHref = base?.href.split("#", 1)[0];
    if (base && readerDatasetFile(base)) {
      /** @type {Array<[string, string]>} */
      const resourceAttributes = [["img", "src"], ["video", "src"], ["video", "poster"],
        ["audio", "src"], ["source", "src"]];
      for (const [tag, attribute] of resourceAttributes) {
        for (const node of article.querySelectorAll(`${tag}[${attribute}]`)) {
          rewriteMarkdownResource(node, attribute, base);
        }
      }
    }
    const reader = new URL(location.pathname, location.origin);
    /** @type {WeakSet<Element>} */
    const readerLinks = new WeakSet();
    for (const link of article.querySelectorAll("a[href]")) {
      if (rewriteMarkdownLink(link, base, baseHref, reader)) readerLinks.add(link);
    }
    article.addEventListener("click", event => handleMarkdownClick(article, readerLinks, event));
  }

  /** @param {HTMLElement} article */
  function wrapMarkdownSpacing(article) {
    // Some prose transcriptions use runs of ideographic spaces as table
    // alignment. Expose wrap points for those runs without changing the text,
    // soft breaks elsewhere, or the whitespace of actual code and tables.
    const walker = document.createTreeWalker(article, NodeFilter.SHOW_TEXT);
    for (let node; (node = /** @type {Text | null} */ (walker.nextNode()));) {
      const parent = /** @type {HTMLElement} */ (node.parentElement);
      if (!node.data.includes("\u3000\u3000\u3000\u3000") || parent.closest("pre,code,table,style,textarea,svg,math")) continue;
      const fragment = document.createDocumentFragment();
      let start = 0;
      for (const match of node.data.matchAll(/\u3000{4,}/gu)) {
        fragment.append(node.data.slice(start, match.index));
        const run = document.createElement("span");
        run.className = "reader-markdown-spacing";
        run.textContent = match[0];
        fragment.append(run);
        start = match.index + match[0].length;
      }
      const tail = document.createTextNode(node.data.slice(start));
      fragment.append(tail);
      node.replaceWith(fragment);
      walker.currentNode = tail;
    }
  }

  // Like Calibre's structure detection, use explicit chapter labels, not
  // paragraph length or visual boldness alone. Keep authored structure first.
  const numberedChapter = /^(?:第[ \u3000]*[\d０-９〇零一二三四五六七八九十百千万两]+[ \u3000]*[卷部篇章节回]|(?:chapter|book|part|section)\s+(?:\d+|[ivxlcdm]+))(?=$|[\s.．:：、—–-])/iu;

  /** @param {Element} paragraph */
  function standaloneChapterLabel(paragraph) {
    // Standalone prose blocks only: no code, tables, lists, block quotes,
    // inline links, or paragraphs that merely start with a bold chapter name.
    if (paragraph.localName !== "p") return null;
    const label = paragraph.textContent.trim();
    if (label.length > 72 || /[\r\n]|[。！？；!?]$/u.test(label) || !numberedChapter.test(label)) return null;
    if (paragraph.childElementCount) {
      const emphasis = paragraph.querySelector(":scope > :is(strong, b):only-child:not(:has(> *))");
      if (emphasis?.textContent.trim() !== label) return null;
    }
    return label;
  }

  /** @param {HTMLElement} article */
  function collectMarkdownChapters(article) {
    const candidates = [];
    for (const paragraph of article.children) {
      const label = standaloneChapterLabel(paragraph);
      if (label === null) continue;
      candidates.push({ label, target: paragraph });
      if (candidates.length > 512) return []; // Never infer a partial directory.
    }
    return candidates;
  }

  /** @param {HTMLElement} article @param {{label: string}[]} candidates */
  function hasLinkedChapterDirectory(article, candidates) {
    // A working in-book chapter list is already a directory. Do not create a
    // second inferred one just because its chapter destinations are not h-tags.
    const anchors = new Set([...article.querySelectorAll("[id], a[name]")].flatMap(node =>
      [node.id, node.localName === "a" ? node.getAttribute("name") : null]));
    if (anchors.size <= 2) return false;
    /** @type {Map<string, string>} */
    const linked = new Map();
    const cleanLabel = (/** @type {string} */ label) => label.trim().replace(/\s+/gu, " ");
    for (const link of article.querySelectorAll('a[href^="#"]')) {
      const label = cleanLabel(link.textContent);
      if (!numberedChapter.test(label)) continue;
      const href = /** @type {string} */ (link.getAttribute("href"));
      if (href === "#") continue;
      const target = fragmentName(href);
      if (anchors.has(target)) linked.set(label, target);
    }
    const targets = candidates.map(({ label }) => linked.get(cleanLabel(label)));
    return targets.every(Boolean) && new Set(targets).size === candidates.length;
  }

  /** @param {HTMLElement} article */
  function markdownTocEntries(article) {
    const authored = readerContext.headingTocEntries(article);
    const title = authored[0]?.target;
    if (authored.length > 1 || (title && title !== article.querySelector(":scope > h1:first-child"))) return authored;
    const candidates = collectMarkdownChapters(article);
    if (candidates.length < 2 || hasLinkedChapterDirectory(article, candidates)) return authored;

    return [...authored, ...candidates.map(({ label, target }) => ({
      label, depth: title ? 1 : 0, target,
      activate: () => target.scrollIntoView({ block: "start" })
    }))];
  }

  const MARKDOWN_CHUNK_MIN = 64 * 1024;
  const MARKDOWN_CHUNK_CHARS = 32 * 1024;
  const MARKDOWN_FIRST_CHUNK_CHARS = 12 * 1024;
  /** @param {Array<{raw?: string}>} tokens */
  function markdownTokenChunks(tokens) {
    const chunks = [];
    let start = 0, chars = 0, limit = MARKDOWN_FIRST_CHUNK_CHARS;
    tokens.forEach((token, index) => {
      chars += String(token.raw).length;
      if (chars >= limit) {
        chunks.push(tokens.slice(start, index + 1));
        start = index + 1;
        chars = 0;
        limit = MARKDOWN_CHUNK_CHARS;
      }
    });
    chunks.push(tokens.slice(start));
    return chunks;
  }

  /** @param {string} html */
  function sanitizeMarkdownChunk(html) {
    return DOMPurify.sanitize(html, {
      USE_PROFILES: { html: true }, RETURN_DOM_FRAGMENT: true
    });
  }

  /** @param {HTMLElement} article @param {string} source */
  async function renderMarkdownChunks(article, source) {
    const chunks = markdownTokenChunks(marked.lexer(source));
    readerContext.assertReaderActive();
    article.appendChild(sanitizeMarkdownChunk(marked.parser(/** @type {{raw?: string}[]} */ (chunks[0]))));
    readerContext.content.appendChild(article);
    readerContext.markReaderContentReady();
    // Let the first chunk paint before preparing the remaining tokens together.
    await readerContext.waitForReader(0, true);
    await readerContext.waitForReader(0);
    const rest = /** @type {{raw?: string}[]} */ (chunks.slice(1).flat());
    if (!rest.length) return;
    readerContext.assertReaderActive();
    article.appendChild(sanitizeMarkdownChunk(marked.parser(rest)));
  }

  /** @param {import('../../../typings/reader-html-format-strict').PreparedMarkdown} prepared */
  async function renderMarkdownDocument(prepared) {
    let response = await prepared.response;
    if (!response.ok) response = await readerContext.fetchReaderResponse();
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const bytes = await readerContext.readPreparedBytes(response, prepared.engines);
    const text = new TextDecoder(readerContext.detectTextEncoding(bytes, readerContext.documentState.title)).decode(bytes);
    const article = document.createElement("article");
    article.className = "reader-markdown";
    const source = stripMarkdownFrontMatter(text);
    if (source.length >= MARKDOWN_CHUNK_MIN) {
      await renderMarkdownChunks(article, source);
    } else {
      // Reuse the sanitized nodes instead of serializing them and reparsing
      // the entire article before the first paint.
      article.appendChild(DOMPurify.sanitize(marked.parse(stripMarkdownFrontMatter(text)), {
        USE_PROFILES: { html: true }, RETURN_DOM_FRAGMENT: true
      }));
      readerContext.content.appendChild(article);
    }
    if (text.includes("\u3000\u3000\u3000\u3000")) wrapMarkdownSpacing(article);
    prepareMarkdownLinks(article);
    wrapEbookTables(article);
    readerContext.setToc(markdownTocEntries(article));
    readerContext.markReaderContentReady();
    readerContext.status.textContent = "已加载";
  }

  /** @param {{attrValue: string}} data @param {URL} base @param {Map<string, boolean>} documentMatches */
  function rewriteOfflineAnchorFragment(data, base, documentMatches) {
    const value = data.attrValue, hashIndex = value.indexOf("#");
    if (hashIndex <= 0 || absoluteReference.test(value) || invalidLinkCharacters.test(value)) return;
    const key = hashIndex <= 256 ? value.slice(0, hashIndex) : null;
    let matches = key === null ? undefined : documentMatches.get(key);
    if (matches === undefined) {
      matches = false;
      try {
        // Resolve with the fragment present: otherwise trailing spaces in
        // the path/query could be trimmed before comparing the full URL.
        const target = new URL(value, base);
        target.hash = "";
        matches = target.href === base.href;
      } catch (_) {}
      if (key !== null && documentMatches.size < 128) documentMatches.set(key, matches);
    }
    if (matches) data.attrValue = value.slice(hashIndex);
  }

  /** @returns {(node: Element, data: {attrName: string, attrValue: string, keepAttr: boolean}) => void} */
  function offlineAttributeRestriction() {
    // A global ALLOWED_URI_REGEXP would also strip every non-allow-listed plain
    // attribute (colspan/rowspan/width), so scope the inline-image rule to URLs.
    // Use the original document URL, not the proxy, srcdoc, or a supplied <base>.
    const original = originalDocumentUrl();
    const base = original && isPublicWebUrl(original) ? original : null;
    if (base) base.hash = "";
    // Cache only the document match, with bounded keys and a fixed base per book.
    /** @type {Map<string, boolean>} */
    const documentMatches = new Map();
    return (node, data) => {
      if (base && data.attrName === "href" && node.localName === "a")
        rewriteOfflineAnchorFragment(data, base, documentMatches);
      restrictOfflineUrlAttribute(node, data);
    };
  }

  /** @param {string} text */
  function sanitizeOfflineMarkup(text) {
    const restrict = offlineAttributeRestriction();
    DOMPurify.addHook("uponSanitizeAttribute", restrict);
    try {
      const config = {
        USE_PROFILES: { html: true },
        RETURN_DOM_FRAGMENT: true,
        ADD_TAGS: ["style"],
        FORBID_TAGS: ["base", "embed", "form", "iframe", "object", "script"],
        FORBID_ATTR: ["action", "formaction", "srcdoc", "data-reader-phpwind", "data-reader-reviewed-thread", "data-reader-word-inset", "data-reader-layout-table"]
      };
      const clean = /** @type {unknown} */ (DOMPurify.sanitize(text, config));
      if (clean instanceof DocumentFragment) return clean;
      // Frameset documents have no body for DOMPurify to return. Recover the
      // safe noframes fallback (or an explicit notice) instead of crashing.
      const parsed = new DOMParser().parseFromString(text, "text/html");
      const fallback = parsed.querySelector("noframes")?.innerHTML ||
        "<p>此页面使用框架，未提供可直接显示的正文。</p>";
      const recovered = /** @type {unknown} */ (DOMPurify.sanitize(fallback, config));
      return recovered instanceof DocumentFragment ? recovered : document.createDocumentFragment();
    } finally {
      DOMPurify.removeHook("uponSanitizeAttribute", restrict);
    }
  }

  /** @param {Element} root @returns {Element} */
  function sanitizeOfflineNode(root) {
    const restrict = offlineAttributeRestriction();
    DOMPurify.addHook("uponSanitizeAttribute", restrict);
    try {
      return DOMPurify.sanitize(root, {
        USE_PROFILES: { html: true },
        IN_PLACE: true,
        ADD_TAGS: ["style"],
        FORBID_TAGS: ["base", "embed", "form", "iframe", "object", "script"],
        FORBID_ATTR: ["action", "formaction", "srcdoc", "data-reader-phpwind", "data-reader-reviewed-thread", "data-reader-word-inset", "data-reader-layout-table"]
      });
    } finally {
      DOMPurify.removeHook("uponSanitizeAttribute", restrict);
    }
  }

  /** @param {HTMLTemplateElement} template */
  function stripOfflineStyles(template) {
    /** @param {string | null} value */
    const stripUrls = (value) => sanitizeCssReferences(value, { strict: true });
    for (const style of template.content.querySelectorAll("style")) {
      const value = style.textContent, stripped = stripUrls(value);
      if (stripped !== value) style.textContent = stripped;
    }
    // Converted tables and documents repeat inline declarations. Strict CSS
    // stripping depends only on the exact attribute text, not the element.
    // Bound both the entry count and the size of cached declarations per document.
    /** @type {Map<string, string>} */
    const inlineStyles = new Map();
    for (const element of template.content.querySelectorAll("[style]")) {
      const value = /** @type {string} */ (element.getAttribute("style"));
      const cacheable = value.length <= 256;
      let stripped = cacheable ? inlineStyles.get(value) : undefined;
      if (stripped === undefined) {
        stripped = stripUrls(value);
        if (/display\s*:\s*['"]none['"]/i.test(stripped)) stripped = `${stripped};display:none!important`;
        if (cacheable && inlineStyles.size < 128) inlineStyles.set(value, stripped);
      }
      if (stripped !== value) element.setAttribute("style", stripped);
    }
  }

  const LEGACY_PRE_INLINE = new Set([
    "a", "b", "strong", "em", "i", "u", "s", "small", "big", "sub", "sup",
    "mark", "del", "ins", "q", "cite", "abbr", "time"
  ]);
  const LEGACY_PRE_BLOCKS = new Set([
    "ul", "ol", "li", "p", "div", "center", "section", "article", "blockquote",
    "h1", "h2", "h3", "h4", "h5", "h6", "table", "tr", "td", "th"
  ]);

  /** @typedef {{ text: string, stack: Element[] }} LegacyPreRun */
  /** @typedef {{ runs: LegacyPreRun[], text: string }} LegacyPreLine */

  /** @param {string} text @returns {number} */
  function cjkTextRatio(text) {
    if (!text) return 0;
    const matches = text.match(/[\u3400-\u9fff\uf900-\ufaff]/g);
    return (matches ? matches.length : 0) / text.length;
  }

  /** @param {Node} node @returns {number} */
  function visibleTextLength(node) {
    if (node.nodeType === 3) return /** @type {Text} */ (node).data.length;
    if (node.nodeType !== 1 && node.nodeType !== 11) return 0;
    if (node.nodeType === 1) {
      const name = /** @type {Element} */ (node).localName;
      if (name === "style" || name === "script" || name === "noscript" || name === "template") return 0;
    }
    let total = 0;
    for (const child of node.childNodes) total += visibleTextLength(child);
    return total;
  }

  /** @param {Element} pre @returns {LegacyPreLine[]} */
  function collectLegacyPreLines(pre) {
    /** @type {LegacyPreLine[]} */
    const lines = [];
    /** @type {LegacyPreRun[]} */
    let runs = [];
    let text = "";
    const pushLine = () => { lines.push({ runs, text }); runs = []; text = ""; };
    /** @param {string} value @param {Element[]} stack */
    const addRun = (value, stack) => {
      if (!value) return;
      runs.push({ text: value, stack: [...stack] });
      text += value;
    };
    /** @param {Node} node @param {Element[]} stack */
    const walk = (node, stack) => {
      if (node.nodeType === 3) {
        const parts = /** @type {Text} */ (node).data.replace(/\r\n?/g, "\n").split("\n");
        parts.forEach((part, index) => {
          if (index) pushLine();
          if (part) addRun(part, stack);
        });
        return;
      }
      if (node.nodeType !== 1) return;
      const element = /** @type {Element} */ (node);
      const name = element.localName;
      if (name === "br") { pushLine(); return; }
      const boundary = LEGACY_PRE_BLOCKS.has(name);
      if (boundary) pushLine();
      if (LEGACY_PRE_INLINE.has(name)) stack.push(element);
      for (const child of element.childNodes) walk(child, stack);
      if (LEGACY_PRE_INLINE.has(name)) stack.pop();
      if (boundary) pushLine();
    };
    for (const child of pre.childNodes) walk(child, []);
    pushLine();
    return lines;
  }

  /** @param {LegacyPreLine} line @returns {{ runs: LegacyPreRun[], text: string, indent: boolean }} */
  function trimLegacyPreLine(line) {
    const indent = /^(?: {2,}|\t|\u3000)/.test(line.text);
    const runs = line.runs.map(run => ({ text: run.text, stack: run.stack }));
    while (runs.length) {
      const first = runs[0];
      if (!first) break;
      const trimmed = first.text.replace(/^[\t \u3000]+/, "");
      if (trimmed) { runs[0] = { text: trimmed, stack: first.stack }; break; }
      runs.shift();
    }
    while (runs.length) {
      const last = runs[runs.length - 1];
      if (!last) break;
      const trimmed = last.text.replace(/[\t \u3000]+$/, "");
      if (trimmed) { runs[runs.length - 1] = { text: trimmed, stack: last.stack }; break; }
      runs.pop();
    }
    return { runs, text: runs.map(run => run.text).join(""), indent };
  }

  /** @param {LegacyPreRun} run @returns {Node} */
  function materializeLegacyRun(run) {
    /** @type {Node} */
    let node = document.createTextNode(run.text);
    for (let index = run.stack.length - 1; index >= 0; index--) {
      const source = run.stack[index];
      if (!source) continue;
      const clone = /** @type {Element} */ (source.cloneNode(false));
      clone.appendChild(node);
      node = clone;
    }
    return node;
  }

  /** @param {string} char @returns {boolean} */
  function isCjkEdge(char) {
    return /[\u2018-\u201f\u2e80-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef]/.test(char);
  }

  /** @param {DocumentFragment} root */
  function normalizeLegacyProsePre(root) {
    const total = visibleTextLength(root);
    for (const pre of [...root.querySelectorAll("pre")]) {
      if (pre.querySelector("img,video,audio,svg,table,iframe,object,canvas,[id],a[name]")) continue;
      const rawText = pre.textContent || "";
      const compact = rawText.replace(/\s+/g, "");
      if (!compact || cjkTextRatio(compact) < 0.3) continue;
      const codeChild = !!pre.querySelector("code");
      const single = rawText.replace(/^\n+|\n+$/g, "");
      const indentedNote = codeChild && compact.length <= 100 && !/\n/.test(single) &&
        /^[\t ]{8,}\S/.test(single);
      if (codeChild && !indentedNote) continue;
      if (indentedNote) {
        const paragraph = document.createElement("p");
        paragraph.textContent = single.trim();
        if (pre.id) paragraph.id = pre.id;
        pre.replaceWith(paragraph);
        continue;
      }
      const structural = !!pre.querySelector("ul,ol,li,font,center,p,div,br");
      const docwide = compact.length >= 200 && compact.length * 100 >= total * 45;
      const singleLine = !pre.querySelector("br") && !/[\r\n]/.test(rawText.trim());
      const proseLine = singleLine && compact.length >= 20;
      if (!docwide && !proseLine && !(structural && compact.length >= 200)) continue;
      const container = document.createElement("div");
      container.className = "reader-legacy-prose";
      if (pre.id) container.id = pre.id;
      /** @type {HTMLParagraphElement | null} */
      let paragraph = null;
      let lastChar = "";
      for (const line of collectLegacyPreLines(pre)) {
        const trimmed = trimLegacyPreLine(line);
        if (!trimmed.text.trim()) { paragraph = null; lastChar = ""; continue; }
        if (!paragraph) {
          paragraph = document.createElement("p");
          if (trimmed.indent) paragraph.setAttribute("data-reader-legacy-indent", "");
          container.append(paragraph);
        } else if (!isCjkEdge(lastChar) && !isCjkEdge(trimmed.text.trimStart()[0] || "")) {
          paragraph.append(document.createTextNode(" "));
          lastChar = " ";
        }
        for (const run of trimmed.runs) paragraph.append(materializeLegacyRun(run));
        lastChar = trimmed.text.trimEnd().slice(-1) || lastChar;
      }
      if (container.firstChild) pre.replaceWith(container);
    }
  }

  /** @param {DocumentFragment} root */
  function markWordMobileInsets(root) {
    // Scope the mobile fix to a large authored absolute indent and a short
    // text-only line, never code or table cells.
    for (const line of root.querySelectorAll("p[style]")) {
      if (!(line instanceof HTMLElement) || line.closest("table") || line.querySelector("br,img,pre,code") ||
          line.textContent.trim().length > 24) continue;
      const match = /^(\d+(?:\.\d+)?)(px|pt)$/.exec(line.style.textIndent);
      if (!match || Number(match[1]) * (match[2] === "pt" ? 4 / 3 : 1) < 64) continue;
      line.style.setProperty("--reader-word-indent", line.style.textIndent);
      line.setAttribute("data-reader-word-inset", "");
    }
  }

  /** @param {HTMLTemplateElement} template @param {boolean} phpwind @param {string} reviewedView @param {string} archiveDigest @param {{ tieba: boolean }} viewResult */
  function renderOfflineArchiveView(template, phpwind, reviewedView, archiveDigest, viewResult) {
    if (!phpwind && reviewedView === "article" && buildLegacyReadingArticle(template.content))
      return template.innerHTML + CLEAN_WEB_HTML_STYLE;
    const thread = phpwind ? findPhpwindThread(template.content) : null;
    if (thread) {
      if (reviewedView === "thread" && buildPhpwindReadingThread(template.content, thread, archiveDigest))
        return template.innerHTML + CLEAN_WEB_HTML_STYLE;
      reflowPhpwindArchive(template.content, thread);
      return template.innerHTML + PHPWIND_HTML_STYLE;
    }
    if (reviewedView === "tieba" && buildReviewedTiebaView(template.content)) {
      viewResult.tieba = true;
      return template.innerHTML + CLEAN_WEB_HTML_STYLE + TIEBA_READING_STYLE;
    }
    markLegacyLayoutTables(template.content);
    return template.innerHTML + (archiveDigest === bb515LayoutSha256 ? bb515LayoutStyle : "");
  }

  const LAZY_IMAGE_PLACEHOLDER = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
  const LAZY_IMAGE_MIN_CHARS = 16384;
  const MAX_LAZY_IMAGES = 256;

  /** @param {Element} root @param {string[]} lazyImages */
  function detachLargeDataImages(root, lazyImages) {
    for (const image of root.querySelectorAll('img[src^="data:image/"]')) {
      if (lazyImages.length >= MAX_LAZY_IMAGES) break;
      const source = image.getAttribute("src") || "";
      if (source.length < LAZY_IMAGE_MIN_CHARS) continue;
      const index = lazyImages.length;
      lazyImages.push(source);
      image.setAttribute("src", LAZY_IMAGE_PLACEHOLDER);
      image.setAttribute("data-reader-lazy-image", String(index));
    }
  }

  /** @param {Node} clean @param {boolean} phpwind @param {string} reviewedView @param {string} archiveDigest @param {{ tieba: boolean }} viewResult */
  function finishOfflineHtml(clean, phpwind, reviewedView, archiveDigest, viewResult) {
    const template = document.createElement("template");
    template.content.appendChild(clean);
    // The srcdoc parser consumes the first newline immediately after <pre>.
    template.content.querySelectorAll("pre").forEach(pre => {
      const first = pre.firstChild;
      if (first instanceof Text && first.data.startsWith("\n")) first.insertData(0, "\n");
    });
    stripOfflineStyles(template);
    normalizeLegacyProsePre(template.content);
    markWordMobileInsets(template.content);
    return renderOfflineArchiveView(template, phpwind, reviewedView, archiveDigest, viewResult);
  }

  /** @param {string} text @param {boolean} phpwind @param {string} reviewedView @param {string} archiveDigest @param {{ tieba: boolean }} viewResult */
  function sanitizeOfflineHtml(text, phpwind, reviewedView, archiveDigest, viewResult) {
    return finishOfflineHtml(sanitizeOfflineMarkup(text), phpwind, reviewedView, archiveDigest, viewResult);
  }

  /** @param {Element} root @param {boolean} phpwind @param {string} reviewedView @param {string} archiveDigest @param {{ tieba: boolean }} viewResult @returns {{html: string, lazyImages: string[]}} */
  function sanitizeOfflineElement(root, phpwind, reviewedView, archiveDigest, viewResult) {
    const clean = sanitizeOfflineNode(root);
    /** @type {string[]} */
    const lazyImages = [];
    detachLargeDataImages(clean, lazyImages);
    const html = finishOfflineHtml(clean, phpwind, reviewedView, archiveDigest, viewResult);
    return { html, lazyImages };
  }

  /** @param {DocumentFragment} root */
  function markLegacyLayoutTables(root) {
    const layout = 'table:not([role]:not([role="presentation"],[role="none"]))' +
      ':not(:has(> caption, > thead, > tfoot, > tbody > tr > :is(th,td[headers],td[scope])))';
    const shell = `${layout}[border="0"]`;
    // A single-cell frame can hold an entire article and its independent data tables.
    const article = `${shell}[width]:has(> tbody:only-child > tr:only-child > td:only-child p)`;
    root.querySelectorAll(article).forEach(table => table.setAttribute("data-reader-layout-table", "single"));

    // One row with three or more percentage columns and nested tables is a page shell.
    // Other rows may contain empty spacer cells.
    const columns = `${shell}[width="100%"]:has(> tbody:only-child > tr > td:nth-child(3)[width$="%"])` +
      ':has(> tbody > tr > td table)';
    for (const table of root.querySelectorAll(columns)) {
      const rows = table.querySelectorAll(":scope > tbody > tr:has(> td:not(:empty))");
      if (rows.length !== 1) continue;
      const row = rows.item(0);
      if (!row.matches(':has(> td:nth-child(3)):not(:has(> td:not([width$="%"])))')) continue;
      table.setAttribute("data-reader-layout-table", "columns");
    }

    // Older pages often wrap an article or whole site in fixed-width,
    // multi-row layout shells. Mark those shells without flattening semantic
    // or data tables, which keep their own horizontal scroll regions.
    const fresh = `${layout}:not([data-reader-layout-table])`;
    const singleColumn = 'table:not([data-reader-layout-table])' +
      ':not([role]:not([role="presentation"],[role="none"]))' +
      ':is([width]:not([width$="%"])):has(> tbody > tr > th)' +
      ':not(:has(> caption, > thead, > tfoot, > tbody > tr > :nth-child(2)))' +
      ':has(> tbody > tr > td :is(hr,p,div,br))';
    root.querySelectorAll(singleColumn).forEach(table =>
      table.setAttribute("data-reader-layout-table", "single"));
    const forumShell = `${fresh}:is([class*="tableborder" i],[class*="tablebody" i])`;
    root.querySelectorAll(forumShell).forEach(table =>
      table.setAttribute("data-reader-layout-table", "shell"));
    const fixed = `${fresh}:is([width]:not([width$="%"]),` +
      ' [style*="width" i]:not([style*="min-width" i]):not([style*="max-width" i]))';
    const nested = `${fixed}:has(> tbody > tr > td table)`;
    root.querySelectorAll(nested).forEach(table =>
      table.setAttribute("data-reader-layout-table", "shell"));
    const stacked = `${fixed}:has(> tbody > tr:nth-child(2)):not(:has(> tbody > tr > td:nth-child(2)))`;
    root.querySelectorAll(stacked).forEach(table =>
      table.setAttribute("data-reader-layout-table", "shell"));
    const colspan = `${fixed}:has(> tbody > tr > td[colspan])` +
      ':has(p, h1, h2, h3, h4, h5, h6, article, section, blockquote, ul, ol, pre)';
    root.querySelectorAll(colspan).forEach(table =>
      table.setAttribute("data-reader-layout-table", "shell"));
    const fixedColumns = `${fresh}:is([border="0"], :not([border]))` +
      ':is([width]:not([width$="%"]), [style*="width" i]:not([style*="min-width" i]):not([style*="max-width" i]))' +
      ':has(> tbody:only-child > tr:only-child > td:nth-child(2))' +
      ':not(:has(> tbody:only-child > tr:only-child > td:nth-child(9)))';
    root.querySelectorAll(fixedColumns).forEach(table =>
      table.setAttribute("data-reader-layout-table", "columns"));
    const frame = `${fixed}[border="0"]:has(> tbody:only-child > tr:only-child > td:only-child)`;
    root.querySelectorAll(frame).forEach(table =>
      table.setAttribute("data-reader-layout-table", "shell"));
    const borderedFrame = `${fresh}[width][border]:not([width$="%"]):not([border="0"])` +
      ':has(> tbody:only-child > tr:only-child > td:only-child)';
    root.querySelectorAll(borderedFrame).forEach(table =>
      table.setAttribute("data-reader-layout-table", "shell"));
    const emptyFrame = `${fresh}[width]:not([width$="%"]):has(> tbody:only-child > tr:only-child > td:only-child)` +
      ':not(:has(p, a, img, table, br, ul, ol, pre, blockquote, div, h1, h2, h3, h4, h5, h6))';
    root.querySelectorAll(emptyFrame).forEach(table =>
      table.setAttribute("data-reader-layout-table", "shell"));
    const mixed = `${fixed}:is([border="0"], :not([border])):has(> tbody > tr > td)` +
      ':not(:has(> tbody:only-child > tr:only-child > td:only-child))';
    root.querySelectorAll(mixed).forEach(table =>
      table.setAttribute("data-reader-layout-table", "shell"));
  }


  const legacyArticleCell = "table.center_tdbgall > tbody > tr > td.main_tdbgall > table.tdbg_top_left_right > tbody > tr > td.main_tdbg_760";

  /** @param {HTMLTableRowElement} row */
  function isLegacyArticleChrome(row) {
    // Unknown addenda (including actual comments) require the archive view.
    const text = row.textContent.replace(/\s+/g, " ").trim();
    const commentsTitle = /^网友评论：\s*（只显示最新50条。评论内容只代表网友观点，与本站立场无关！）$/.test(text);
    const login = /^只有注册登录的用户才可以发表评论！\s*发表评论\s*请遵守《互联网电子公告服务管理规定》及中华人民共和国其他各项有关法律法规。 用户需对自己在使用本站服务过程中的行为承担法律责任（直接或间接导致的）。 评论内容只代表网友个人观点，与本网站立场无关。$/.test(text);
    for (const node of row.querySelectorAll("img,video,audio,pre,blockquote,figure,[id],a[name]")) {
      if (commentsTitle && node.matches("img:not([id])") && !(node.getAttribute("alt") || "").trim()) continue;
      if (login && node.matches("span#UserLogin")) continue;
      return false;
    }
    return !text || commentsTitle || login ||
      /^(?:文章录入：.{0,60}责任编辑：.{0,60}|上一篇文章：.{0,180}下一篇文章：.{0,60}|【复制本文】.{0,160}【关闭窗口】)$/.test(text);
  }

  /** @param {DocumentFragment} root */
  function findLegacyArticle(root) {
    // Extract a known single-article CMS template, not an arbitrary element
    // whose id happens to include “article”. Preserve the full sanitized body.
    const bodies = root.querySelectorAll("#ArticleContent");
    if (bodies.length !== 1) return null;
    const body = bodies.item(0);
    if (!body.matches(`${legacyArticleCell}#fontzoom > div`) ||
        !body.querySelector("p") || !body.textContent.trim()) return null;
    // The matched cell/row chain guarantees both ancestors and the table.
    const bodyCell = /** @type {HTMLTableCellElement} */ (body.parentElement);
    const bodyRow = /** @type {HTMLTableRowElement} */ (bodyCell.parentElement);
    const table = /** @type {HTMLTableElement} */ (bodyCell.closest("table"));
    const headline = table.querySelector("td#txt_title.main_ArticleTitle");
    if (!headline?.textContent.trim()) return null;
    const headlineRow = headline.closest("tr");
    if (headlineRow?.parentElement !== bodyRow.parentElement) return null;
    const rows = [...table.rows];
    const titleIndex = rows.indexOf(headlineRow);
    const bodyIndex = rows.indexOf(bodyRow);
    // Both rows are in the same tbody of table.
    if (bodyIndex <= titleIndex || !rows.slice(bodyIndex + 1).every(isLegacyArticleChrome)) return null;
    const metadata = table.querySelector(".Article_tdbgall a#txt_info")?.closest("td.Article_tdbgall");
    return { body, bodyCell, headline, metadata };
  }

  /** @param {Element} root */
  function descendantAnchorNames(root) {
    return new Set([...root.querySelectorAll("[id],a[name]")].flatMap(node =>
      [node.id, node.getAttribute("name")].filter(Boolean)));
  }

  /** @param {Element} body @param {Element} bodyCell @param {Element} headline */
  function preservesArticleFragments(body, bodyCell, headline) {
    const targetIds = descendantAnchorNames(body);
    targetIds.add(body.id);
    targetIds.add(headline.id);
    targetIds.add(bodyCell.id);
    for (const link of body.querySelectorAll('a[href^="#"]')) {
      const href = /** @type {string} */ (link.getAttribute("href"));
      if (href === "#") continue;
      const target = fragmentName(href);
      if (target.toLowerCase() !== "top" && !targetIds.has(target)) return false;
    }
    return true;
  }

  /** @param {DocumentFragment} root */
  function buildLegacyReadingArticle(root) {
    const layout = findLegacyArticle(root);
    if (!layout) return false;
    const { body, bodyCell, headline, metadata } = layout;
    if (!preservesArticleFragments(body, bodyCell, headline)) return false;
    const doc = root.ownerDocument;
    const article = doc.createElement("article");
    article.id = bodyCell.id;
    article.className = "reader-clean-web";
    const heading = doc.createElement("h1");
    heading.id = headline.id;
    heading.append(...headline.childNodes);
    article.append(heading);
    if (metadata) {
      const text = metadata.textContent.replace(/\s+/g, " ").trim();
      const fields = /^作者：\s*(.*?)\s*文章发于：\s*(.*?)\s*点击数：.*?更新时间：\s*([0-9-]+)$/.exec(text);
      if (fields) {
        const line = doc.createElement("p");
        line.className = "reader-clean-web-byline";
        line.textContent = [fields[1], fields[2], `更新于 ${fields[3]}`].filter(Boolean).join(" · ");
        article.append(line);
      }
    }
    // Title and article nodes have already passed our existing URL sanitizer.
    // Ignore site typography classes and style sheets; retain authored inline
    // content, real tables, internal fragment IDs and the download unchanged.
    article.append(body);
    normalizeArticleImageTables(body);
    root.replaceChildren(article);
    return true;
  }

  /** @param {HTMLTableCellElement} photo @param {HTMLTableCellElement} caption */
  function isCaptionedPhoto(photo, caption) {
    return !!photo.querySelector("img[src]") && photo.querySelectorAll("img").length === 1 &&
      !photo.textContent.trim() && !!caption.textContent.trim() && !caption.querySelector("img,video,audio,pre,svg");
  }

  /** @param {HTMLTableElement} table */
  function articlePhotoCells(table) {
    // The common photo box is exactly a single image row plus a caption row.
    // Never flatten a data table, a nested table, or a fragment target.
    if (table.querySelector("table,th,caption,thead,tfoot,colgroup") || table.closest("table table") || table.rows.length !== 2) return null;
    const photoRow = /** @type {HTMLTableRowElement} */ (table.rows.item(0));
    const captionRow = /** @type {HTMLTableRowElement} */ (table.rows.item(1));
    if (photoRow.cells.length !== 1 || captionRow.cells.length !== 1) return null;
    const photo = /** @type {HTMLTableCellElement} */ (photoRow.cells.item(0));
    const caption = /** @type {HTMLTableCellElement} */ (captionRow.cells.item(0));
    if (!isCaptionedPhoto(photo, caption) ||
        [table, photoRow, captionRow, photo, caption].some(node => node.hasAttribute("id")) ||
        table.querySelector("tbody[id],a[name]")) return null;
    return { photo, caption };
  }

  /** @param {Element} body */
  function normalizeArticleImageTables(body) {
    for (const table of body.querySelectorAll("table")) {
      const cells = articlePhotoCells(table);
      if (!cells) continue;
      const { photo, caption } = cells;
      const figure = body.ownerDocument.createElement("figure");
      const label = body.ownerDocument.createElement("figcaption");
      label.append(...caption.childNodes);
      figure.append(...photo.childNodes, label);
      table.replaceWith(figure);
    }
  }


  /** @typedef {{post: Element, cell: HTMLElement, inner: HTMLElement, main: HTMLElement,
   * outer: HTMLElement, author: Element}} PhpwindPostLayout */
  /** @typedef {{layouts: PhpwindPostLayout[], shells: Set<Element>}} PhpwindThread */

  /** @param {DocumentFragment} root @returns {PhpwindThread | null} */
  function findPhpwindThread(root) {
    const posts = root.querySelectorAll(".tpc_content");
    if (posts.length < 2) return null;
    // Validate all posts before changing the DOM. These are two specific
    // nested layout tables, not a rule for the post's own content tables.
    /** @type {Set<Element>} */
    const shells = new Set();
    const layouts = [];
    for (const post of posts) {
      if (!post.matches("table > tbody > tr:only-child > td + td > table:only-child > tbody:only-child > tr:first-child > td:only-child > span.tpc_content"))
        return null;
      // The selector establishes the ancestor chain and single-cell rows.
      const cell = /** @type {HTMLElement} */ (post.parentElement);
      const row = /** @type {HTMLElement} */ (cell.parentElement);
      const group = /** @type {HTMLElement} */ (row.parentElement);
      const inner = /** @type {HTMLElement} */ (group.parentElement);
      const main = /** @type {HTMLElement} */ (inner.parentElement);
      const outerRow = /** @type {HTMLElement} */ (main.parentElement);
      const outerGroup = /** @type {HTMLElement} */ (outerRow.parentElement);
      const outer = /** @type {HTMLElement} */ (outerGroup.parentElement);
      const author = /** @type {Element} */ (outerRow.firstElementChild);
      // With two children, `td + td` also proves the first cell is a td.
      if (outerRow.childElementCount !== 2 ||
          group.childElementCount !== 3 || outer.childElementCount !== 1 ||
          outer.closest("table table") || shells.has(outer)) return null;
      shells.add(outer);
      layouts.push({ post, cell, inner, main, outer, author });
    }
    return { layouts, shells };
  }

  /** @param {PhpwindPostLayout} layout @param {number} index */
  function phpwindReplyLabel({ cell, post }, index) {
    const lead = cell.querySelector(":scope > .tpc_title")?.textContent.trim() ||
      post.firstChild?.textContent?.trim().split(/\s*\n\s*/)[0] || "";
    return `${index} 楼${lead ? ` · ${lead.slice(0, 84)}${lead.length > 84 ? "…" : ""}` : ""}`;
  }

  /** @param {HTMLElement} container @param {PhpwindPostLayout} layout */
  function appendPhpwindAnchorTargets(container, { post, cell, outer }) {
    // Keep links to pre-post named anchors and the table's own target,
    // leaving every node inside the actual post intact.
    const ids = descendantAnchorNames(post);
    for (const anchor of [outer, ...cell.querySelectorAll(":scope > [id], :scope > a[name]")]) {
      if (anchor === post) continue;
      const id = anchor.id || anchor.getAttribute("name");
      if (!id || ids.has(id)) continue;
      const target = container.ownerDocument.createElement("span");
      target.id = id;
      container.append(target);
      ids.add(id);
    }
  }

  /** @param {DocumentFragment} root @param {PhpwindThread} thread @param {string} archiveDigest */
  function buildPhpwindReadingThread(root, { layouts }, archiveDigest) {
    // findPhpwindThread returns at least two validated layouts.
    const first = /** @type {PhpwindPostLayout} */ (layouts[0]);
    const title = first.cell.querySelector(":scope > .tpc_title")?.textContent.trim();
    // Without a definite thread title, preserve the existing layout (e.g.
    // print views or fixtures whose surrounding context may be content).
    if (!title) return false;
    const doc = root.ownerDocument;
    const article = doc.createElement("article");
    article.className = "reader-clean-web";
    article.setAttribute("data-reader-reviewed-thread", archiveDigest);
    article.append(labeledElement(doc, "h1", title));
    for (const [i, layout] of layouts.entries()) {
      const container = doc.createElement(i ? "details" : "section");
      if (i) {
        container.className = "reader-clean-web-reply";
        container.append(labeledElement(doc, "summary", phpwindReplyLabel(layout, i)));
      }
      appendPhpwindAnchorTargets(container, layout);
      container.append(layout.post);
      article.append(container);
    }
    root.replaceChildren(article);
    return true;
  }

  /** @param {Element} element */
  function canHidePhpwindChrome(element) {
    // Never hide a possible fragment target, live link, or non-text content.
    const keepVisible = "[id],a[name],a[href],img,video,audio,svg,math,input,button,select,textarea,[tabindex]";
    return !element.matches(keepVisible) && !element.querySelector(keepVisible);
  }

  /** @param {Element} element @param {string} role */
  function markPhpwindRole(element, role) {
    element.setAttribute("data-reader-phpwind", role);
  }

  /** @param {HTMLElement} cell */
  function markPhpwindToolbar(cell) {
    const toolbar = ["查看作者资料", "发送短消息", "发送邮件", "推荐此帖", "引用回复这个帖子"];
    const lead = [...cell.children];
    if (!toolbar.every((label, index) => {
      const control = lead[index];
      return control?.matches("a:not([href])") && control.textContent.trim() === label && canHidePhpwindChrome(control);
    })) return;
    for (const control of lead.slice(0, toolbar.length)) markPhpwindRole(control, "inert");
    for (const next of lead.slice(toolbar.length, toolbar.length + 3)) {
      if (!next.matches("br,a:empty") || !canHidePhpwindChrome(next)) break;
      markPhpwindRole(next, "inert");
    }
  }

  const phpwindNavigation = ["控制面板", "短消息", "搜索", "会员", "帮助", "社区", "首页", "无图版"];

  /** @param {Element} container @param {Element[]} links */
  function isPhpwindNavigationMenu(container, links) {
    // Suppress the navigation box only if its entire text is this inactive
    // menu, and leave adjacent topic information and real navigation alone.
    const labels = links.map(link => link.textContent.trim()).filter(Boolean);
    return labels.length === phpwindNavigation.length && labels.every((label, index) => label === phpwindNavigation[index]) &&
      container.textContent.replace(/[\s|]/g, "") === phpwindNavigation.join("") && canHidePhpwindChrome(container);
  }

  /** @param {DocumentFragment} root @param {Set<Element>} shells */
  function markPhpwindNavigation(root, shells) {
    for (const container of root.children) {
      if (container.querySelector('[data-reader-phpwind="shell"]') || shells.has(container)) break;
      if (!container.matches("div") || !container.querySelector(":scope > table")) continue;
      const links = [...container.querySelectorAll("a:not([href])")];
      if (isPhpwindNavigationMenu(container, links)) markPhpwindRole(container, "inert");
      for (const link of links) {
        if (link.textContent.trim() === "加为IE收藏" && canHidePhpwindChrome(link)) markPhpwindRole(link, "inert");
      }
    }
  }

  /** @param {DocumentFragment} root @param {PhpwindThread} thread */
  function reflowPhpwindArchive(root, { layouts, shells }) {
    for (const { post, cell, inner, main, outer, author } of layouts) {
      markPhpwindRole(outer, "shell");
      markPhpwindRole(main, "main");
      markPhpwindRole(inner, "inner");
      markPhpwindRole(post, "post");
      markPhpwindRole(author, canHidePhpwindChrome(author) ? "profile" : "profile-in-place");
      markPhpwindToolbar(cell);
    }
    markPhpwindNavigation(root, shells);
  }

  /** @param {string} text @returns {Element | null} */
  function buildDiscourseDocument(text) {
    // The class may be case-insensitive in quirks mode or contain numeric
    // character references. Let the HTML parser decide either case.
    if (!/post-stream/i.test(text) && !text.includes("&#")) return null;
    try {
      const source = new DOMParser().parseFromString(text, "text/html");
      if (!source.querySelector(".post-stream")) return null;
      const posts = [...source.querySelectorAll(readerContext.DISCOURSE_POST_SELECTOR)];
      if (!posts.length) return null;
      const article = source.createElement("article");
      article.className = "reader-forum-document";
      const titleNode = source.querySelector(readerContext.DISCOURSE_TITLE_SELECTOR);
      const title = titleNode?.textContent.trim();
      if (title) {
        const heading = source.createElement("h1");
        heading.textContent = title;
        article.appendChild(heading);
      }
      posts.forEach((post) => {
        const section = source.createElement("section");
        section.className = "reader-forum-post";
        section.append(...Array.from(post.childNodes));
        article.appendChild(section);
      });
      return article;
    } catch (_) {
      return null;
    }
  }

  /** @param {string} text @param {boolean} [archiveView] @param {string} [reviewedView] @param {string} [archiveDigest] */
  function prepareHtmlDocument(text, archiveView = false, reviewedView = "", archiveDigest = "") {
    const discussion = buildDiscourseDocument(text);
    const discourse = !archiveView && discussion;
    // The sanitizer returns body content; check the actual title before it is
    // discarded, but recognize and annotate only the sanitized DOM.
    const phpwind = !discussion && /tpc_content/i.test(text) && /phpwind\.net/i.test(text) &&
      /\bpowered\s+by\s+phpwind\.net\s*$/i.test(new DOMParser().parseFromString(text, "text/html").title);
    const viewResult = { tieba: false };
    /** @type {string} */
    let html;
    /** @type {string[]} */
    let lazyImages = [];
    if (discourse) {
      const prepared = sanitizeOfflineElement(/** @type {Element} */ (discussion), phpwind, "", archiveDigest, viewResult);
      html = prepared.html;
      lazyImages = prepared.lazyImages;
    } else {
      html = sanitizeOfflineHtml(text, phpwind, discussion ? "" : reviewedView, archiveDigest, viewResult);
    }
    return {
      html,
      lazyImages,
      discourse: !!discourse,
      discourseArchive: !!discussion,
      tieba: viewResult.tieba,
      spreadsheet: !discussion && html.includes("reader-spreadsheet-sheet")
    };
  }

  /** @param {import('../../../typings/reader-html-format-strict').HtmlDocumentData} documentData */
  function buildHtmlFrameSource(documentData) {
    // A CSP <meta> only applies as a <head> child, so it must precede any body
    // content; the remaining frame styles keep their later cascade position.
    const frameStyle = readerContext.HTML_FRAME_STYLE;
    const policyEnd = frameStyle.startsWith('<meta http-equiv="Content-Security-Policy"') ? frameStyle.indexOf(">") + 1 : 0;
    return frameStyle.slice(0, policyEnd) + documentData.html +
      (documentData.discourse ? readerContext.DISCOURSE_HTML_STYLE : "") +
      (documentData.spreadsheet ? frameStyle.slice(policyEnd) + readerContext.SPREADSHEET_HTML_STYLE : HTML_PROSE_STYLE);
  }

  /** @param {Document} doc */
  async function waitForSpreadsheetImages(doc) {
    await readerContext.settleReaderImages(doc, 30000);
  }

  // These are archive layout tables, not data grids. Ordinary tables still scroll.
  const bb515LayoutStyle = `<style>div[data-reader-table-scroll]>.reader-ebook-table-scroll>table[width="530"]{width:100%;max-width:530px}</style>`;
  const bb515LayoutSha256 = "394cd4d8287b45c3a6d77c418af749b02654241a18d9977f5d34ef2930764b39";
  // Exact old Reader bytes, not a file title or archive template class.
  const reviewedHtmlViews = new Map([
    ["c5c214029407e94ccb2ecb4047285077ac01e5b39ef2ad65ef724724136e4749", "article"],
    ["9ddff06d033c44900801a44937334194a4500103816aafda52b837f9f71765d9", "thread"],
    ["41114af695f939fe98eaa18e09db29cb61fc55eb816e0e688515781a903c55be", "tieba"]
  ]);

  /** @param {URL} url @param {boolean} forum @param {boolean} archive @param {boolean} reading */
  function installHtmlViewLink(url, forum, archive, reading) {
    const archiveNext = forum ? !archive : reading;
    if (archiveNext === forum) url.searchParams.set("view", forum ? "archive" : "reading");
    else url.searchParams.delete("view");
    const link = document.createElement("a");
    link.className = "text-action";
    link.textContent = archiveNext ? "存档视图" : forum ? "纯帖子" : "纯阅读";
    link.href = url.href;
    link.addEventListener("click", event => {
      if (event.button || modifiedClick(event)) return;
      event.preventDefault();
      readerContext.navigateReader(link.href);
    });
    document.querySelector("#history-panel > header")?.append(link);
    readerContext.trackReaderResource(() => { link.remove(); });
  }

  /** @param {string} text @param {string} reviewedView @param {string} archiveDigest @param {URL} openUrl @param {string | null} view */
  function prepareSelectedHtmlView(text, reviewedView, archiveDigest, openUrl, view) {
    const reading = view === "reading";
    const archiveView = view === "archive";
    const tieba = reviewedView === "tieba";
    const documentData = prepareHtmlDocument(text, archiveView,
      tieba ? (archiveView ? "" : "tieba") : reading ? reviewedView : "", archiveDigest);
    if (documentData.discourseArchive || documentData.tieba || reviewedView)
      installHtmlViewLink(openUrl, documentData.discourseArchive || tieba, archiveView, reading);
    return documentData;
  }

  /** @param {boolean} spreadsheet */
  function createHtmlFrame(spreadsheet) {
    const frame = document.createElement("iframe");
    readerContext.htmlFrame = frame;
    frame.className = "html-frame";
    readerContext.content.classList.toggle("reader-content--spreadsheet", spreadsheet);
    if (spreadsheet) {
      frame.classList.add("spreadsheet-html-frame");
      frame.style.colorScheme = "only light";
    }
    frame.title = `${readerContext.documentState.title} 正文`;
    frame.setAttribute("sandbox", "allow-same-origin");
    frame.setAttribute("referrerpolicy", "no-referrer");
    return frame;
  }

  /** @param {HTMLIFrameElement} frame @param {Document} doc */
  function bindHtmlFrameNavigation(frame, doc) {
    /** @type {Window} */ (frame.contentWindow).addEventListener("scroll", readerContext.handleReaderPositionChange, {
      passive: true
    });
    doc.addEventListener("keydown", readerContext.handleReaderKeydown);
    /** @param {Event} event */
    const replyToggle = (event) => {
      const target = /** @type {Element | null} */ (event.target);
      if (target?.matches("details.reader-clean-web-reply")) readerContext.handleReaderPositionChange(event);
    };
    doc.addEventListener("toggle", replyToggle, true);
    /** @param {MouseEvent} event */
    const jump = (event) => {
      const href = clickedLink(event)?.getAttribute("href")?.trim() || "";
      if (event.defaultPrevented) return;
      if (isLocalFragment(href)) jumpWithoutHistory(doc, href, event);
      else if (event.type === "click" && event.isTrusted &&
          (/** @type {Element | null} */ (event.target))?.closest?.("details.reader-clean-web-reply > summary"))
        readerContext.beginReaderNavigation(event);
    };
    doc.addEventListener("click", jump);
    doc.addEventListener("auxclick", jump);
    doc.addEventListener("click", readerContext.handleReaderOutsideClick);
    readerContext.trackReaderResource(() => {
      doc.removeEventListener("click", jump);
      doc.removeEventListener("toggle", replyToggle, true);
      doc.removeEventListener("auxclick", jump);
      doc.removeEventListener("click", readerContext.handleReaderOutsideClick);
    });
    readerContext.installReaderTapSelectionClear(doc.body, doc);
    // Input in the srcdoc does not bubble into the Reader viewport.
    bindReaderScrollIntent(doc.documentElement, event => readerContext.beginReaderNavigation(event));
  }

  /** @param {Document} doc @param {string[]} lazyImages */
  function restoreLazyImages(doc, lazyImages) {
    for (const image of doc.querySelectorAll("img[data-reader-lazy-image]")) {
      const index = Number(image.getAttribute("data-reader-lazy-image"));
      const source = Number.isInteger(index) ? lazyImages[index] : "";
      if (source) image.setAttribute("src", source);
      image.removeAttribute("data-reader-lazy-image");
    }
  }

  /** @param {HTMLIFrameElement} frame @param {Document} doc @param {boolean} spreadsheet @param {string[]} [lazyImages] */
  function initializeHtmlFrameDocument(frame, doc, spreadsheet, lazyImages = []) {
    if (!spreadsheet) {
      doc.documentElement.dataset.readerTheme = document.documentElement.dataset.theme || "dark";
      wrapEbookTables(doc.body);
      normalizeHtmlIndent(doc);
    }
    restoreLazyImages(doc, lazyImages);
    readerContext.repairHtmlContrast(frame);
    doc.documentElement.style.zoom = String(readerContext.documentState.zoom);
    bindHtmlFrameNavigation(frame, doc);
    readerContext.setToc(readerContext.headingTocEntries(doc));
  }

  /** @param {HTMLIFrameElement} frame @param {boolean} spreadsheet @param {string[]} [lazyImages] @returns {Promise<void>} */
  function waitForHtmlFrame(frame, spreadsheet, lazyImages = []) {
    return new Promise((resolve, reject) => {
      let untrack = () => {}, frameTimer = 0, deadline = 0, started = false;
      const cleanup = () => {
        clearTimeout(frameTimer);
        clearTimeout(deadline);
        frame.removeEventListener("load", loaded);
        untrack();
      };
      const loaded = async () => {
        if (started) return;
        const doc = /** @type {Document} */ (frame.contentDocument);
        if (doc.URL !== "about:srcdoc" || doc.readyState === "loading") return;
        started = true;
        cleanup();
        try {
          readerContext.assertReaderActive();
          initializeHtmlFrameDocument(frame, doc, spreadsheet, lazyImages);
          if (spreadsheet) {
            // The sanitized cells are already readable. Let them take the
            // loading indicator's space before charts have finished decoding.
            // The full startup/restore path still waits for stable geometry.
            readerContext.markReaderContentReady();
            await waitForSpreadsheetImages(doc);
          }
          readerContext.assertReaderActive();
          resolve();
        } catch (error) {
          reject(error);
        }
      };
      untrack = readerContext.trackReaderResource(() => {
        cleanup();
        reject(readerContext.readerAbortError());
      });
      const poll = () => {
        try {
          /** @type {Document} */ (frame.contentDocument).body.firstElementChild && readerContext.markReaderContentReady();
        } catch (_) {}
        loaded();
        if (!started) frameTimer = setTimeout(poll, 16);
      };
      frameTimer = setTimeout(poll, 0);
      deadline = setTimeout(() => { cleanup(); reject(new Error("HTML document initialization timeout")); }, 20000);
      frame.addEventListener("load", loaded);
    });
  }

  /** @param {import('../../../typings/reader-html-format-strict').PreparedHtml} prepared */
  async function renderHtml(prepared) {
    const bytes = await readerContext.readPreparedBytes(prepared.response, prepared.engine);
    const text = new TextDecoder(detectHtmlEncoding(bytes, readerContext.documentState.title)).decode(bytes);
    readerContext.assertReaderActive();
    const openUrl = new URL(location.href);
    const view = openUrl.searchParams.get("view");
    let reviewedView = "", archiveDigest = "";
    if (globalThis.crypto?.subtle) {
      archiveDigest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(bytes))),
        value => value.toString(16).padStart(2, "0")).join("");
      reviewedView = reviewedHtmlViews.get(archiveDigest) ?? "";
      readerContext.assertReaderActive();
    }
    const documentData = prepareSelectedHtmlView(text, reviewedView, archiveDigest, openUrl, view);
    const frame = createHtmlFrame(documentData.spreadsheet);
    const frameLoaded = waitForHtmlFrame(frame, documentData.spreadsheet, documentData.lazyImages);
    frame.srcdoc = buildHtmlFrameSource(documentData);
    readerContext.content.appendChild(frame);
    await frameLoaded;
    readerContext.markReaderContentReady();
    readerContext.status.textContent = documentData.spreadsheet ? "表格" : "HTML";
  }

  /** @param {Node} node */
  function previousVisibleSibling(node) {
    let previous = node.previousSibling;
    while (previous && (previous.nodeType === Node.COMMENT_NODE ||
        (previous.nodeType === Node.TEXT_NODE && !(/** @type {Text} */ (previous)).data.trim()))) {
      previous = previous.previousSibling;
    }
    return previous;
  }

  const htmlLineBlock = /^(?:body|p|div|section|article|li|blockquote|h[1-6])$/;

  /** @param {Node} node */
  function startsHtmlLine(node) {
    // Ascend through wrappers only while at their first visible child.
    for (let child = node; child.parentElement; child = child.parentElement) {
      const previous = previousVisibleSibling(child);
      if (previous) return previous.nodeName === "BR";
      if (htmlLineBlock.test(child.parentElement.localName)) return true;
    }
    return false;
  }

  /** @param {Document} doc */
  function normalizeHtmlIndent(doc) {
    // Legacy exports use literal full-width spaces to indent lines after BR.
    // Never touch runs in the middle of prose, preformatted code, or tables.
    if (!doc.body.textContent.includes("\u3000")) return;
    const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      // SHOW_TEXT under an element only yields Text nodes with a parent.
      const node = /** @type {Text} */ (walker.currentNode);
      const parent = /** @type {HTMLElement} */ (node.parentElement);
      const value = node.data;
      const indent = /^[\t\r\n ]*(?:\u3000[ \t]*){3,}(?=\S)/.exec(value);
      if (!indent || parent.closest("pre,code,kbd,samp,table,style,textarea")) continue;
      if (startsHtmlLine(node)) node.data = "\u3000\u3000" + value.slice(indent[0].length);
    }
  }

  /** @param {HTMLMetaElement} meta */
  function htmlMetaEncodingLabel(meta) {
    if (meta.namespaceURI !== "http://www.w3.org/1999/xhtml") return null;
    const charset = meta.getAttribute("charset");
    if (charset) return charset;
    if (String(meta.getAttribute("http-equiv")).trim().toLowerCase() !== "content-type") return null;
    return /(?:^|;)\s*charset\s*=\s*["']?\s*([a-z0-9._:-]+)/i.exec(String(meta.getAttribute("content")))?.[1];
  }

  /** @param {Uint8Array} bytes */
  function htmlMetaEncoding(bytes) {
    const probe = String.fromCharCode(...bytes.subarray(0, 8192));
    if (!/<meta\b/i.test(probe)) return null;
    // Parse only the bounded probe in inert template contents. Comments,
    // ordinary attributes and raw script/style text are not declarations.
    const template = document.createElement("template");
    template.innerHTML = probe;
    for (const meta of template.content.querySelectorAll("meta")) {
      const declared = htmlMetaEncodingLabel(meta);
      if (!declared) continue;
      const value = declared.trim().toLowerCase();
      try {
        return new TextDecoder(/^(?:gb2312|gb-2312|gbk|x-gbk)$/.test(value) ? "gb18030" : value).encoding;
      } catch (_) {}
    }
    return null;
  }

  /** @param {Uint8Array} bytes @param {string} [hint] */
  function detectHtmlEncoding(bytes, hint = "") {
    if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return "utf-8";
    if (bytes[0] === 0xff && bytes[1] === 0xfe) return "utf-16le";
    if (bytes[0] === 0xfe && bytes[1] === 0xff) return "utf-16be";
    return htmlMetaEncoding(bytes) ?? readerContext.detectTextEncoding(bytes, hint);
  }

  // Neutral prose tags whose computed color/background follow inheritance or
  // the fixed prose link palette unless an inline style or matching author
  // rule overrides them. Prose link colors keep >= 3:1 contrast on all palettes.
  const CONTRAST_NEUTRAL_TAGS = new Set(
    "a,p,div,span,b,strong,i,em,u,s,small,big,sub,sup,blockquote,pre,code,kbd,samp,var,cite,q,abbr,time,h1,h2,h3,h4,h5,h6,ul,ol,li,dl,dt,dd,section,article,main,header,footer,nav,aside,figure,figcaption,details,summary,address,center,ruby,rp,rt,bdi,bdo,data,del,ins,br,wbr,style,script,noscript,template,title".split(",")
  );
  const AUTHOR_CONTRAST_STYLE = /@import|@property|\/\*|\\|^(?:https?:|blob:|data:)|(?:^|[;{])\s*(?:color|background|all|animation|--)/i;
  // Inline declarations that can change computed color/background, text fill,
  // blending or animation. Escapes and custom properties fall back to the
  // computed-style path; harmless layout declarations skip it safely.
  const CONTRAST_INLINE_STYLE = /color|background|filter|opacity|(?:^|[;\s])all\s*:|--|\/\*|\\|animation|transition|will-change|text-fill|text-stroke|blend/i;
  const PROSE_PALETTES = [
    [[247, 243, 235, 1], [32, 33, 36, 1]],
    [[255, 255, 255, 1], [17, 17, 17, 1]],
    [[32, 34, 36, 1], [231, 233, 235, 1]],
    [[16, 18, 20, 1], [255, 255, 255, 1]]
  ];

  /** @param {Document} doc @returns {boolean} */
  function authorStylesConflict(doc) {
    // Every sheet except the final Reader prose stylesheet is authored. Inline
    // stylesheets without color/background/custom property declarations cannot
    // override the neutral prose palette; comments/escapes or linked sheets fall back.
    for (const sheet of [...doc.styleSheets].slice(0, -1)) {
      const node = /** @type {Element} */ (sheet.ownerNode);
      if (node?.localName !== "style" || AUTHOR_CONTRAST_STYLE.test(String(node.textContent))) return true;
    }
    return false;
  }

  /** @param {Document} doc */
  function neutralProseText(doc) {
    for (const element of contrastTextElements(doc)) {
      if (element === doc.body) return false;
      for (let /** @type {HTMLElement} */ node = element; node !== doc.body;
        node = /** @type {HTMLElement} */ (node.parentElement)) {
        if (!CONTRAST_NEUTRAL_TAGS.has(node.localName)) return false;
      }
    }
    return true;
  }

  /** @param {Document} doc @param {Window} frameWindow */
  function simpleProseContrast(doc, frameWindow) {
    const sheets = doc.styleSheets, last = /** @type {CSSStyleSheet} */ (sheets[sheets.length - 1]);
    // Ordinary offline HTML ends with the known Reader prose stylesheet, which
    // gives neutral prose accessible theme colors; authored rules or inline
    // color declarations still take the computed-style repair path.
    if ([
      /** @type {Element} */ (last.ownerNode).textContent !== HTML_PROSE_STYLE.slice(7, -8),
      frameWindow.matchMedia("(forced-colors: active)").matches,
      !!doc.querySelector("[bgcolor],[color],[background]"),
      [...doc.querySelectorAll("[style]")].some(element =>
        CONTRAST_INLINE_STYLE.test(String(element.getAttribute("style"))))
    ].includes(true)) return false;
    if (authorStylesConflict(doc)) return false;
    const palette = /** @type {[Rgba, Rgba]} */ (PROSE_PALETTES[
      Number(doc.documentElement.dataset.readerTheme === "dark") +
      2 * Number(frameWindow.matchMedia("(prefers-contrast: more)").matches)
    ]);
    const paper = palette[0], ink = palette[1];
    const light = luminance(paper), foreground = luminance(ink);
    if ((Math.max(light, foreground) + 0.05) / (Math.min(light, foreground) + 0.05) < 3) return false;
    return neutralProseText(doc);
  }

  /** @typedef {Map<HTMLElement, [string, string, string]>} ContrastEdits */
  /** @type {WeakMap<Document, ContrastEdits>} */
  const contrastEdits = new WeakMap();

  /** @param {Document} doc */
  function resetContrastEdits(doc) {
    // Undo only the preceding pass's edits, then recompute against the new paper.
    const previous = contrastEdits.get(doc);
    if (previous) for (const [element, [value, priority, replacement]] of previous) {
      if (element.style.color === replacement && element.style.getPropertyPriority("color") === "important")
        element.style.setProperty("color", value, priority);
    }
    /** @type {ContrastEdits} */
    const repaired = new Map();
    contrastEdits.set(doc, repaired);
    return repaired;
  }

  /** @typedef {[number, number, number, number]} Rgba */
  /** @typedef {{light: number, alpha: number, rgb: Rgba}} ColorMetrics */

  /** @param {string} value @returns {Rgba | null} */
  function parseColor(value) {
    // Computed colors can be keywords; only strings with RGB channels
    // reach the conversion. An omitted alpha channel is fully opaque.
    const parts = String(value).match(/[\d.]+/g);
    if (!parts?.[2]) return null;
    return [Number(parts[0]), Number(parts[1]), Number(parts[2]), Number(parts[3] ?? 1)];
  }

  /** @param {number} value */
  function linearChannel(value) {
    const normalized = value / 255;
    return normalized <= 0.04045 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4;
  }

  /** @param {Rgba} color */
  function luminance([red, green, blue]) {
    return linearChannel(red) * 0.2126 + linearChannel(green) * 0.7152 + linearChannel(blue) * 0.0722;
  }

  /** @param {Window} frameWindow */
  function createContrastLookup(frameWindow) {
    // Repeated computed color strings (e.g. inherited prose colors) have the
    // same metrics even after a repair changes which strings CSS returns.
    /** @type {Map<string, ColorMetrics | null>} */
    const colors = new Map();
    /** @param {string} value */
    const colorMetrics = (value) => {
      const cached = colors.get(value);
      if (cached !== undefined) return cached;
      const color = parseColor(value);
      const metrics = color && { light: luminance(color), alpha: color[3], rgb: color };
      if (colors.size < 128) colors.set(value, metrics);
      return metrics;
    };
    /** @type {Map<Element, {rgb: Rgba, light: number}>} */
    const backgrounds = new Map();
    /** @param {HTMLElement} element @param {CSSStyleDeclaration} style */
    const background = (element, style) => {
      const pending = [];
      /** @type {{rgb: Rgba, light: number}} */
      let resolved = { rgb: [255, 255, 255, 1], light: 1 };
      for (let current = /** @type {HTMLElement | null} */ (element); current; current = current.parentElement) {
        const cached = backgrounds.get(current);
        if (cached !== undefined) {
          resolved = cached;
          break;
        }
        const color = colorMetrics((current === element ? style :
          frameWindow.getComputedStyle(current)).backgroundColor);
        if (color?.alpha === 1) {
          resolved = color;
          backgrounds.set(current, resolved);
          break;
        }
        pending.push({ current, color });
      }
      for (let entry = pending.pop(); entry; entry = pending.pop()) {
        const { current, color } = entry;
        if (color && color.alpha > 0) {
          const { alpha, rgb: [r, g, b] } = color;
          const [br, bg, bb] = resolved.rgb;
          /** @type {Rgba} */
          const rgb = [r * alpha + br * (1 - alpha), g * alpha + bg * (1 - alpha), b * alpha + bb * (1 - alpha), 1];
          resolved = { rgb, light: luminance(rgb) };
        }
        backgrounds.set(current, resolved);
      }
      return resolved.light;
    };
    return { colorMetrics, background, clearBackgrounds: () => backgrounds.clear() };
  }

  /** @param {Document} doc */
  function contrastTextElements(doc) {
    const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
    /** @type {Set<HTMLElement>} */
    const elements = new Set();
    while (walker.nextNode() && elements.size < 10000) {
      const node = /** @type {Text} */ (walker.currentNode);
      if (node.data.trim()) elements.add(/** @type {HTMLElement} */ (node.parentElement));
    }
    return elements;
  }

  /** @param {HTMLIFrameElement} frame */
  function repairHtmlContrast(frame) {
    const doc = frame.contentDocument;
    const frameWindow = frame.contentWindow;
    if (!doc?.body || !frameWindow) return;
    const repaired = resetContrastEdits(doc);
    if (simpleProseContrast(doc, frameWindow)) return;
    const { colorMetrics, background, clearBackgrounds } = createContrastLookup(frameWindow);
    for (const element of contrastTextElements(doc)) {
      const style = frameWindow.getComputedStyle(element);
      const foreground = colorMetrics(style.color);
      const dark = background(element, style);
      if (!foreground || foreground.alpha === 0) continue;
      const light = foreground.light;
      const contrast = (Math.max(light, dark) + 0.05) / (Math.min(light, dark) + 0.05);
      if (contrast < 3) {
        const color = element.style.color, priority = element.style.getPropertyPriority("color");
        element.style.setProperty("color", dark > 0.45 ? "#111" : "#f5f5f5", "important");
        repaired.set(element, [color, priority, element.style.color]);
        // Inherited color and currentColor backgrounds can change after a repair.
        clearBackgrounds();
      }
    }
  }

  return {
    sanitizeCssReferences,
    parseChapterDocument,
    renderMarkdownDocument,
    renderHtml,
    repairHtmlContrast
  };
}
