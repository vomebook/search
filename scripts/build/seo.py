"""Deterministic metadata catalog for every record and directory.

The same file is copied to Pages' scripts/build/seo.py. Pages owns the
indexable catalog; HF serves noindex mirrors of the same routes.
"""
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
from typing import NamedTuple, TypedDict, cast
from urllib.parse import quote, urlencode


class CatalogRecord(TypedDict):
    Repo: str
    File: str
    Extension: str
    Folder: list[str]
    Size: object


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
HF = "https://voiceofml-search.hf.space/"
BRAND = "马列之声"
SITE_TITLE = f"{BRAND}ebook"
DESCRIPTION = f"检索 {BRAND} 公开资料的文件名、路径和格式，浏览完整文库目录，在线阅读或下载原始文件。"
RESERVED_ROUTES = frozenset({"catalog", "book", "folders", "static", "data", "api", "icons"})
SITEMAP_LIMIT = 45000
FolderKey = tuple[str, tuple[str, ...]]
Anchor = Callable[[str, str], str]
Subtree = Mapping[FolderKey, int]
CATALOG_CSS = """body{font:16px/1.6 system-ui,sans-serif;margin:0;background:#fafafa;color:#222}
main{max-width:900px;margin:auto;padding:20px 16px}a{color:#15b}nav,footer{margin:16px 0}
li{margin:6px 0}dl{display:grid;grid-template-columns:5em 1fr;gap:6px}dd{margin:0;overflow-wrap:anywhere}
.muted{color:#666}.note{padding:10px;background:#edf3fa}.crumbs{overflow-wrap:anywhere}
@media(prefers-color-scheme:dark){body{background:#181a1d;color:#ddd}a{color:#9cf}.note{background:#243040}}
"""


def json_script(value: object) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")).replace("<", "\\u003c").replace("\u2028", "\\u2028").replace("\u2029", "\\u2029")


def display_repo(repo: str) -> str:
    return BRAND + "/" + repo.split("/")[-1]


def metadata(title: str, description: str, url: str, *, canonical: bool,
             noindex: bool = False, compact: bool = False) -> str:
    image = (PAGES if url.startswith(PAGES) else HF) + "icons/icon-512.png"
    values = [f"<title>{escape(title)}</title>",
              f'<meta name="description" content="{escape(description, quote=True)}">']
    if canonical:
        values.append(f'<link rel="canonical" href="{escape(url, quote=True)}">')
    if noindex:
        values.append('<meta name="robots" content="noindex,follow">')
    if compact:
        return "\n".join(values)
    for key, value in [("og:type", "website"), ("og:site_name", SITE_TITLE),
                       ("og:title", title), ("og:description", description), ("og:url", url),
                       ("og:image", image), ("og:image:alt", f"{BRAND} 文库"), ("og:locale", "zh_CN")]:
        values.append(f'<meta property="{key}" content="{escape(value, quote=True)}">')
    for key, value in [("twitter:card", "summary"), ("twitter:title", title),
                       ("twitter:description", description), ("twitter:image", image),
                       ("twitter:image:alt", f"{BRAND} 文库")]:
        values.append(f'<meta name="{key}" content="{escape(value, quote=True)}">')
    return "\n".join(values)


def _catalog_tables(payload: object) -> tuple[list[object], list[object], list[object]]:
    if not isinstance(payload, dict):
        raise ValueError("SEO requires the current compact-v2 corpus")
    payload = cast(dict[str, object], payload)
    if payload.get("v") != 2:
        raise ValueError("SEO requires the current compact-v2 corpus")
    repos, folders, rows = payload.get("rp"), payload.get("fd"), payload.get("rc")
    if not (isinstance(repos, list) and isinstance(folders, list) and isinstance(rows, list)):
        raise ValueError("Invalid compact tables")
    return cast(list[object], repos), cast(list[object], folders), cast(list[object], rows)


def _catalog_row_reference(raw_row: object, repos: list[object], folders: list[object]) -> list[object]:
    if not isinstance(raw_row, list):
        raise ValueError("Invalid compact record reference")
    row = cast(list[object], raw_row)
    if (len(row) < 6 or type(row[0]) is not int
            or not 0 <= row[0] < len(repos) or type(row[3]) is not int or not 0 <= row[3] < len(folders)):
        raise ValueError("Invalid compact record reference")
    return row


def _catalog_record(row: list[object], repos: list[object], folders: list[object]) -> CatalogRecord:
    repo_index = cast(int, row[0])
    folder_index = cast(int, row[3])
    repo, filename, extension, folder = repos[repo_index], row[1], row[2], folders[folder_index]
    if (not isinstance(repo, str) or not re.fullmatch(r"VoiceOfML/[A-Za-z0-9._-]+", repo)
            or not isinstance(filename, str) or not isinstance(extension, str)
            or not isinstance(folder, list)
            or not all(isinstance(part, str) for part in cast(list[object], folder))):
        raise ValueError("Invalid compact record fields")
    return {"Repo": repo, "File": filename, "Extension": extension,
            "Folder": cast(list[str], folder), "Size": row[4]}


