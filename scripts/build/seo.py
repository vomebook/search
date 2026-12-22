"""Deterministic metadata catalog for every record and directory on Pages."""
from __future__ import annotations

import argparse
from collections import Counter, defaultdict
from collections.abc import Callable, Mapping
import gzip
import hashlib
from functools import lru_cache
from html import escape
import json
from pathlib import Path
import re
from typing import NamedTuple, NotRequired, TypedDict, cast
from urllib.parse import quote, urlencode, urlsplit


class CatalogRecord(TypedDict):
    Repo: str
    File: str
    Extension: str
    Folder: list[str]
    Size: object
    Storage: NotRequired[str]


class CatalogResult(TypedDict):
    files: dict[str, str]
    manifest: dict[str, object]


class CatalogEntry(NamedTuple):
    record: CatalogRecord
    repo: str
    path: str
    identifier: str
    source: str


PAGES = "https://vomebook.github.io/search/"
BRAND = "马列之声"
SITE_TITLE = f"{BRAND}ebook"
DESCRIPTION = f"检索 {BRAND} 公开资料的文件名、路径和格式，浏览完整文库目录，在线阅读或下载原始文件。"
RESERVED_ROUTES = frozenset({"catalog", "book", "folders", "static", "data", "api", "icons"})
SITEMAP_LIMIT = 45000
FOLDER_PAGE_SIZE = 500
SITE_PATH = urlsplit(PAGES).path
CATALOG_CSS_PATH = "catalog/catalog.css"
FolderKey = tuple[str, tuple[str, ...]]
Anchor = Callable[[str, str], str]
Subtree = Mapping[FolderKey, int]
DISCLAIMER = ("本页仅整理公开文件元数据，不代表已核实作者、出版或 OCR 准确性。"
              "如资料信息或来源有误，请通过原始仓库反馈。")
CATALOG_CSS = """body{font:16px/1.6 system-ui,sans-serif;margin:0;background:#fafafa;color:#222}
main{max-width:900px;margin:auto;padding:20px 16px}a{color:#15b}nav{margin:16px 0}
li{margin:6px 0}dl{display:grid;grid-template-columns:5em 1fr;gap:6px}dd{margin:0;overflow-wrap:anywhere}
.muted{color:#666}.crumbs{overflow-wrap:anywhere}
@media(prefers-color-scheme:dark){body{background:#181a1d;color:#ddd}a{color:#9cf}}
"""


def json_script(value: object) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")).replace("<", "\\u003c").replace("\u2028", "\\u2028").replace("\u2029", "\\u2029")


def display_repo(repo: str) -> str:
    return BRAND + "/" + repo.split("/")[-1]


def metadata(title: str, description: str, url: str, *, compact: bool = False) -> str:
    values = [f"<title>{escape(title)}</title>",
              f'<meta name="description" content="{escape(description, quote=True)}">',
              f'<link rel="canonical" href="{escape(url, quote=True)}">']
    if compact:
        return "".join(values)
    image = PAGES + "icons/icon-512.png"
    for key, value in [("og:type", "website"), ("og:site_name", SITE_TITLE),
                       ("og:title", title), ("og:description", description), ("og:url", url),
                       ("og:image", image), ("og:image:alt", f"{BRAND} 文库"), ("og:locale", "zh_CN")]:
        values.append(f'<meta property="{key}" content="{escape(value, quote=True)}">')
    for key, value in [("twitter:card", "summary"), ("twitter:title", title),
                       ("twitter:description", description), ("twitter:image", image),
                       ("twitter:image:alt", f"{BRAND} 文库")]:
        values.append(f'<meta name="{key}" content="{escape(value, quote=True)}">')
    return "".join(values)


