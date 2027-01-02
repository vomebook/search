"""Offline fixtures for the complete metadata catalog and indexing policy."""
import copy
import gzip
from html.parser import HTMLParser
import importlib.util
import json
from pathlib import Path
import sys
import tempfile
from unittest.mock import patch
import unittest
from xml.etree import ElementTree


ROOT = Path(__file__).parents[2]
MODULE = ROOT / ("backend/seo.py" if (ROOT / "backend").exists() else "scripts/build/seo.py")
spec = importlib.util.spec_from_file_location("seo_catalog_under_test", MODULE)
seo = importlib.util.module_from_spec(spec)
spec.loader.exec_module(seo)


class Facts(HTMLParser):
    def __init__(self, text):
        super().__init__()
        self.canonicals = []
        self.links = []
        self.stylesheets = []
        self.robots = []
        self.titles = []
        self.descriptions = []
        self.properties = {}
        self.jsonld = []
        self._in_title = False
        self._in_ld = False
        self._buffer = []
        self.feed(text)

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == "link" and attrs.get("rel") == "canonical": self.canonicals.append(attrs["href"])
        if tag == "link" and attrs.get("rel") == "stylesheet": self.stylesheets.append(attrs["href"])
        if tag == "a" and attrs.get("href"): self.links.append(attrs["href"])
        if tag == "meta" and attrs.get("name") == "robots": self.robots.append(attrs["content"])
        if tag == "meta" and attrs.get("name") == "description": self.descriptions.append(attrs["content"])
        if tag == "meta" and attrs.get("property"): self.properties[attrs["property"]] = attrs["content"]
        if tag == "title": self._in_title = True; self._buffer = []
        if tag == "script" and attrs.get("type") == "application/ld+json": self._in_ld = True; self._buffer = []

    def handle_endtag(self, tag):
        if tag == "title" and self._in_title:
            self.titles.append("".join(self._buffer)); self._in_title = False
        if tag == "script" and self._in_ld:
            self.jsonld.append(json.loads("".join(self._buffer))); self._in_ld = False

    def handle_data(self, data):
        if self._in_title or self._in_ld: self._buffer.append(data)