def decode_corpus(payload: object) -> list[CatalogRecord]:
    repos, folders, rows = _catalog_tables(payload)
    return [_catalog_record(_catalog_row_reference(raw, repos, folders), repos, folders) for raw in rows]


def relative_path(record: CatalogRecord) -> str:
    name = record["File"] + ("." + record["Extension"] if record["Extension"] else "")
    path = "/".join([*record["Folder"], name])
    if ("\x00" in path or "\\" in path or path in (".", "..")
            or path.startswith(("./", "../")) or path.endswith(("/.", "/.."))
            or "/./" in path or "/../" in path):
        raise ValueError("Unsafe source path")
    return path


def _source_url_for(repo: str, path: str, action: str = "resolve") -> str:
    return f'https://huggingface.co/datasets/{repo}/{action}/main/{quote(path, safe="/")}'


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
    source = _source_url_for(repo, path)
    return repo, path, _source_digest(source), source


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
                   for field in ("File", "Extension", "Folder", "Size")):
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


def add_sitemap(primary: bool, page_urls: list[str], pages: dict[str, str]) -> list[str]:
    if not primary:
        return []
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


def build_catalog(records: list[CatalogRecord], *, project: str, corpus_identity: str) -> CatalogResult:
    if project not in ("pages", "hf"):
        raise ValueError("Unknown project")
    primary = project == "pages"
    origin = PAGES if primary else HF
    catalog = "catalog/"
    repo_prefix = "" if primary else catalog
    book_prefix = "book/" if primary else catalog + "book/"
    entries = _index_entries(records)
    by_repo: defaultdict[str, list[CatalogEntry]] = defaultdict(list)
    for entry in entries:
        by_repo[entry.repo].append(entry)
    folders, children, dirs, subtree = _folder_index(entries)
    pages: dict[str, str] = {}
    page_urls: list[str] = []
    repo_routes: set[str] = {catalog + repo_route(repo) for repo in by_repo}

    def anchor(route: str, label: str) -> str:
        return f'<a href="{escape(origin + route, quote=True)}">{escape(label)}</a>'

    head_open = ('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">'
                 '<meta name="viewport" content="width=device-width,initial-scale=1">')
    head_mid = '</script><style>' + CATALOG_CSS + '</style></head><body><main>'
    nav_html = '<nav aria-label="主导航">' + anchor("", "资料检索") + " · " + anchor(catalog, "文库目录") + '</nav>'
    page_tail = ('<footer class="muted">本页仅整理公开文件元数据，不代表已核实作者、出版或 OCR 准确性。'
                 '如资料信息或来源有误，请通过原始仓库反馈。</footer>'
                 '</main></body></html>')

    def mirror_route(route: str) -> str:
        if route.startswith(catalog + "book/"):
            return route[len(catalog):]
        if route in repo_routes:
            return route[len(catalog):]
        return route

    def search_link(repo: str, folder: str = "") -> str:
        short = quote(repo.split("/")[-1], safe="")
        if primary:
            return origin + "#/" + short + ("?" + urlencode({"path": folder}) if folder else "")
        return origin + "?" + urlencode({"repo": repo.split("/")[-1]})

    def page(route: str, title: str, description: str, body: str,
             entity: dict[str, object], *, compact: bool = False) -> None:
        url = origin + route
        script = ({"@context": "https://schema.org", "url": url, **entity} if compact else
                  {"@context": "https://schema.org", "@graph": [
                      {"@type": "WebSite", "@id": origin + "#website", "name": SITE_TITLE, "url": origin},
                      {"@type": "WebPage", "@id": url, "url": url, "name": title, "description": description,
                       "inLanguage": "zh-CN", "isPartOf": {"@id": origin + "#website"}, "mainEntity": entity}]})
        mirror = ""
        if not primary:
            mirror = ('<p class="note">这是 HF 导航镜像；<a href="'
                      + escape(PAGES + mirror_route(route), quote=True) + '">打开对应的主目录页</a>。</p>')
        html = (head_open
                + metadata(title, description, url, canonical=primary, noindex=not primary, compact=compact)
                + '<script type="application/ld+json">' + json_script(script) + head_mid
                + nav_html
                + '<h1>' + escape(title) + '</h1>' + mirror + body + page_tail)
        if route + "index.html" in pages:
            raise ValueError("Duplicate generated route")
        pages[route + "index.html"] = html
        page_urls.append(url)

    def render_catalog() -> None:
        repo_links = "<ul>" + "".join(
            "<li>" + anchor(repo_prefix + repo_route(repo), repo.split("/")[-1])
            + f" — {len(by_repo[repo]):,} 条记录</li>" for repo in sorted(by_repo)) + "</ul>"
        body = ('<p>按来源仓库浏览公开资料。下列数量是文件元数据记录数，不是去重后的书籍数。</p>' + repo_links
                + f'<p>全部 {len(entries):,} 条记录均已提供详情页，并按目录提供 {len(dirs) - len(by_repo):,} 个目录页。</p>')
        if primary:
            body += f'<p><a href="{PAGES}sitemap.xml">站点地图</a></p>'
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
        body += '<h2>文件</h2>' + _entries_html(root_entries, book_prefix, anchor)
        page(repo_prefix + repo_route(repo), f"{repo.split('/')[-1]} 资料目录 — {BRAND}",
             f"{display} 的完整目录；共 {len(repo_entries):,} 条元数据记录，支持在线检索、阅读和原始文件下载。",
             body, {"@type": "CollectionPage", "name": display, "numberOfItems": len(repo_entries)})

    def render_folder(repo: str, folder: tuple[str, ...]) -> None:
        direct = folders.get((repo, folder), [])
        child_names = sorted(children.get((repo, folder), ()))
        total = subtree[(repo, folder)]
        parent = folder[:-1]
        body = _breadcrumb(anchor, repo, folder, repo_prefix)
        body += (f'<p>原始目录：<code>{escape("/".join(folder))}</code>；本目录共 {total:,} 条记录，'
                 f'包含 {len(direct):,} 个直接文件。')
        body += ' ' + anchor(_folder_link_route(repo_prefix, repo, parent), '返回上级目录') + '</p>'
        if child_names:
            body += '<h2>子目录</h2>' + _subdirs_html(child_names, folder, subtree, repo, anchor)
        body += '<h2>文件</h2>' + _entries_html(direct, book_prefix, anchor)
        route = _folder_route(folder, repo)
        page(route, _folder_title(folder, repo),
             f"{display_repo(repo)}/{'/'.join(folder)} 的目录，共 {total:,} 条记录，包含 {len(direct):,} 个直接文件。",
             body, {"@type": "CollectionPage", "name": f"{display_repo(repo)}/{'/'.join(folder)}", "numberOfItems": total})

    def render_entry(entry: CatalogEntry) -> None:
        record = entry.record
        folder = tuple(record["Folder"])
        size = str(record.get('Size', '未知')) + (' bytes' if type(record.get('Size')) in (int, float) else '')
        folder_link = anchor(_folder_link_route(repo_prefix, entry.repo, folder), "/".join(folder) or display_repo(entry.repo))
        body = '<p>' + anchor("", "资料检索") + ' / ' + anchor(repo_prefix + repo_route(entry.repo), display_repo(entry.repo)) + ' / ' + folder_link + '</p><dl>'
        for label, value in [('文件名', record['File']), ('仓库', display_repo(entry.repo)), ('原始路径', entry.path),
                             ('格式', record['Extension'].upper()), ('文件大小', size)]:
            body += '<dt>' + label + '</dt><dd>' + escape(value) + '</dd>'
        body += '</dl><p><a href="' + escape(origin + 'static/reader.html?id=' + entry.identifier, quote=True) + '">在线阅读</a> · '
        base = f'https://huggingface.co/datasets/{entry.repo}/'
        blob = base + 'blob/main/' + entry.source[len(base) + len('resolve/main/'):]
        body += '<a href="' + escape(entry.source, quote=True) + '">下载原始文件</a> · <a href="' + escape(blob, quote=True) + '">查看原始文件页面</a></p>'
        body += '<p>资料说明：此条目按原始文件名和仓库路径登记；请以原文件及来源页面核对内容、版本与权利信息。本页不推测作者、ISBN 或出版日期。</p>'
        page(book_prefix + entry.identifier + '/', record['File'] + f' — {BRAND} 资源详情',
             f'{record["File"]}，{record["Extension"].upper()} 文件，来源 {display_repo(entry.repo)}；查看路径、在线阅读与原始下载入口。',
             body, {"@type": "DigitalDocument", "name": record['File'], "encodingFormat": record['Extension'],
                    "isBasedOn": blob}, compact=True)

    render_catalog()
    for repo in sorted(by_repo):
        render_repo(repo)
    for repo, folder in sorted(dirs):
        if folder:
            render_folder(repo, folder)
    for entry in entries:
        render_entry(entry)
    sitemap_files = add_sitemap(primary, page_urls, pages)
    if primary:
        pages['robots.txt'] = f"User-agent: *\nAllow: /\nSitemap: {PAGES}sitemap.xml\n"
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
    parser.add_argument('--project', choices=('pages', 'hf'), required=True)
    parser.add_argument('--corpus', default='data/search_data.json.gz')
    parser.add_argument('--output', required=True)
    args = parser.parse_args()
    source = Path(args.corpus).read_bytes()
    result = build_catalog(decode_corpus(json.loads(gzip.decompress(source))), project=args.project,
                           corpus_identity=hashlib.sha256(source).hexdigest())
    output = Path(args.output)
    if output.exists():
        if (output / 'seo-publication.json').exists():
            raise ValueError('Use a fresh build output; refusing stale catalog artifacts')
        top_levels = {relative.split('/', 1)[0] for relative in result['files']}
        if any((output / entry).exists() for entry in top_levels) and any(
                (output / relative).exists() for relative in result['files']):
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