def _catalog_tables(payload: object) -> tuple[list[object], list[object], list[object]]:
    if not isinstance(payload, dict) or cast(dict[str, object], payload).get("v") != 2:
        raise ValueError("SEO requires the current compact-v2 corpus")
    payload = cast(dict[str, object], payload)
    tables = tuple(payload.get(key) for key in ("rp", "fd", "rc"))
    if not all(isinstance(table, list) for table in tables):
        raise ValueError("Invalid compact tables")
    repos, folders, rows = cast(tuple[list[object], list[object], list[object]], tables)
    return repos, folders, rows


def _catalog_row_reference(raw_row: object, repos: list[object], folders: list[object]) -> list[object]:
    if not isinstance(raw_row, list):
        raise ValueError("Invalid compact record reference")
    row = cast(list[object], raw_row)
    if (len(row) not in (6, 7) or type(row[0]) is not int
            or not 0 <= row[0] < len(repos) or type(row[3]) is not int or not 0 <= row[3] < len(folders)):
        raise ValueError("Invalid compact record reference")
    return row


def _valid_storage_path(value: object) -> bool:
    return (isinstance(value, str) and bool(value) and not value.startswith("/")
            and "\\" not in value and "\x00" not in value
            and all(part not in {"", ".", ".."} for part in value.split("/")))


def _catalog_record(row: list[object], repos: list[object], folders: list[object]) -> CatalogRecord:
    repo_index = cast(int, row[0])
    folder_index = cast(int, row[3])
    repo, filename, extension, folder = repos[repo_index], row[1], row[2], folders[folder_index]
    if (not isinstance(repo, str) or not re.fullmatch(r"VoiceOfML/[A-Za-z0-9._-]+", repo)
            or not isinstance(filename, str) or not isinstance(extension, str)
            or not isinstance(folder, list)
            or not all(isinstance(part, str) for part in cast(list[object], folder))):
        raise ValueError("Invalid compact record fields")
    record: CatalogRecord = {"Repo": repo, "File": filename, "Extension": extension,
                             "Folder": cast(list[str], folder), "Size": row[4]}
    if len(row) == 7:
        storage = row[6]
        if not _valid_storage_path(storage):
            raise ValueError("Invalid compact record storage path")
        record["Storage"] = cast(str, storage)
    return record


def decode_corpus(payload: object) -> list[CatalogRecord]:
    repos, folders, rows = _catalog_tables(payload)
    return [_catalog_record(_catalog_row_reference(raw, repos, folders), repos, folders) for raw in rows]


def display_path(record: CatalogRecord) -> str:
    name = record["File"] + ("." + record["Extension"] if record["Extension"] else "")
    path = "/".join([*record["Folder"], name])
    if "\x00" in path or "\\" in path or any(part in (".", "..") for part in path.split("/")):
        raise ValueError("Unsafe source path")
    return path


def relative_path(record: CatalogRecord) -> str:
    storage = record.get("Storage")
    if isinstance(storage, str) and storage:
        if not _valid_storage_path(storage):
            raise ValueError("Unsafe source path")
        return storage
    return display_path(record)


def _source_url_for(repo: str, path: str, action: str = "resolve") -> str:
    return f'https://huggingface.co/datasets/{repo}/{action}/main/{quote(path, safe="/")}'


_IRI_PATH_SAFE = frozenset(
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"
    "-._~!$'()*+,;=:@/"
)


def _iri_quote_path(path: str) -> str:
    """Keep Unicode path text readable; quote only ASCII characters unsafe in an IRI."""
    parts: list[str] = []
    for char in path:
        if char in _IRI_PATH_SAFE:
            parts.append(char)
        elif ord(char) < 128 or ord(char) < 160:
            parts.extend(f'%{byte:02X}' for byte in char.encode('utf-8'))
        else:
            parts.append(char)
    return ''.join(parts)


def _iri_source_url_for(repo: str, path: str, action: str = "resolve") -> str:
    return f'https://huggingface.co/datasets/{repo}/{action}/main/{_iri_quote_path(path)}'


def source_url(record: CatalogRecord, action: str = "resolve") -> str:
    return _source_url_for(record["Repo"], relative_path(record), action)