class CatalogTests(unittest.TestCase):
    def setUp(self):
        self.payload = {
            "v": 2,
            "rp": ["VoiceOfML/Alpha", "VoiceOfML/Beta"],
            "fd": [["资料"], ["资料", "子目录"], []],
            "rc": [
                [0, "书一", "pdf", 0, 10, 0],
                [0, '坏&标题"<', "txt", 0, 20, 1],
                [0, "深", "md", 1, 25, 1],
                [1, "readme", "md", 2, 30, 1],
            ],
        }
        self.records = seo.decode_corpus(self.payload)

    def build(self, project="pages", records=None):
        return seo.build_catalog(self.records if records is None else records, project=project,
                                 corpus_identity="fixture-generation")

    def folder_pages(self, result):
        return {path: body for path, body in result["files"].items() if path.startswith("catalog/folders/")}

    def test_compact_schema_and_record_references_are_validated(self):
        self.assertEqual(len(self.records), 4)
        self.assertEqual(self.records[0]["Folder"], ["资料"])
        for broken in ({}, {**self.payload, "v": 3}, {**self.payload, "rc": [[99, "bad", "pdf", 0, 1, 0]]}):
            with self.subTest(broken=broken), self.assertRaises(ValueError): seo.decode_corpus(broken)

    def test_compact_invalid_types_and_indices_fail_closed(self):
        rows = [None, "not a row", [], [True, "a", "txt", 0, 0, 0],
                [0, "a", "txt", False, 0, 0], [-1, "a", "txt", 0, 0, 0],
                [0, "a", "txt", -1, 0, 0], [0, None, "txt", 0, 0, 0],
                [0, "a", 2, 0, 0, 0]]
        for row in rows:
            with self.subTest(row=row), self.assertRaises(ValueError):
                seo.decode_corpus({**self.payload, "rc": [row]})
        for field, value in (("rp", "not a list"), ("fd", [None]), ("fd", [["valid", 7]]),
                             ("rp", ["foreign/Repo"])):
            with self.subTest(field=field, value=value), self.assertRaises(ValueError):
                seo.decode_corpus({**self.payload, field: value, "rc": [[0, "a", "txt", 0, 0, 0]]})

    def test_every_record_and_directory_is_generated(self):
        result = self.build()
        manifest = result["manifest"]
        self.assertEqual(manifest["version"], 1)
        self.assertEqual(manifest["profile"], "metadata-catalog-all-v1")
        self.assertEqual(manifest["project"], "pages")
        self.assertEqual(manifest["record_count"], 4)
        self.assertEqual(manifest["repo_counts"], {"VoiceOfML/Alpha": 3, "VoiceOfML/Beta": 1})
        self.assertEqual(manifest["detail_count"], 4)
        self.assertEqual(manifest["folder_count"], 2)
        self.assertEqual(manifest["page_count"], 9)
        self.assertEqual(manifest["sitemap_files"], ["sitemap.xml"])
        self.assertEqual(len([p for p in result["files"] if p.startswith("book/")]), 4)
        self.assertEqual(result["files"][seo.CATALOG_CSS_PATH], seo.CATALOG_CSS)
        folders = self.folder_pages(result)
        self.assertEqual(len(folders), 2)
        parent = next(body for path, body in folders.items() if "资料" in body and "子目录" in body)
        self.assertIn("包含 2 个直接文件", parent)
        self.assertIn("本目录共 3 条记录", parent)
        self.assertIn("书一", parent)
        self.assertIn("坏&amp;标题", parent)
        leaf = next(body for path, body in folders.items() if "深" in body)
        self.assertIn("包含 1 个直接文件", leaf)
        self.assertIn("返回上级目录", leaf)
        self.assertIn("资料", leaf)

    def test_catalog_orders_datasets_by_record_count_descending(self):
        payload = {
            "v": 2,
            "rp": ["VoiceOfML/Zeta", "VoiceOfML/Alpha", "VoiceOfML/Mid"],
            "fd": [[]],
            "rc": [
                [0, "z1", "txt", 0, 1, 0],
                [0, "z2", "txt", 0, 1, 0],
                [1, "a1", "txt", 0, 1, 0],
                [2, "m1", "txt", 0, 1, 0],
                [2, "m2", "txt", 0, 1, 0],
            ],
        }
        result = seo.build_catalog(seo.decode_corpus(payload), project="pages",
                                   corpus_identity="fixture-generation")
        catalog = result["files"]["catalog/index.html"]
        self.assertLess(catalog.index('href="/search/Mid/"'), catalog.index('href="/search/Zeta/"'))
        self.assertLess(catalog.index('href="/search/Zeta/"'), catalog.index('href="/search/Alpha/"'))
        self.assertLess(catalog.index(">Mid</a> — 2 条记录"), catalog.index(">Zeta</a> — 2 条记录"))
        self.assertLess(catalog.index(">Zeta</a> — 2 条记录"), catalog.index(">Alpha</a> — 1 条记录"))

    def test_pages_has_real_repo_paths_and_exact_self_canonicals(self):
        result = self.build()
        self.assertIn("Alpha/index.html", result["files"])
        self.assertIn("Beta/index.html", result["files"])
        for path, body in result["files"].items():
            if not path.endswith(".html"): continue
            facts = Facts(body)
            self.assertEqual(facts.canonicals, [seo.PAGES + path.removesuffix("index.html")])
            self.assertEqual(facts.robots, [])
            self.assertEqual(facts.stylesheets, [seo.SITE_PATH + seo.CATALOG_CSS_PATH])
            self.assertNotIn("<style>", body)
            self.assertNotIn("<footer", body)
            self.assertIn("<h1>", body)
            self.assertEqual(len(facts.titles), 1)
            self.assertIn(seo.BRAND, facts.titles[0])
            self.assertEqual(facts.descriptions, [])
            self.assertEqual(facts.properties, {})
            self.assertEqual(facts.jsonld, [])
            if path == "catalog/index.html":
                self.assertEqual(body.count(seo.DISCLAIMER), 1)
            else:
                self.assertNotIn(seo.DISCLAIMER, body)

    def test_storage_paths_drive_source_urls_and_ids_but_display_names_are_kept(self):
        payload = {"v": 2, "rp": ["VoiceOfML/Alpha"], "fd": [["中文目录"]],
                   "rc": [[0, "第一篇文章", "txt", 0, 12, 0, "0/7/000000.txt"]]}
        records = seo.decode_corpus(payload)
        self.assertEqual(records[0]["Storage"], "0/7/000000.txt")
        self.assertEqual(seo.relative_path(records[0]), "0/7/000000.txt")
        self.assertTrue(seo.source_url(records[0]).endswith("/resolve/main/0/7/000000.txt"))
        result = self.build(records=records)
        self.assertEqual(result["manifest"]["record_count"], 1)
        detail = next(path for path, body in result["files"].items() if path.startswith("book/"))
        facts = Facts(result["files"][detail])
        self.assertIn("/search/catalog/folders/", "".join(facts.links))
        self.assertFalse(any(link.endswith("/resolve/main/0/7/000000.txt") for link in facts.links))
        self.assertTrue(any(link.endswith("/blob/main/0/7/000000.txt") for link in facts.links))
        self.assertIn(seo.HF_NOJS_READER, "".join(facts.links))
        self.assertIn(">原始文件</a>", result["files"][detail])
        self.assertNotIn("下载原始文件", result["files"][detail])
        self.assertNotIn("查看原始文件页面", result["files"][detail])
        body = result["files"][detail]
        self.assertIn("第一篇文章", body)
        self.assertIn("中文目录", body)
        self.assertIn("<dt>原始路径</dt><dd>中文目录/第一篇文章.txt</dd>", body)
        self.assertEqual(seo.display_path(records[0]), "中文目录/第一篇文章.txt")
        for bad in (6, [0, "a", "txt", 0, 1, 0, ""], [0, "a", "txt", 0, 1, 0, "../x"],
                    [0, "a", "txt", 0, 1, 0, "a\\b"], [0, "a", "txt", 0, 1, 0, "/x"],
                    [0, "a", "txt", 0, 1, 0, "a", "extra"]):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                seo.decode_corpus({**payload, "rc": [bad]})

    def test_only_pages_project_is_supported(self):
        with self.assertRaisesRegex(ValueError, "Unknown project"):
            self.build("hf")

    def test_sitemap_contains_only_exact_indexable_page_set(self):
        result = self.build()
        root = ElementTree.fromstring(result["files"]["sitemap.xml"])
        urls = [element.text for element in root.findall("{*}url/{*}loc")]
        expected = [seo.PAGES, *[seo.PAGES + path.removesuffix("index.html")
                                for path in result["files"] if path.endswith(".html")]]
        self.assertEqual(urls[0], seo.PAGES)
        self.assertEqual(set(urls), set(expected))
        self.assertEqual(len(urls), len(expected))
        self.assertEqual(len(urls), len(set(urls)))
        self.assertNotIn("lastmod", result["files"]["sitemap.xml"])
        self.assertEqual(result["files"]["robots.txt"], f"User-agent: *\nAllow: /\nSitemap: {seo.PAGES}sitemap.xml\n")
        for url in urls:
            self.assertTrue(url.startswith(seo.PAGES))
            self.assertNotIn("?", url)
            self.assertNotIn("#", url)
            self.assertNotIn("reader.html", url)

    def test_sitemap_shards_when_large_and_robots_points_to_index(self):
        with patch.object(seo, "SITEMAP_LIMIT", 3):
            result = self.build()
        files = result["manifest"]["sitemap_files"]
        self.assertGreater(len(files), 1)
        self.assertEqual(files, [f"sitemap-{index}.xml" for index in range(1, len(files) + 1)])
        index_root = ElementTree.fromstring(result["files"]["sitemap.xml"])
        self.assertTrue(index_root.tag.endswith("sitemapindex"))
        shard_urls = [element.text for element in index_root.findall("{*}sitemap/{*}loc")]
        self.assertEqual(shard_urls, [seo.PAGES + name for name in files])
        urls = []
        for name in files:
            shard = ElementTree.fromstring(result["files"][name])
            shard_urls = [element.text for element in shard.findall("{*}url/{*}loc")]
            self.assertLessEqual(len(shard_urls), 3)
            urls.extend(shard_urls)
        expected = {seo.PAGES, *[seo.PAGES + path.removesuffix("index.html")
                                 for path in result["files"] if path.endswith(".html")]}
        self.assertEqual(set(urls), expected)
        self.assertEqual(len(urls), len(expected))
        self.assertIn(f"Sitemap: {seo.PAGES}sitemap.xml\n", result["files"]["robots.txt"])

    def test_directory_links_reach_every_detail_without_javascript(self):
        result = self.build()
        detail_urls = {seo.PAGES + path.removesuffix("index.html")
                       for path in result["files"] if path.startswith("book/")}
        linked = set()
        for path, body in result["files"].items():
            if not path.endswith(".html") or path.startswith("book/"): continue
            links = Facts(body).links
            linked.update(seo.PAGES + link.removeprefix(seo.SITE_PATH)
                          if link.startswith(seo.SITE_PATH) else link for link in links)
            self.assertNotIn("<script src=", body)
        self.assertEqual(detail_urls, {url for url in detail_urls if url in linked})
        repo_facts = Facts(result["files"]["Alpha/index.html"])
        self.assertIn(seo.SITE_PATH + "#/Alpha", repo_facts.links)
        folder_facts = Facts(next(body for body in self.folder_pages(result).values()))
        self.assertTrue(any(link.startswith(seo.SITE_PATH + "catalog/folders/") for link in folder_facts.links))

    def test_text_attributes_are_escaped_and_no_structured_data(self):
        result = self.build()
        path, body = next((path, body) for path, body in result["files"].items()
                          if path.startswith("book/") and "坏&amp;" in body)
        self.assertIn("坏&amp;标题&quot;&lt;", body)
        self.assertNotIn('坏&标题"<', body)
        self.assertNotIn('"author"', body)
        self.assertNotIn('"isbn"', body)
        self.assertNotIn("资料说明", body)
        self.assertNotIn("application/ld+json", body)
        facts = Facts(body)
        self.assertEqual(facts.descriptions, [])
        self.assertEqual(facts.properties, {})
        self.assertEqual(facts.jsonld, [])
        self.assertEqual(facts.canonicals, [seo.PAGES + path.removesuffix("index.html")])

    def test_html_links_use_unicode_iris_while_detail_ids_stay_stable(self):
        record = {**self.records[0], "Folder": ["目录 一"], "File": "a b&c#d%e", "Extension": "pdf"}
        result = self.build(records=[record])
        detail_path = next(path for path in result["files"] if path.startswith("book/"))
        self.assertEqual(detail_path, f"book/{seo.source_id(record)}/index.html")
        facts = Facts(result["files"][detail_path])
        base = "https://huggingface.co/datasets/VoiceOfML/Alpha/"
        escaped = "目录%20一/a%20b%26c%23d%25e.pdf"
        self.assertEqual(
            [link for link in facts.links if link.startswith("https://huggingface.co/")],
            [base + "blob/main/" + escaped],
        )
        self.assertTrue(any(link.startswith(seo.HF_NOJS_READER) for link in facts.links))
        self.assertNotIn("%E7%9B%AE%E5%BD%95", "".join(facts.links))
        self.assertIn("%E7%9B%AE%E5%BD%95%20%E4%B8%80", seo.source_url(record))
        self.assertEqual(facts.jsonld, [])

    def test_source_id_matches_fnv_reference_across_shared_prefixes(self):
        def reference(url):
            value = 1469598103934665603
            for byte in url.encode("utf-8"):
                value = ((value ^ byte) * 1099511628211) & ((1 << 64) - 1)
            digits = "0123456789abcdefghijklmnopqrstuvwxyz"
            result = ""
            while value:
                value, digit = divmod(value, 36)
                result = digits[digit] + result
            return result.rjust(13, "0")
        records = [
            {**self.records[0], "Folder": ["资料", "子目录"], "File": "书一"},
            {**self.records[0], "Folder": ["资料", "子目录"], "File": "书二"},
            {**self.records[0], "Folder": ["另一目录"], "File": "书一"},
            self.records[3],
        ]
        for record in records:
            self.assertEqual(seo.source_id(record), reference(seo.source_url(record)))

    def test_main_refuses_existing_catalog_files_and_accepts_fresh_output(self):
        with tempfile.TemporaryDirectory() as root:
            root = Path(root)
            corpus = root / "corpus.json.gz"
            corpus.write_bytes(gzip.compress(json.dumps(self.payload).encode("utf-8")))
            argv = ["seo.py", "--project", "pages", "--corpus", str(corpus)]
            fresh = root / "fresh"
            with patch.object(sys, "argv", [*argv, "--output", str(fresh)]), patch("builtins.print"):
                self.assertEqual(seo.main(), 0)
            self.assertTrue((fresh / "Alpha/index.html").is_file())
            self.assertEqual((fresh / seo.CATALOG_CSS_PATH).read_text(encoding="utf-8"), seo.CATALOG_CSS)
            stale = root / "stale"
            (stale / "Alpha").mkdir(parents=True)
            (stale / "Alpha/index.html").write_text("old", encoding="utf-8")
            with patch.object(sys, "argv", [*argv, "--output", str(stale)]):
                with self.assertRaisesRegex(ValueError, "Refusing to overwrite existing catalog or sitemap files"):
                    seo.main()
            published = root / "published"
            published.mkdir()
            (published / "seo-publication.json").write_text("{}", encoding="utf-8")
            with patch.object(sys, "argv", [*argv, "--output", str(published)]):
                with self.assertRaisesRegex(ValueError, "Use a fresh build output"):
                    seo.main()

    def test_reader_ids_match_existing_published_contract_vectors(self):
        record = dict(Repo="VoiceOfML/Test", Folder=[], File="book29", Extension="txt")
        self.assertEqual(seo.source_id(record), "0ym7e7wbcxau0")
        self.assertEqual(seo.source_id({**record, "File": "a b"}), "1ckyy8f8m7pim")
        vectors = json.loads((ROOT / "tests/support/reader-contract-vectors.json").read_text())
        parts = vectors["reportedBook"]["path"].split("/")
        record = dict(Repo="VoiceOfML/VOMEBOOK", Folder=parts[:-1], File=parts[-1][:-4], Extension="pdf")
        self.assertEqual(seo.source_id(record), vectors["reportedBook"]["id"])

    def test_growing_catalog_generates_every_new_record_and_directory(self):
        child = {**self.records[0], "Folder": ["资料", "新增子目录"], "File": "deep2"}
        many = [{**self.records[0], "Folder": [], "File": f"root{i}"} for i in range(65)]
        records = [*self.records, child, *many]
        result = self.build(records=records)
        self.assertEqual(result["manifest"]["record_count"], len(records))
        self.assertEqual(result["manifest"]["detail_count"], len(records))
        self.assertEqual(result["manifest"]["folder_count"], 3)
        self.assertEqual(len(self.folder_pages(result)), 3)
        self.assertEqual(len([p for p in result["files"] if p.startswith("book/")]), len(records))
        catalog = result["files"]["catalog/index.html"]
        self.assertIn(f"全部 {len(records):,} 条记录均已提供详情页", catalog)
        self.assertIn("3 个目录页", catalog)
        root_only = self.build(records=self.records[3:])
        self.assertEqual(root_only["manifest"]["folder_count"], 0)
        self.assertEqual(root_only["manifest"]["detail_count"], 1)
        self.assertEqual(self.folder_pages(root_only), {})
        self.assertIn("readme", root_only["files"]["Beta/index.html"])
        self.assertIn("Beta/index.html", root_only["files"])

    def test_duplicate_folder_records_and_reserved_routes(self):
        result = self.build(records=[*self.records, *[self.records[0]] * 70])
        self.assertEqual(result["manifest"]["record_count"], 4)
        self.assertEqual(result["manifest"]["detail_count"], 4)
        self.assertEqual(result["manifest"]["folder_count"], 2)
        self.assertEqual(len(self.folder_pages(result)), 2)
        folder = next(body for body in self.folder_pages(result).values() if "坏&amp;标题" in body)
        self.assertIn("包含 2 个直接文件", folder)
        for name in ("catalog", "book", "folders", "static", "data", "api", "icons"):
            with self.subTest(name=name), self.assertRaisesRegex(ValueError, "reserved route"):
                self.build(records=[{**self.records[0], "Repo": "VoiceOfML/" + name}])

    def test_conflicting_generated_route_fails_closed(self):
        duplicate_short = {**self.records[0], 'Repo': 'Other/Alpha'}
        with self.assertRaisesRegex(ValueError, 'Duplicate generated route'):
            self.build(records=[*self.records, duplicate_short])

    def test_paths_and_conflicting_identity_fail_closed(self):
        with self.assertRaises(ValueError): seo.relative_path({**self.records[0], "Folder": [".."]})
        conflict = {**self.records[0], "Size": 999}
        with self.assertRaises(ValueError): self.build(records=[*self.records, conflict])

    def test_relative_path_matches_split_reference_on_boundary_and_unicode_cases(self):
        import itertools
        alphabet = ('', '.', '..', '...', 'a', '/', '\\', '\x00', '书', '😀')
        for pieces in itertools.product(alphabet, repeat=4):
            record = {**self.records[0], 'Folder': list(pieces[:2]), 'File': pieces[2], 'Extension': pieces[3]}
            name = record['File'] + ('.' + record['Extension'] if record['Extension'] else '')
            expected = '/'.join([*record['Folder'], name])
            unsafe = any(part in ('.', '..') for part in expected.split('/')) or '\x00' in expected or '\\' in expected
            with self.subTest(pieces=pieces):
                if unsafe:
                    with self.assertRaisesRegex(ValueError, '^Unsafe source path$'):
                        seo.relative_path(record)
                else:
                    self.assertEqual(seo.relative_path(record), expected)
        for name in ('.', '..', './file', '../file', 'file/.', 'file/..', 'a/./b', 'a/../b', 'a//b'):
            record = {**self.records[0], 'Folder': [], 'File': name, 'Extension': ''}
            if any(part in ('.', '..') for part in name.split('/')):
                with self.subTest(name=name), self.assertRaises(ValueError): seo.relative_path(record)
            else:
                self.assertEqual(seo.relative_path(record), name)

    def test_output_is_deterministic_and_does_not_mutate_search_records(self):
        before = copy.deepcopy(self.records)
        self.assertEqual(self.build(), self.build())
        self.assertEqual(self.records, before)

    def test_brand_and_display_paths_use_the_new_name(self):
        self.assertEqual(seo.BRAND, "马列之声")
        self.assertEqual(seo.SITE_TITLE, "马列之声")
        self.assertEqual(seo.display_repo("VoiceOfML/Alpha"), "马列之声/Alpha")
        result = self.build()
        catalog = Facts(result["files"]["catalog/index.html"])
        self.assertEqual(catalog.titles, [f"{seo.BRAND} 文库目录"])
        self.assertEqual(catalog.descriptions, [])
        self.assertEqual(catalog.properties, {})
        self.assertEqual(catalog.jsonld, [])
        detail_body = next(body for path, body in result["files"].items() if path.startswith("book/"))
        detail = Facts(detail_body)
        self.assertNotIn("资料说明", detail_body)
        self.assertIn(seo.BRAND, detail.titles[0])
        self.assertEqual(detail.descriptions, [])
        self.assertEqual(detail.jsonld, [])

    def test_duplicate_file_names_get_distinct_titles(self):
        records = [
            {**self.records[0], "Folder": ["A"], "File": "same", "Extension": "pdf"},
            {**self.records[0], "Folder": ["B"], "File": "same", "Extension": "txt"},
            {**self.records[0], "Folder": ["A"], "File": "same", "Extension": "txt"},
            {**self.records[0], "Folder": ["C"], "File": "unique", "Extension": "pdf"},
        ]
        result = self.build(records=records)
        details = [Facts(body) for path, body in result["files"].items() if path.startswith("book/")]
        titles = [facts.titles[0] for facts in details]
        self.assertEqual(len(titles), 4)
        self.assertEqual(len(set(titles)), 4)
        self.assertTrue(all(facts.descriptions == [] for facts in details))
        self.assertIn("unique — 马列之声 资源详情", titles)
        self.assertTrue(all("Alpha/" in title and "[PDF]" in title or "Alpha/" in title and "[TXT]" in title
                            for title in titles if "unique" not in title))
        self.assertTrue(any("A [PDF]" in title or "Alpha/A [PDF]" in title for title in titles))

    def test_same_folder_and_extension_duplicates_get_distinct_seo_labels(self):
        records = [
            {**self.records[0], "Folder": ["资料"], "File": "重复标题", "Extension": "txt",
             "Size": 1, "Storage": "0/0/000000.txt"},
            {**self.records[0], "Folder": ["资料"], "File": "重复标题", "Extension": "txt",
             "Size": 2, "Storage": "0/0/000001.txt"},
            {**self.records[0], "Folder": ["资料"], "File": "另一标题", "Extension": "txt",
             "Size": 3, "Storage": "0/0/000002.txt"},
        ]
        for order in (records, list(reversed(records))):
            result = self.build(records=order)
            by_source = {}
            for path, body in result["files"].items():
                if not path.startswith("book/"):
                    continue
                facts = Facts(body)
                source = next(link for link in facts.links if "/blob/main/" in link)
                by_source[source] = facts
            self.assertEqual(len(by_source), 3)
            duplicate_details = [facts for source, facts in by_source.items()
                                 if source.endswith(("000000.txt", "000001.txt"))]
            self.assertEqual(len(duplicate_details), 2)
            self.assertEqual(len({facts.titles[0] for facts in duplicate_details}), 2)
            labels = sorted(title.split(" — ")[1] for title in
                            (facts.titles[0] for facts in duplicate_details))
            self.assertEqual(labels, ["Alpha/资料 [TXT]（1/2）", "Alpha/资料 [TXT]（2/2）"])
            for facts in duplicate_details:
                self.assertIn("重复标题", facts.titles[0])
                self.assertEqual(facts.descriptions, [])

    def test_large_folder_listing_is_paginated_with_self_canonicals(self):
        records = [{**self.records[0], "Folder": ["大批"], "File": f"root{i}", "Extension": "txt"} for i in range(5)]
        with patch.object(seo, "FOLDER_PAGE_SIZE", 2):
            result = self.build(records=records)
        self.assertEqual(result["manifest"]["folder_count"], 1)
        self.assertEqual(result["manifest"]["page_count"], 1 + 1 + 3 + 5)
        route = seo._folder_route(("大批",), "VoiceOfML/Alpha")
        pages = [route + "index.html", route + "page-2/index.html", route + "page-3/index.html"]
        for number, path in enumerate(pages, 1):
            self.assertIn(path, result["files"])
            facts = Facts(result["files"][path])
            self.assertEqual(facts.canonicals, [seo.PAGES + path.removesuffix("index.html")])
            self.assertEqual(len(facts.titles), 1)
            self.assertIn(f"第 {number}/3 页", facts.titles[0])
            self.assertIn(f"第 {number}/3 页", result["files"][path])
            if number > 1:
                self.assertIn(seo.SITE_PATH + pages[number - 2].removesuffix("index.html"), facts.links)
            if number < 3:
                self.assertIn(seo.SITE_PATH + pages[number].removesuffix("index.html"), facts.links)
        linked = {link for path in pages for link in Facts(result["files"][path]).links
                  if "/book/" in link}
        self.assertEqual(len(linked), 5)
        sitemap = ElementTree.fromstring(result["files"]["sitemap.xml"])
        urls = {element.text for element in sitemap.findall("{*}url/{*}loc")}
        self.assertEqual(urls, {seo.PAGES, *(seo.PAGES + path.removesuffix("index.html")
                                             for path in result["files"] if path.endswith(".html"))})

    def test_root_search_shell_has_only_title_and_canonical_metadata(self):
        shell = (ROOT / "static/index.html").read_text(encoding="utf-8")
        self.assertIn('<h1 class="sr-only">马列之声ebook 资料全文搜索</h1>', shell)
        self.assertIn("<noscript>", shell)
        self.assertIn('<meta http-equiv="refresh" content="0; url=https://voiceofml-search.hf.space/nojs/">', shell)
        self.assertIn('href="https://voiceofml-search.hf.space/nojs/"', shell)
        self.assertIn('href="/search/catalog/"', shell)
        facts = Facts(shell)
        self.assertEqual(facts.titles, [seo.SITE_TITLE])
        self.assertEqual(facts.canonicals, [seo.PAGES])
        self.assertEqual(facts.descriptions, [])
        self.assertEqual(facts.properties, {})
        self.assertEqual(facts.jsonld, [])
        self.assertNotIn('name="description"', shell)
        self.assertNotIn('property="og:', shell)
        self.assertNotIn('name="twitter:', shell)
        self.assertNotIn("application/ld+json", shell)
        self.assertIn('name="google-site-verification"', shell)

    def test_catalog_css_scales_mobile_headings(self):
        css = seo.CATALOG_CSS
        self.assertIn("@media(max-width:640px){", css)
        self.assertIn("h1{font-size:1.4rem", css)
        self.assertIn("h2{font-size:1.05rem", css)

    def test_catalog_landing_has_nojs_search_form_to_hf(self):
        result = self.build()
        catalog = result["files"]["catalog/index.html"]
        self.assertIn('<form action="https://voiceofml-search.hf.space/nojs/search" method="get"', catalog)
        self.assertIn('name="q" maxlength="256"', catalog)
        for path, body in result["files"].items():
            if path != "catalog/index.html":
                self.assertNotIn(seo.HF_NOJS_SEARCH, body)

    def test_reader_shell_is_explicitly_non_indexable(self):
        shell = (ROOT / "static/reader.html").read_text(encoding="utf-8")
        self.assertIn('<meta name="robots" content="noindex, nofollow, noarchive"', shell)
        self.assertIn('<noscript><meta http-equiv="refresh" content="0; url=https://voiceofml-search.hf.space/nojs/" /></noscript>', shell)


@unittest.skipUnless(hasattr(seo, "enrich_search_shell"), "HF-only shell enrichment")
class HfShellTests(unittest.TestCase):
    def test_hf_shell_metadata_is_scoped_and_not_a_canonical_override(self):
        template = '<head><!-- SEO:HEAD --><title>old</title><!-- /SEO:HEAD --></head><body>unchanged</body>'
        html = seo.enrich_search_shell(template, "VoiceOfML/Alpha", 23)
        self.assertIn(f"<title>{seo.SITE_TITLE}</title>", html)
        self.assertNotIn("VoiceOfML", html)
        self.assertIn("马列之声/Alpha", html)
        self.assertIn("23 条资料记录", html)
        self.assertEqual(Facts(html).canonicals, [])
        self.assertIn("<body>unchanged</body>", html)
        self.assertEqual(html.count("<title>"), 1)


if __name__ == "__main__":
    unittest.main()