def _fnv1a(value: int, data: bytes) -> int:
    for byte in data:
        value = ((value ^ byte) * 1099511628211) & ((1 << 64) - 1)
    return value


# FNV-1a is streaming, so the shared URL directory prefix state can be reused.
_PREFIX_STATES: dict[str, int] = {}


def _source_digest(url: str) -> str:
    head, slash, tail = url.rpartition("/")
    prefix = head + slash
    value = _PREFIX_STATES.get(prefix)
    if value is None:
        value = _fnv1a(1469598103934665603, prefix.encode("utf-8"))
        _PREFIX_STATES[prefix] = value
    value = _fnv1a(value, tail.encode("utf-8"))
    digits = "0123456789abcdefghijklmnopqrstuvwxyz"
    result = ""
    while value:
        value, digit = divmod(value, 36)
        result = digits[digit] + result
    return result.rjust(13, "0")


def source_id(record: CatalogRecord) -> str:
    return _source_digest(source_url(record))


def _entry_fields(record: CatalogRecord) -> tuple[str, str, str, str]:
    repo = record["Repo"]
    path = relative_path(record)
    canonical = _source_url_for(repo, path)
    source = _iri_source_url_for(repo, path)
    return repo, path, _source_digest(canonical), source


def _index_entries(records: list[CatalogRecord]) -> list[CatalogEntry]:
    seen: dict[tuple[str, str], CatalogEntry] = {}
    ids: dict[str, str] = {}
    for record in records:
        short = record["Repo"].split("/")[-1]
        if short.lower() in RESERVED_ROUTES:
            raise ValueError("Repository conflicts with reserved route")
        repo, path, identifier, source = _entry_fields(record)
        key = (repo, path)
        previous = seen.get(key)
        if previous is not None:
            if any(previous.record.get(field) != record.get(field)
                   for field in ("File", "Extension", "Folder", "Size", "Storage")):
                raise ValueError("Conflicting source identity")
            continue
        if identifier in ids:
            raise ValueError("SEO source-ID collision")
        ids[identifier] = path
        seen[key] = CatalogEntry(record, repo, path, identifier, source)
    return sorted(seen.values(), key=lambda entry: (entry.repo, entry.path))


@lru_cache(maxsize=None)
def _folder_id(repo: str, folder: tuple[str, ...]) -> str:
    return hashlib.sha256((repo + "\0" + "/".join(folder)).encode()).hexdigest()[:16]


def _folder_route(folder: tuple[str, ...], repo: str) -> str:
    return "catalog/folders/" + _folder_id(repo, folder) + "/"


def _folder_index(entries: list[CatalogEntry]) -> tuple[
        defaultdict[FolderKey, list[CatalogEntry]], defaultdict[FolderKey, set[str]],
        set[FolderKey], dict[FolderKey, int]]:
    folders: defaultdict[FolderKey, list[CatalogEntry]] = defaultdict(list)
    children: defaultdict[FolderKey, set[str]] = defaultdict(set)
    dirs: set[FolderKey] = set()
    for entry in entries:
        repo = entry.repo
        folder = tuple(entry.record["Folder"])
        folders[(repo, folder)].append(entry)
        for depth in range(len(folder) + 1):
            prefix = folder[:depth]
            dirs.add((repo, prefix))
            if depth:
                children[(repo, prefix[:-1])].add(prefix[-1])
    subtree = {key: len(folders.get(key, [])) for key in dirs}
    for repo, folder in sorted(dirs, key=lambda item: (item[0], -len(item[1]), item[1])):
        if folder:
            parent = (repo, folder[:-1])
            subtree[parent] += subtree[(repo, folder)]
    return folders, children, dirs, subtree


def _sitemap_urlset(urls: list[str]) -> str:
    return ('<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'
            + ''.join('<url><loc>' + escape(url) + '</loc></url>' for url in urls) + '</urlset>')


def add_sitemap(page_urls: list[str], pages: dict[str, str]) -> list[str]:
    urls = [PAGES, *page_urls]
    if len(urls) <= SITEMAP_LIMIT:
        pages['sitemap.xml'] = _sitemap_urlset(urls)
        return ['sitemap.xml']
    files: list[str] = []
    for index, start in enumerate(range(0, len(urls), SITEMAP_LIMIT), 1):
        name = f'sitemap-{index}.xml'
        pages[name] = _sitemap_urlset(urls[start:start + SITEMAP_LIMIT])
        files.append(name)
    pages['sitemap.xml'] = ('<?xml version="1.0" encoding="UTF-8"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'
                            + ''.join('<sitemap><loc>' + escape(PAGES + name) + '</loc></sitemap>' for name in files)
                            + '</sitemapindex>')
    pages['robots.txt'] = f"User-agent: *\nAllow: /\nSitemap: {PAGES}sitemap.xml\n"
    return files


def _entries_html(entries: list[CatalogEntry], book_prefix: str, anchor: Anchor) -> str:
    if not entries:
        return "<p>此目录没有直接文件。</p>"
    return "<ul>" + "".join(
        "<li>" + anchor(book_prefix + entry.identifier + "/", entry.record["File"])
        + " — " + escape(entry.record["Extension"].upper() or "无扩展名") + "</li>"
        for entry in sorted(entries, key=lambda item: item.path)) + "</ul>"


def _folder_link_route(prefix: str, repo: str, folder: tuple[str, ...]) -> str:
    return prefix + repo_route(repo) if not folder else _folder_route(folder, repo)


def _breadcrumb(anchor: Anchor, repo: str, folder: tuple[str, ...], repo_prefix: str) -> str:
    parts: list[str] = [anchor("", "资料检索"), anchor(repo_prefix + repo_route(repo), display_repo(repo))]
    for depth in range(1, len(folder) + 1):
        part = folder[:depth]
        parts.append(anchor(_folder_route(part, repo), "/".join(part)))
    return '<p class="crumbs">' + ' / '.join(parts) + '</p>'


def repo_route(repo: str) -> str:
    return repo.split("/")[-1] + "/"


def _dirs_html(dirs: list[str], subtree: Subtree, repo: str, anchor: Anchor) -> str:
    return "<ul>" + "".join(
        "<li>" + anchor(_folder_route((name,), repo), name + "/")
        + f" — {subtree[(repo, (name,))]:,} 条记录</li>" for name in sorted(dirs)) + "</ul>"


def _subdirs_html(children: list[str], parent: tuple[str, ...], subtree: Subtree, repo: str, anchor: Anchor) -> str:
    return "<ul>" + "".join(
        "<li>" + anchor(_folder_route(parent + (name,), repo), name + "/")
        + f" — {subtree[(repo, parent + (name,))]:,} 条记录</li>" for name in sorted(children)) + "</ul>"


def _folder_title(folder: tuple[str, ...], repo: str) -> str:
    return f"{'/'.join(folder)} — {repo.split('/')[-1]} — {BRAND}"


def _format_line(records: list[CatalogRecord]) -> str:
    formats = Counter(record["Extension"] for record in records)
    return '；'.join(escape(ext.upper() or '无扩展名') + f' {count:,}' for ext, count in sorted(formats.items()))


def _repo_counts(by_repo: dict[str, list[CatalogEntry]]) -> dict[str, int]:
    return {repo: len(records) for repo, records in sorted(by_repo.items())}


def _detail_labels(entries: list[CatalogEntry]) -> dict[str, str]:
    counts = Counter(entry.record["File"] for entry in entries)
    grouped: defaultdict[tuple[str, str], list[tuple[str, CatalogEntry]]] = defaultdict(list)
    for entry in entries:
        if counts[entry.record["File"]] < 2:
            continue
        folder = "/".join(entry.record["Folder"]) or "根目录"
        extension = entry.record["Extension"].upper() or "无扩展名"
        base = f"{entry.repo.split('/')[-1]}/{folder} [{extension}]"
        grouped[(base, entry.record["File"])].append((base, entry))
    labels: dict[str, str] = {}
    for group in grouped.values():
        if len(group) == 1:
            base, entry = group[0]
            labels[entry.identifier] = base
            continue
        for index, (base, entry) in enumerate(
                sorted(group, key=lambda item: item[1].path), 1):
            labels[entry.identifier] = f"{base}（{index}/{len(group)}）"
    return labels


def build_catalog(records: list[CatalogRecord], *, project: str, corpus_identity: str) -> CatalogResult:
    if project != "pages":
        raise ValueError("Unknown project")
    origin = PAGES
    catalog = "catalog/"
    entries = _index_entries(records)
    labels = _detail_labels(entries)
    by_repo: defaultdict[str, list[CatalogEntry]] = defaultdict(list)
    for entry in entries:
        by_repo[entry.repo].append(entry)
    folders, children, dirs, subtree = _folder_index(entries)
    pages: dict[str, str] = {}
    page_urls: list[str] = []

    def anchor(route: str, label: str) -> str:
        return f'<a href="{escape(SITE_PATH + route, quote=True)}">{escape(label)}</a>'

    head_open = ('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">'
                 '<meta name="viewport" content="width=device-width,initial-scale=1">')
    head_mid = '</script><link rel="stylesheet" href="' + escape(SITE_PATH + CATALOG_CSS_PATH, quote=True) + '"></head><body><main>'
    nav_html = '<nav aria-label="主导航">' + anchor("", "资料检索") + " · " + anchor(catalog, "文库目录") + '</nav>'
    page_tail = '</main></body></html>'

    def search_link(repo: str, folder: str = "") -> str:
        short = quote(repo.split("/")[-1], safe="")
        return SITE_PATH + "#/" + short + ("?" + urlencode({"path": folder}) if folder else "")

    def page(route: str, title: str, description: str, body: str,
             entity: dict[str, object], *, compact: bool = False) -> None:
        url = origin + route
        script = ({"@context": "https://schema.org", "url": url, **entity} if compact else
                  {"@context": "https://schema.org", "@graph": [
                      {"@type": "WebSite", "@id": origin + "#website", "name": SITE_TITLE, "url": origin,
                       "potentialAction": {"@type": "SearchAction", "target": {
                           "@type": "EntryPoint",
                           "urlTemplate": origin + "#/?q={search_term_string}"},
                           "query-input": "required name=search_term_string"}},
                      {"@type": "WebPage", "@id": url, "url": url, "name": title, "description": description,
                       "inLanguage": "zh-CN", "isPartOf": {"@id": origin + "#website"}, "mainEntity": entity}]})
        html = (head_open
                + metadata(title, description, url, compact=compact)
                + '<script type="application/ld+json">' + json_script(script) + head_mid
                + nav_html
                + '<h1>' + escape(title) + '</h1>' + body + page_tail)
        if route + "index.html" in pages:
            raise ValueError("Duplicate generated route")
        pages[route + "index.html"] = html
        page_urls.append(url)

    def render_catalog() -> None:
        repo_links = "<ul>" + "".join(
            "<li>" + anchor(repo_route(repo), repo.split("/")[-1])
            + f" — {len(by_repo[repo]):,} 条记录</li>" for repo in sorted(by_repo)) + "</ul>"
        body = ('<p>按来源仓库浏览公开资料。下列数量是文件元数据记录数，不是去重后的书籍数。</p>' + repo_links
                + f'<p>全部 {len(entries):,} 条记录均已提供详情页，并按目录提供 {len(dirs) - len(by_repo):,} 个目录页。</p>'
                + '<p>' + anchor("sitemap.xml", "站点地图") + '</p>'
                + f'<p class="muted">{escape(DISCLAIMER)}</p>')
        page(catalog, f"{BRAND} 文库目录", DESCRIPTION, body,
             {"@type": "ItemList", "numberOfItems": len(by_repo)})

    def render_repo(repo: str) -> None:
        repo_entries = by_repo[repo]
        display = display_repo(repo)
        root_entries = folders[(repo, ())]
        child_names = sorted(children[(repo, ())])
        body = f'<p>{escape(display)} 包含 {len(repo_entries):,} 条文件记录，可按文件名、路径和格式检索。</p>'
        body += ('<p><a href="' + escape(search_link(repo), quote=True) + '">进入此仓库的完整搜索</a> · '
                 + '<a href="https://huggingface.co/datasets/' + quote(repo, safe='/') + '/tree/main">原始数据仓库</a></p>')
        body += '<h2>文件格式</h2><p>' + _format_line([e.record for e in repo_entries]) + '</p>'
        if child_names:
            body += '<h2>子目录</h2>' + _dirs_html(child_names, subtree, repo, anchor)
        body += '<h2>文件</h2>' + _entries_html(root_entries, "book/", anchor)
        page(repo_route(repo), f"{repo.split('/')[-1]} 资料目录 — {BRAND}",
             f"{display} 的完整目录；共 {len(repo_entries):,} 条元数据记录，支持在线检索、阅读和原始文件下载。",
             body, {"@type": "CollectionPage", "name": display, "numberOfItems": len(repo_entries)})

    def render_folder(repo: str, folder: tuple[str, ...]) -> None:
        direct = sorted(folders.get((repo, folder), []), key=lambda item: item.path)
        child_names = sorted(children.get((repo, folder), ()))
        total = subtree[(repo, folder)]
        parent = folder[:-1]
        route = _folder_route(folder, repo)
        page_count = max(1, (len(direct) + FOLDER_PAGE_SIZE - 1) // FOLDER_PAGE_SIZE)
        for index in range(page_count):
            current = index + 1
            page_route = route if current == 1 else route + f"page-{current}/"
            suffix = "" if page_count == 1 else f"（第 {current}/{page_count} 页）"
            body = _breadcrumb(anchor, repo, folder, "")
            body += (f'<p>原始目录：<code>{escape("/".join(folder))}</code>；本目录共 {total:,} 条记录，'
                     f'包含 {len(direct):,} 个直接文件。')
            body += ' ' + anchor(_folder_link_route("", repo, parent), '返回上级目录') + '</p>'
            if index == 0 and child_names:
                body += '<h2>子目录</h2>' + _subdirs_html(child_names, folder, subtree, repo, anchor)
            if page_count > 1:
                prev_link = (f'<a href="{escape(SITE_PATH + (route if current == 2 else route + f"page-{current - 1}/"), quote=True)}" rel="prev">上一页</a>'
                             if current > 1 else "")
                next_link = (f'<a href="{escape(SITE_PATH + route + f"page-{current + 1}/", quote=True)}" rel="next">下一页</a>'
                             if current < page_count else "")
                body += ('<nav class="pager" aria-label="文件分页">' + prev_link
                         + f'<span aria-current="page">第 {current}/{page_count} 页</span>' + next_link + '</nav>')
            chunk = direct[index * FOLDER_PAGE_SIZE:(index + 1) * FOLDER_PAGE_SIZE]
            body += '<h2>文件</h2>' + _entries_html(chunk, "book/", anchor)
            description = (f"{display_repo(repo)}/{'/'.join(folder)} 的目录，共 {total:,} 条记录，"
                           f"包含 {len(direct):,} 个直接文件"
                           + ("" if page_count == 1 else f"，第 {current}/{page_count} 页") + "。")
            page(page_route, _folder_title(folder, repo) + suffix, description, body,
                 {"@type": "CollectionPage", "name": f"{display_repo(repo)}/{'/'.join(folder)}",
                  "numberOfItems": total})

    def render_entry(entry: CatalogEntry) -> None:
        record = entry.record
        folder = tuple(record["Folder"])
        label = labels.get(entry.identifier, "")
        size = str(record.get('Size', '未知')) + (' bytes' if type(record.get('Size')) in (int, float) else '')
        folder_link = anchor(_folder_link_route("", entry.repo, folder), "/".join(folder) or display_repo(entry.repo))
        body = '<p>' + anchor("", "资料检索") + ' / ' + anchor(repo_route(entry.repo), display_repo(entry.repo)) + ' / ' + folder_link + '</p><dl>'
        for field, value in [('文件名', record['File']), ('仓库', display_repo(entry.repo)), ('原始路径', display_path(record)),
                             ('格式', record['Extension'].upper()), ('文件大小', size)]:
            body += '<dt>' + field + '</dt><dd>' + escape(value) + '</dd>'
        body += '</dl><p><a href="' + escape(SITE_PATH + 'static/reader.html?id=' + entry.identifier, quote=True) + '">在线阅读</a> · '
        base = f'https://huggingface.co/datasets/{entry.repo}/'
        blob = base + 'blob/main/' + entry.source[len(base) + len('resolve/main/'):]
        body += '<a href="' + escape(entry.source, quote=True) + '">下载原始文件</a> · <a href="' + escape(blob, quote=True) + '">查看原始文件页面</a></p>'
        title = f"{record['File']} — {label} — {BRAND}" if label else f"{record['File']} — {BRAND} 资源详情"
        description = (f'{record["File"]}，{record["Extension"].upper()} 文件，来源 {display_repo(entry.repo)}（{label}）；查看路径、在线阅读与原始下载入口。'
                       if label else f'{record["File"]}，{record["Extension"].upper()} 文件，来源 {display_repo(entry.repo)}；查看路径、在线阅读与原始下载入口。')
        page("book/" + entry.identifier + '/', title, description, body,
             {"@type": "DigitalDocument", "name": record['File'], "encodingFormat": record['Extension']},
             compact=True)

    render_catalog()
    for repo in sorted(by_repo):
        render_repo(repo)
    for repo, folder in sorted(dirs):
        if folder:
            render_folder(repo, folder)
    for entry in entries:
        render_entry(entry)
    sitemap_files = add_sitemap(page_urls, pages)
    pages['robots.txt'] = f"User-agent: *\nAllow: /\nSitemap: {PAGES}sitemap.xml\n"
    pages[CATALOG_CSS_PATH] = CATALOG_CSS
    manifest: dict[str, object] = {
        'version': 1, 'profile': 'metadata-catalog-all-v1', 'project': project,
        'corpus_identity': corpus_identity, 'record_count': len(entries),
        'repo_counts': _repo_counts(by_repo),
        'detail_count': len(entries), 'folder_count': len(dirs) - len(by_repo),
        'page_count': len(page_urls), 'sitemap_files': sitemap_files,
    }
    return {'files': pages, 'manifest': manifest}

def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--project', choices=('pages',), required=True)
    parser.add_argument('--corpus', default='data/search_data.json.gz')
    parser.add_argument('--output', required=True)
    args = parser.parse_args()
    source = Path(args.corpus).read_bytes()
    result = build_catalog(decode_corpus(json.loads(gzip.decompress(source))), project=args.project,
                           corpus_identity=hashlib.sha256(source).hexdigest())
    output = Path(args.output)
    if (output / 'seo-publication.json').exists():
        raise ValueError('Use a fresh build output; refusing stale catalog artifacts')
    if any((output / relative).exists() for relative in result['files']):
        raise ValueError('Refusing to overwrite existing catalog or sitemap files')
    for relative, body in result['files'].items():
        target = output / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(body, encoding='utf-8')
    (output / 'seo-publication.json').write_text(json.dumps(result['manifest'], ensure_ascii=False, indent=2), encoding='utf-8')
    print(json.dumps({key: result['manifest'][key] for key in ('project', 'record_count', 'detail_count', 'folder_count')}))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
