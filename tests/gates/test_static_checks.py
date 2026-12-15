"""Mutation tests for the static quality gate (no source files are changed)."""
from __future__ import annotations

import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[2]
TYPE_CONFIGS = ROOT / "config/types"


def load_type_config(name):
    """Rebase project-root paths for isolated fixtures while preserving options."""
    config = json.loads((TYPE_CONFIGS / name).read_text())
    config["files"] = [(TYPE_CONFIGS / value).resolve().relative_to(ROOT).as_posix()
                       for value in config.get("files", [])]
    options = config.get("compilerOptions", {})
    if "paths" in options:
        options["paths"] = {key: ["./" + (TYPE_CONFIGS / value).resolve().relative_to(ROOT).as_posix()
                                  for value in values] for key, values in options["paths"].items()}
    return config


class StaticGateTests(unittest.TestCase):
    def setUp(self):
        # Honour a disk-backed TMPDIR, but keep fixtures outside the checkout so
        # eslint never discovers them during its own scan.
        temp_root = Path(tempfile.gettempdir()).resolve()
        if temp_root == ROOT or ROOT in temp_root.parents:
            temp_root = Path("/tmp")
        self.temp = tempfile.TemporaryDirectory(prefix="static-gate-", dir=temp_root)
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        # Fixtures place reader-globals both at the root and under typings/.
        for directory in (self.root, self.root / "typings"):
            directory.mkdir(parents=True, exist_ok=True)
            for name in ("reader-security-strict.d.ts", "reader-store-strict.d.ts",
                         "reader-contract-strict.d.ts", "reader-toc-strict.d.ts"):
                shutil.copyfile(ROOT / "typings" / name, directory / name)
        # Reader declarations also reference shared search and window types.
        for declaration in (ROOT / "typings").glob("*.d.ts"):
            shutil.copyfile(declaration, self.root / "typings" / declaration.name)
        for filename in ("eslint.config.mjs", "ruff.toml"):
            shutil.copyfile(ROOT / filename, self.root / filename)
        # Node's module resolver follows this symlink to the already installed,
        # version-pinned dependencies; temporary fixtures never leave the host.
        (self.root / "node_modules").symlink_to(ROOT / "node_modules", target_is_directory=True)
        for directory in ("static", "static/vendor", "scripts", "tests"):
            (self.root / directory).mkdir(parents=True, exist_ok=True)
        (self.root / "static/index.html").write_text('<!doctype html><html><body><p id="ok">ok</p></body></html>')
        (self.root / "static/style.css").write_text("p { color: red; }")
        (self.root / "static/main.js").write_text("const valid = 1;\nconsole.log(valid);\n")
        (self.root / "static/vendor/ignored.js").write_text("not valid javascript ! !\n")
        (self.root / "scripts/check_python_static.py").write_bytes((ROOT / "scripts/check_python_static.py").read_bytes())
        (self.root / "scripts/sample.py").write_text("print('ok')\n")

    def materialize_reader_exact_project(self, project):
        # Chapter progress imports ChapterLoader, whose declarations reach the
        # search core's SearchResult through reader-chapter-search-strict.d.ts.
        # Copy this transitive dependency without changing the config's root files.
        dependency = "static/reader/search/reader-chapter-search-core.mjs"
        for name in [*project["files"], dependency]:
            target = self.root / name
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / name, target)
        config = self.root / "jsconfig.reader-exact.json"
        config.write_text(json.dumps(project))
        return config

    def run_check(self, *command, timeout=30, tap_stdout=False):
        # Replay only stdout: a Node warning on stderr is not TAP input.
        return subprocess.run(command, cwd=self.root, text=True, stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE if tap_stdout else subprocess.STDOUT,
                              env=os.environ.copy(), timeout=timeout)

    def assert_check(self, result, success, message):
        output = result.stdout + (result.stderr or "")
        self.assertEqual(result.returncode == 0, success, output)
        if message:
            self.assertIn(message, output)

    def assert_coverage_child_result(self, gate, source, report, status, success, message):
        """Run the real gate with a fixed child result instead of rerunning its suite."""
        result = json.dumps({'status': status, 'stdout': report})
        self.assert_gate_child_fixture(gate, source, f'export const spawnSync = () => ({result});\n', success, message)

    def assert_gate_child_fixture(self, gate, source, child_source, success, message):
        gate_source, count = re.subn(r'''from ["']node:child_process["'];''',
                                     "from './coverage-fixture.mjs';", source)
        self.assertEqual(count, 1)
        fixture = gate.with_name('coverage-fixture.mjs')
        try:
            fixture.write_text(child_source)
            gate.write_text(gate_source)
            self.assert_check(self.run_check('node', gate), success, message)
        finally:
            gate.write_text(source)
            fixture.unlink(missing_ok=True)

    def assert_passing_tap(self, output, *, multiple_reports=False):
        """Check one Node TAP summary per run, without pinning the test count."""
        preamble, *reports = re.split(r"(?m)(?=^TAP version 13$)", output)
        self.assertEqual(preamble, "", output)
        if multiple_reports:
            self.assertGreater(len(reports), 1, output)
        else:
            self.assertEqual(len(reports), 1, output)
        for report in reports:
            summary = re.search(
                r"(?m)^1\.\.([1-9][0-9]*)\n# tests ([1-9][0-9]*)\n# suites ([0-9]+)\n# pass \2\n"
                r"# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms [0-9]+(?:\.[0-9]+)?$", report)
            self.assertIsNotNone(summary, report)
            # Count candidates too, so a second, malformed summary cannot be ignored.
            summary_lines = re.findall(
                r"(?m)^(?:1\.\..*|# (?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\b.*)$", report)
            self.assertEqual(summary_lines, summary[0].splitlines(), report)
            result_line = r"(?m)^( *)(ok|not ok) ([1-9][0-9]*) - (.+)$"
            self.assertNotRegex(report[summary.end():], result_line)
            results = re.findall(result_line, report[:summary.start()])
            self.assertTrue(all(status == "ok" and not re.search(r" # (?:skip|todo)\b", name, re.I)
                                for _, status, _, name in results), report)
            # The plan counts top-level results; Node counts nested tests too,
            # and reports suites separately from tests in its summary.
            top_level = [int(number) for indent, _, number, _ in results if not indent]
            self.assertEqual(len(top_level), int(summary[1]), report)
            self.assertEqual(top_level, list(range(1, len(top_level) + 1)), report)
            self.assertEqual(len(results), int(summary[2]) + int(summary[3]), report)

    def assert_tap_success(self, result, *, multiple_reports=False):
        self.assert_check(result, True, "")
        self.assert_passing_tap(result.stdout, multiple_reports=multiple_reports)

    def assert_coverage_threshold_fixture(self, gate, source, report, module, message, minimum='minimum'):
        """Exercise the real gate's row comparison independently of measured coverage."""
        gate_source, count = re.subn(rf'^const {re.escape(minimum)} = \[[^\n]+\];$',
                                      f'const {minimum} = [90, 80, 70];', source, flags=re.M)
        self.assertEqual(count, 1)
        row_pattern = rf'^(#\s+{re.escape(module)}\s*\|)[^\n]+$'
        cases = [((90, 80, 70), 0, True), ((95, 85, 75), 0, True), ((95, 85, 75), 1, False),
                 ((89.99, 85, 75), 0, False), ((95, 79.99, 75), 0, False), ((95, 85, 69.99), 0, False)]
        try:
            for scores, status, passes in cases:
                with self.subTest(module=module, scores=scores, status=status):
                    row = ' | '.join(f'{value:.2f}' for value in scores)
                    tap, count = re.subn(row_pattern, rf'\g<1> {row} |', report, flags=re.M)
                    self.assertEqual(count, 1)
                    self.assert_coverage_child_result(gate, gate_source, tap, status, passes, module if passes else message)
        finally:
            gate.write_text(source)

    def test_javascript_reports_undefined_names_and_ignores_vendor(self):
        eslint = ROOT / "node_modules/eslint/bin/eslint.js"
        self.assert_check(self.run_check("node", eslint, "static"), True, "")
        main = self.root / "static/main.js"
        main.write_text("console.log(missingStaticGateName);\n")
        self.assert_check(self.run_check("node", eslint, "static"), False, "no-undef")
        # Classic worker scripts have an explicit cross-file interface, but a
        # newly declared global (or skipped leading parameter) must fail lint.
        probe = ("\nconst unusedWorkerGlobal = 1;\n"
                 "function workerLintProbe(unusedWorkerArg, value) { return value; }\n"
                 "workerLintProbe(0, 1);\n")
        main.write_text(probe)
        self.assert_check(self.run_check("node", eslint, "static/main.js"), True, "")
        for relative in ("static/search/index-worker.js", "static/search/worker/domain/text.js",
                         "static/search/worker/domain/intersection.js"):
            with self.subTest(source=relative):
                fixture = self.root / relative
                fixture.parent.mkdir(parents=True, exist_ok=True)
                original = (ROOT / relative).read_text()
                fixture.write_text(original)
                check = ["node", eslint, relative]
                self.assert_check(self.run_check(*check), True, "")
                fixture.write_text(original + probe)
                result = self.run_check(*check)
                self.assert_check(result, False, "no-unused-vars")
                self.assertIn("'unusedWorkerGlobal'", result.stdout)
                self.assertIn("'unusedWorkerArg'", result.stdout)

    def test_python_reports_undefined_names_and_duplicate_tests(self):
        check = [sys.executable, "-B", "scripts/check_python_static.py"]
        self.assert_check(self.run_check(*check), True, "All checks passed")
        sample = self.root / "scripts/sample.py"
        sample.write_text("print(missing_static_gate_name)\n")
        self.assert_check(self.run_check(*check), False, "F821")
        sample.write_text("def test_duplicate(): pass\ndef test_duplicate(): pass\n")
        self.assert_check(self.run_check(*check), False, "F811")

    @unittest.skipUnless((ROOT / "pyrightconfig.json").exists(), "HF backend security gate")
    def test_backend_security_rule_is_enabled(self):
        backend = self.root / "backend"
        backend.mkdir()
        (backend / "risky.py").write_text("def run(value):\n    return eval(value)\n")
        check = [sys.executable, "-B", "scripts/check_python_static.py"]
        self.assert_check(self.run_check(*check), False, "S307")

    def test_unused_imports_are_checked_in_production_scripts(self):
        (self.root / "scripts/sample.py").write_text("import fractions\n")
        check = [sys.executable, "-B", "scripts/check_python_static.py"]
        self.assert_check(self.run_check(*check), False, "F401")

    def test_markup_checks_html_css_inline_javascript_and_jsonld(self):
        check = ["node", ROOT / "scripts/check_markup.mjs", self.root]
        self.assert_check(self.run_check(*check), True, "unique IDs")
        html = self.root / "static/index.html"
        css = self.root / "static/style.css"
        cases = [
            (html, '<!doctype html><html><body><div id="x"></div><b id="x"></b></body></html>', "duplicate id"),
            (html, '<!doctype html><html><body><div id="x" id="y"></div></body></html>', "duplicate-attribute"),
            (html, '<!doctype html><html><head><script>const = ;</script></head></html>', "inline JavaScript"),
            (html, '<!doctype html><html><head><script type="application/ld+json">{</script></head></html>', "invalid JSON-LD"),
            (css, 'p { color: red;', "CSS"),
        ]
        originals = {item: item.read_text() for item, _, _ in cases}
        for file, content, expected in cases:
            with self.subTest(expected=expected):
                file.write_text(content)
                self.assert_check(self.run_check(*check), False, expected)
                file.write_text(originals[file])

    def test_typescript_checks_selected_modules(self):
        compiler = ROOT / "node_modules/typescript/bin/tsc"
        source = self.root / "static/typed.js"
        config = self.root / "jsconfig.json"
        config.write_text(json.dumps({"compilerOptions": {"allowJs": True, "checkJs": True, "noEmit": True,
            "strict": False, "skipLibCheck": True, "target": "es2022"}, "files": ["static/typed.js"]}))
        source.write_text('/** @type {number} */ let value = 1;\nconsole.log(value);\n')
        check = ["node", compiler, "--project", config]
        self.assert_check(self.run_check(*check), True, "")
        source.write_text('/** @type {number} */ let value = "wrong";\nconsole.log(value);\n')
        self.assert_check(self.run_check(*check), False, "TS2322")

    def test_strict_javascript_gate_checks_returns_overrides_switches_and_optionals(self):
        options = load_type_config("jsconfig.strict.json")["compilerOptions"]
        probes = (
            ("noImplicitReturns", "TS7030", """
/** @param {boolean} active */
function readCount(active) { if (active) return 1; }
readCount(true);
"""),
            ("noImplicitOverride", "TS4119", """
class BaseProbe { clear() {} }
class CacheProbe extends BaseProbe { clear() {} }
new CacheProbe().clear();
"""),
            ("noFallthroughCasesInSwitch", "TS7029", """
/** @param {number} value */
function update(value) { switch (value) { case 0: value++; case 1: break; } }
update(0);
"""),
            ("noUncheckedIndexedAccess", "TS2322", """
/** @param {string[]} values @returns {string} */
function firstValue(values) { return values[0]; }
firstValue(["ok"]);
"""),
            ("exactOptionalPropertyTypes", "TS2375", """
/** @type {{signal?: AbortSignal}} */
const options = {signal: undefined};
console.log(options);
"""),
            ("noUnusedLocals", "TS6133: 'unusedBinding'", """
const unusedBinding = 1;
"""),
            ("noUnusedParameters", "TS6133: 'unusedParameter'", """
/** @param {number} value @param {number} unusedParameter */
function keepValue(value, unusedParameter) { return value; }
keepValue(1, 2);
"""),
        )
        source = self.root / "static/strict-options-probe.js"
        config = self.root / "jsconfig.json"
        check = ["node", ROOT / "node_modules/typescript/bin/tsc", "--project", config]
        for flag, code, program in probes:
            with self.subTest(flag=flag):
                self.assertIs(options.get(flag), True)
                source.write_text(program)
                config.write_text(json.dumps({"compilerOptions": options, "files": [str(source)]}))
                self.assert_check(self.run_check(*check), False, code)
                config.write_text(json.dumps({"compilerOptions": {**options, flag: False}, "files": [str(source)]}))
                self.assert_check(self.run_check(*check), True, "")

    def test_strict_javascript_gate_rejects_implicit_any(self):
        config = load_type_config("jsconfig.strict.json")
        self.assertTrue(config["compilerOptions"]["strict"])
        # Preserve the real module and declaration graph, including transitive imports.
        for directory in ("static", "typings"):
            shutil.copytree(ROOT / directory, self.root / directory, dirs_exist_ok=True)
        for relative in config["files"]:
            source = self.root / relative
            source.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / relative, source)
        (self.root / "jsconfig.strict.json").write_text(json.dumps(config))
        check = ["node", ROOT / "node_modules/typescript/bin/tsc", "--project", "jsconfig.strict.json"]
        self.assert_check(self.run_check(*check), True, "")
        source = self.root / config["files"][0]
        source.write_text(source.read_text() + "\nfunction strictProbe(value) { return value; }\nstrictProbe(1);\n")
        self.assert_check(self.run_check(*check), False, "TS7006")
        shutil.copyfile(ROOT / config["files"][0], source)
        source = self.root / "static/reader/pdf/reader-engine-preload.js"
        self.assertIn(str(source.relative_to(self.root)), config["files"])
        source.write_text(source.read_text() + "\nfunction strictPreloadProbe(value) { return value; }\nstrictPreloadProbe(1);\n")
        self.assert_check(self.run_check(*check), False, "TS7006")
        shutil.copyfile(ROOT / "static/reader/pdf/reader-engine-preload.js", source)
        source = self.root / "static/reader/formats/reader-format-adapters.js"
        self.assertIn(str(source.relative_to(self.root)), config["files"])
        source.write_text(source.read_text() + "\nfunction strictAdapterProbe(value) { return value; }\nstrictAdapterProbe(1);\n")
        self.assert_check(self.run_check(*check), False, "TS7006")
        shutil.copyfile(ROOT / "static/reader/formats/reader-format-adapters.js", source)
        source = self.root / "static/reader/formats/reader-chapter-repository.js"
        self.assertIn(str(source.relative_to(self.root)), config["files"])
        source.write_text(source.read_text() + "\nfunction strictChapterProbe(value) { return value; }\nstrictChapterProbe(1);\n")
        self.assert_check(self.run_check(*check), False, "TS7006")
        shutil.copyfile(ROOT / "static/reader/formats/reader-chapter-repository.js", source)
        source = self.root / "static/reader/formats/reader-section-virtualizer.js"
        self.assertIn(str(source.relative_to(self.root)), config["files"])
        source.write_text(source.read_text() + "\nfunction strictVirtualProbe(value) { return value; }\nstrictVirtualProbe(1);\n")
        self.assert_check(self.run_check(*check), False, "TS7006")
        shutil.copyfile(ROOT / "static/reader/formats/reader-section-virtualizer.js", source)
        source = self.root / "static/reader/ui/reader-scroll-anchor.js"
        self.assertIn(str(source.relative_to(self.root)), config["files"])
        source.write_text(source.read_text() + "\nfunction strictScrollProbe(value) { return value; }\nstrictScrollProbe(1);\n")
        self.assert_check(self.run_check(*check), False, "TS7006")

    def test_reader_type_contract_rejects_wrong_arguments(self):
        source = self.root / "static/reader-usage.js"
        config = self.root / "jsconfig.json"
        config.write_text(json.dumps({"compilerOptions": {"allowJs": True, "checkJs": True, "noEmit": True,
            "strict": False, "skipLibCheck": True, "target": "esnext"},
            "files": [str(ROOT / "typings/reader-globals.d.ts"), "static/reader-usage.js"]}))
        check = ["node", ROOT / "node_modules/typescript/bin/tsc", "--project", config]
        source.write_text('VoiceOfMLReaderSecurity.createByteBudget(42);\n')
        self.assert_check(self.run_check(*check), True, "")
        source.write_text('VoiceOfMLReaderSecurity.createByteBudget("not a number");\n')
        self.assert_check(self.run_check(*check), False, "TS2345")

    def test_reader_adapter_contract_rejects_invalid_mode_and_missing_methods(self):
        source = self.root / "static/adapter-usage.js"
        config = self.root / "jsconfig.json"
        config.write_text(json.dumps({"compilerOptions": {"allowJs": True, "checkJs": True, "noEmit": True,
            "strict": True, "target": "esnext"},
            "files": [str(ROOT / "typings/reader-globals.d.ts"), "static/adapter-usage.js"]}))
        check = ["node", ROOT / "node_modules/typescript/bin/tsc", "--project", config]
        source.write_text('const registry = VoiceOfMLReaderAdapters.createAdapterRegistry();\n'
                          'registry.register("text", { open() {}, render() {}, restore() {}, dispose() {} });\n')
        self.assert_check(self.run_check(*check), True, "")
        source.write_text('VoiceOfMLReaderAdapters.createAdapterRegistry().activate(42);\n')
        self.assert_check(self.run_check(*check), False, "TS2345")
        source.write_text('VoiceOfMLReaderAdapters.createAdapterRegistry().register("text", { open() {} });\n')
        self.assert_check(self.run_check(*check), False, "TS2739")

    def test_adapter_coverage_gate_fails_when_contract_tests_are_removed(self):
        source = self.root / "static/reader/formats/reader-format-adapters.js"
        source.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(ROOT / "static/reader/formats/reader-format-adapters.js", source)
        test = self.root / "tests/reader/adapters/test_reader_adapter_registry.js"
        gate = self.root / "scripts/reader/check_adapter_coverage.mjs"
        for path in (test, gate):
            path.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / path.relative_to(self.root), path)
        check = ["node", "scripts/reader/check_adapter_coverage.mjs"]
        self.assert_check(self.run_check(*check), True, "reader-format-adapters.js")
        original = test.read_text()
        name = "reader adapter registry"
        anchor = 'require("node:test")("' + name + '", runContracts)'
        self.assertEqual(original.count(anchor), 1)
        for replacement in ('require("node:test")("renamed contract", runContracts)',
                            'require("node:test").skip("' + name + '", runContracts)',
                            'require("node:test").todo("' + name + '", runContracts)'):
            test.write_text(original.replace(anchor, replacement))
            self.assert_check(self.run_check(*check), False, "passing named contract")
        for extra in ('require("node:test")("' + name + '", () => {});',
                      'require("node:test").skip("extra skip", () => {});',
                      'require("node:test").todo("extra todo");'):
            test.write_text(original + "\n" + extra + "\n")
            self.assert_check(self.run_check(*check), False, "passing named contract")
        for extra in ('console.log("skipped 0"); require("node:test").skip("extra skip", () => {});',
                      'console.log("todo 0"); require("node:test").todo("extra todo");',
                      'console.log("skipped 0");', 'console.log("todo 0");'):
            test.write_text(original + "\n" + extra + "\n")
            self.assert_check(self.run_check(*check), False, "passing named contract")
        marker = "reader adapter registry contracts passed"
        self.assertEqual(original.count(marker), 1)
        test.write_text(original.replace(marker, "missing adapter completion marker"))
        self.assert_check(self.run_check(*check), False, "passing named contract")
        anchor = "  checkRegistry();\n  console.log("
        self.assertEqual(original.count(anchor), 1)
        test.write_text(original.replace(anchor, "  checkRegistry();\n  throw new Error('adapter assertion failure');\n  console.log("))
        self.assert_check(self.run_check(*check), False, "adapter assertion failure")
        test.write_text('const test = require("node:test"); test("empty", () => {});\n')
        self.assert_check(self.run_check(*check), False, "requires exactly one fully covered source row")
        test.write_text('const test = require("node:test"), vm = require("node:vm"), fs = require("node:fs");\n'
                        'test("load only", () => vm.runInNewContext(fs.readFileSync("static/reader/formats/'
                        'reader-format-adapters.js", "utf8"), {}, { filename: process.cwd() + '
                        '"/static/reader/formats/reader-format-adapters.js" }));\n')
        self.assert_check(self.run_check(*check), False, "coverage")

    def test_document_loader_coverage_gate_fails_closed(self):
        paths = ["static/reader/core/reader-document-loader.mjs", "scripts/reader/check_document_loader_coverage.mjs",
                 "tests/reader/transport/test_reader_document_loader_contract.mjs", "tests/reader/transport/test_reader_pdf_rate_outer.mjs"]
        for path in [*paths, "scripts/check_tap_contracts.mjs"]:
            target = self.root / path
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / path, target)
        check = ["node", paths[1]]
        self.assert_check(self.run_check(*check), True, "reader-document-loader.mjs")
        contract = self.root / paths[2]
        original = contract.read_text()
        names = ["retry policy keeps bounded delay and never retries rate-limited or aborted work",
                 "proxy-only fetching respects response ownership, cancellation and bucket routing",
                 "trusted Bucket chapters recover on one 503 but never retry permanent errors or escape the proxy",
                 "preloads are single-owner and fall back on failure or mismatched identity",
                 "document preparation preserves failure and byte-limit ownership",
                 "script load releases timers, handlers and resources on success, error and close",
                 "image load stays on the proxy when the dataset host is unreachable"]
        for name in names:
            anchor = 'test("' + name + '"'
            self.assertEqual(original.count(anchor), 1)
            for replacement in ('test("renamed contract"', 'test.skip("' + name + '"', 'test.todo("' + name + '"'):
                contract.write_text(original.replace(anchor, replacement))
                self.assert_check(self.run_check(*check), False, "passing named tests")
        name = names[3]
        for extra in ('test("' + name + '", () => {});', 'test.skip("extra skip", () => {});',
                      'test.todo("extra todo");'):
            contract.write_text(original + "\n" + extra + "\n")
            self.assert_check(self.run_check(*check), False, "passing named tests")
        for extra in ('console.log("skipped 0"); test.skip("extra skip", () => {});',
                      'console.log("todo 0"); test.todo("extra todo");',
                      'console.log("skipped 0");', 'console.log("todo 0");'):
            contract.write_text(original + "\n" + extra + "\n")
            self.assert_check(self.run_check(*check), False, "passing named tests")
        contract.write_text(original)
        rate_test = self.root / paths[3]
        rate_source = rate_test.read_text()
        marker = 'PDF rate-limit retry boundary and generic retry preserved'
        self.assertEqual(rate_source.count(marker), 1)
        rate_test.write_text(rate_source.replace(marker, 'missing rate completion marker'))
        self.assert_check(self.run_check(*check), False, "passing named tests")
        rate_test.write_text('import "../../../static/reader/core/reader-document-loader.mjs";\n')
        self.assert_check(self.run_check(*check), False, "passing named tests")
        rate_test.write_text(rate_source)
        for path in paths[2:]:
            (self.root / path).write_text('import {test} from "node:test"; test("empty", () => {});\n')
        self.assert_check(self.run_check(*check), False, "exactly one source row")
        (self.root / paths[2]).write_text('throw new Error("failed loader test");\n')
        self.assert_check(self.run_check(*check), False, "failed loader test")
        (self.root / paths[2]).write_text('import "../../../static/reader/core/reader-document-loader.mjs";\n')
        self.assert_check(self.run_check(*check), False, "coverage")

    def test_download_controller_coverage_gate_fails_closed(self):
        paths = ["static/search/downloads/application/controller.js", "scripts/search/check_download_controller_coverage.mjs",
                 "scripts/check_tap_contracts.mjs", "tests/search/download/test_download_controller_contract.js", "static/app.js",
                 "static/search/downloads/application/batch.js", "static/search/downloads/presentation/queue.js"]
        for relative in paths:
            target = self.root / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / relative, target)
        check = ["node", paths[1]]
        live = self.run_check(*check, tap_stdout=True)
        self.assert_tap_success(live)
        contract = self.root / paths[3]
        original = contract.read_text()
        gate_source = (self.root / paths[1]).read_text()
        required_block = gate_source.split("const required = [", 1)[1].split("].map(name", 1)[0]
        names = re.findall(r'^  "([^"\n]+)",?$', required_block, re.M)
        self.assertTrue(names)
        self.assertCountEqual(re.findall(r'^test\("([^"\n]+)"', original, re.M), names)
        self.assertEqual(len(set(names)), len(names))
        gate = self.root / paths[1]
        message = "passing named contracts"
        self.assert_coverage_child_result(gate, gate_source, live.stdout, 0, True, "controller.js |")
        for name in names:
            anchor = 'test("' + name + '"'
            self.assertEqual(original.count(anchor), 1)
            subtest = f"# Subtest: {name}\n"
            row_pattern = rf"^ok \d+ - {re.escape(name)}$"
            self.assertEqual(live.stdout.count(subtest), 1)
            for case in ("rename", "skip", "todo"):
                with self.subTest(name=name, case=case):
                    tap = live.stdout
                    if case == "rename":
                        tap = tap.replace(subtest, "# Subtest: renamed contract\n")
                    suffix = "" if case == "rename" else f" # {case.upper()}"
                    tap, count = re.subn(row_pattern,
                                         lambda match: (match[0].replace(name, "renamed contract")
                                                        if case == "rename" else match[0] + suffix),
                                         tap, flags=re.M)
                    self.assertEqual(count, 1)
                    self.assert_coverage_child_result(gate, gate_source, tap, 0, False, message)
        # Keep a real source-level example of each Node reporter path. The
        # remaining names exercised above isolate the gate's own TAP checks.
        anchor = 'test("' + names[0] + '"'
        for replacement in ('test("renamed contract"', 'test.skip("' + names[0] + '"', 'test.todo("' + names[0] + '"'):
            contract.write_text(original.replace(anchor, replacement))
            self.assert_check(self.run_check(*check), False, message)
        for extra in ('test("' + names[0] + '", () => {});',
                      'test.skip("extra skip", () => {});', 'test.todo("extra todo");',
                      'console.log("skipped 0");', 'console.log("todo 0");'):
            contract.write_text(original + "\n" + extra + "\n")
            self.assert_check(self.run_check(*check), False, "passing named contracts")
        contract.write_text('throw new Error("failed download contract");\n')
        self.assert_check(self.run_check(*check), False, "failed download contract")
        contract.write_text('const test = require("node:test"); test("empty", () => {});\n')
        self.assert_check(self.run_check(*check), False, "exactly one source row")
        self.assert_coverage_threshold_fixture(gate, gate_source, live.stdout, 'controller.js', 'above each minimum')

    def test_download_controller_declaration_matches_exact_runtime(self):
        config = self.root / "download-exact.json"
        declaration = self.root / "reader-globals.d.ts"
        original = (ROOT / "typings/reader-globals.d.ts").read_text()
        declaration.write_text(original)
        for name in ("jsconfig.strict.json", "jsconfig.search-exact.json"):
            self.assertIn("static/search/downloads/application/controller.js", load_type_config(name)["files"])
        config.write_text(json.dumps({"compilerOptions": {"allowJs": True, "checkJs": True, "noEmit": True,
            "strict": True, "noUncheckedIndexedAccess": True, "exactOptionalPropertyTypes": True,
            "target": "esnext", "module": "esnext", "moduleDetection": "force"},
            "files": [str(declaration), str(ROOT / "static/search/downloads/application/controller.js")]}))
        check = ["node", ROOT / "node_modules/typescript/bin/tsc", "--project", config]
        self.assert_check(self.run_check(*check), True, "")
        before = "checkDownload(link: string, speculative?: boolean, signal?: AbortSignal): Promise<unknown>;"
        self.assertEqual(original.count(before), 1)
        declaration.write_text(original.replace(before, "checkDownload(link: string, speculative?: boolean, signal?: AbortSignal): Promise<boolean | string>;"))
        self.assert_check(self.run_check(*check), False, "TS2322")

    def test_download_controller_type_contract_rejects_invalid_inputs(self):
        config = self.root / "download-usage.json"
        source = self.root / "static/download-usage.js"
        declaration = ROOT / "typings/reader-globals.d.ts"
        config.write_text(json.dumps({"compilerOptions": {"allowJs": True, "checkJs": True, "noEmit": True,
            "strict": True, "noUncheckedIndexedAccess": True, "exactOptionalPropertyTypes": True,
            "target": "esnext"}, "files": [str(declaration), str(source)]}))
        check = ["node", ROOT / "node_modules/typescript/bin/tsc", "--project", config]
        prefix = ('const controller = VoiceOfMLDownloadController.createDownloadController({'
                  'buildCheckUrl: link => link, buildDownloadUrl: (name, link) => name + link, '
                  'triggerDownload: url => void url, showToast: value => void value});\n')
        source.write_text(prefix + 'controller.checkDownload("book"); controller.downloadFile("book", "link", {quiet:true});\n')
        self.assert_check(self.run_check(*check), True, "")
        for invalid, expected in [('controller.checkDownload(3);', "TS2345"),
                                  ('controller.downloadFile("book", "link", {quiet:"yes"});', "TS2322"),
                                  ('controller.downloadFile("book", "link", {signal:new AbortController().signal});', "TS2353"),
                                  ('/** @type {Promise<string>} */ const result = controller.checkDownload("book");', "TS2322")]:
            source.write_text(prefix + invalid + "\n")
            self.assert_check(self.run_check(*check), False, expected)

    def test_successful_tap_requires_one_consistent_summary(self):
        valid = ("TAP version 13\n# Subtest: example\nok 1 - example\n"
                 "1..1\n# tests 1\n# suites 0\n# pass 1\n# fail 0\n# cancelled 0\n"
                 "# skipped 0\n# todo 0\n# duration_ms 1.5\n")
        self.assert_passing_tap(valid)
        mutations = [("# pass 1", ""), ("# pass 1", "# pass 10"),
                     ("# tests 1", "# tests 2"), ("1..1", "1..2"),
                     ("# pass 1", "# pass 1\n# pass 1"), ("# pass 1", "# pass bogus\n# pass 1"),
                     ("ok 1 - example", "not ok 1 - example")]
        mutations.extend((f"# {key} 0", f"# {key} 1") for key in ("fail", "cancelled", "skipped", "todo"))
        for line, replacement in mutations:
            with self.subTest(line=line, replacement=replacement), self.assertRaises(AssertionError):
                self.assert_passing_tap(valid.replace(line, replacement))
        with self.assertRaises(AssertionError):
            self.assert_passing_tap(valid + valid)

    def test_shared_tap_validator_tests_are_required(self):
        paths = ["scripts/check_tap_contracts.mjs", "tests/gates/test_tap_contracts.mjs"]
        for path in paths:
            target = self.root / path
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / path, target)
        check = ["node", "--test", "--test-reporter=tap", paths[1]]
        report = self.run_check(*check)
        self.assert_tap_success(report)
        for name in ("requires passing named contracts and matching completion markers",
                     "rejects absent or nonzero skip and todo summaries",
                     "rejects duplicate names, directives and incomplete output"):
            self.assertEqual(report.stdout.splitlines().count(f"# Subtest: {name}"), 1, report.stdout)
            self.assertRegex(report.stdout, rf"(?m)^# Subtest: {re.escape(name)}\nok [0-9]+ - {re.escape(name)}$")
        helper = self.root / paths[0]
        original = helper.read_text()
        anchor = 'todo[0] === "# todo 0"'
        self.assertEqual(original.count(anchor), 1)
        helper.write_text(original.replace(anchor, 'true'))
        self.assert_check(self.run_check(*check), False, "not ok")

    def test_document_loader_coverage_checks_fractional_minimum(self):
        paths = ["static/reader/core/reader-document-loader.mjs", "scripts/reader/check_document_loader_coverage.mjs",
                 "tests/reader/transport/test_reader_document_loader_contract.mjs", "tests/reader/transport/test_reader_pdf_rate_outer.mjs"]
        for path in [*paths, "scripts/check_tap_contracts.mjs"]:
            target = self.root / path
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / path, target)
        gate = self.root / paths[1]
        source = gate.read_text()
        report = self.run_check('node', gate)
        self.assert_check(report, True, 'reader-document-loader.mjs |')
        self.assert_coverage_threshold_fixture(gate, source, report.stdout, 'reader-document-loader.mjs', 'above each minimum')
        # Remove real cleanup coverage while retaining every required test name.
        contract = self.root / paths[2]
        original = contract.read_text()
        start = original.index("    // A queued completion or a retained close callback")
        end = original.index("    await turn();", start)
        contract.write_text(original[:start] + original[end:])
        self.assert_check(self.run_check("node", paths[1]), False, "above each minimum")

    def test_document_loader_strict_type_contract_rejects_bad_inputs(self):
        source = self.root / "static/loader-usage.mjs"
        config = self.root / "jsconfig.json"
        module = (ROOT / "static/reader/core/reader-document-loader.mjs").as_posix()
        source.write_text(f'import {{createReaderDocumentLoader}} from "{module}";\n'
                          'createReaderDocumentLoader({sourceUrl: 42});\n')
        config.write_text(json.dumps({"compilerOptions": {"allowJs": True, "checkJs": True, "noEmit": True,
            "strict": True, "target": "esnext", "module": "esnext", "moduleResolution": "bundler"},
            "files": [str(ROOT / "typings/reader-globals.d.ts"), str(ROOT / "static/reader/core/reader-document-loader.mjs"),
                      str(source)]}))
        result = self.run_check("node", ROOT / "node_modules/typescript/bin/tsc", "--project", config)
        self.assert_check(result, False, "TS2322")


    def test_search_response_cache_coverage_gate_fails_closed(self):
        paths = ["static/search/requests/infrastructure/response-cache.js", "scripts/search/check_search_response_cache_coverage.mjs",
                 "tests/search/response-cache/test_search_response_cache_contract.js"]
        for path in [*paths, "scripts/check_tap_contracts.mjs"]:
            target = self.root / path
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / path, target)
        check = ["node", paths[1]]
        self.assert_check(self.run_check(*check), True, "response-cache.js")
        test = self.root / paths[2]
        original = test.read_text()
        names = ["cache preserves LRU access order and exact expiration boundary",
                 "has promotes live entries and undefined values throw without insertion",
                 "byte accounting bounds entries and bypasses oversize without corrupting survivors",
                 "replacement resets TTL, byte count and LRU position",
                 "oversize replacement and serialization errors retire the previous key",
                 "the independent one-MiB entry cap rejects larger entries even with a larger total budget"]
        for name in names:
            anchor = 'test("' + name + '"'
            self.assertEqual(original.count(anchor), 1)
            for replacement in ('test("renamed contract"', 'test.skip("' + name + '"', 'test.todo("' + name + '"'):
                test.write_text(original.replace(anchor, replacement))
                self.assert_check(self.run_check(*check), False, "passing named tests")
        for extra in ('test("' + names[0] + '", () => {});', 'test.skip("extra skip", () => {});',
                      'test.todo("extra todo");'):
            test.write_text(original + "\n" + extra + "\n")
            self.assert_check(self.run_check(*check), False, "passing named tests")
        for extra in ('console.log("skipped 0"); test.skip("extra skip", () => {});',
                      'console.log("todo 0"); test.todo("extra todo");',
                      'console.log("skipped 0");', 'console.log("todo 0");',
                      'console.log("tests 6");', 'console.log("pass 6");', 'console.log("fail 0");',
                      'console.log("cancelled 0");', 'console.log("duration_ms 1");',
                      'console.log("start of coverage report");', 'console.log("end of coverage report");',
                      'console.log("1..6");'):
            test.write_text(original + "\n" + extra + "\n")
            self.assert_check(self.run_check(*check), False, "passing named tests")
        for extra in ('console.log("response-cache.js | 99.00 | 99.00 | 99.00 |");',
                      'console.log("response-cache.js | 100.00 | 100.00 | 100.00 |");'):
            with self.subTest(forged_row=extra):
                test.write_text(original + "\n" + extra + "\n")
                result = self.run_check(*check)
                self.assert_check(result, False, "exactly one fully covered source row")
                self.assertIn("#     response-cache.js | 100.00", result.stdout)
                self.assertEqual(result.stdout.count("response-cache.js |"), 2)
        test.write_text('require("node:test")("empty", () => {});\n')
        self.assert_check(self.run_check(*check), False, "exactly one fully covered source row")
        test.write_text('throw new Error("failed response cache test");\n')
        self.assert_check(self.run_check(*check), False, "failed response cache test")
        test.write_text('const vm = require("vm"), fs = require("fs");\n'
                        'const filename = process.cwd() + "/static/search/requests/infrastructure/response-cache.js";\n'
                        'vm.runInNewContext(fs.readFileSync(filename, "utf8"), {}, {filename});\n')
        self.assert_check(self.run_check(*check), False, "coverage")

    def test_search_response_cache_declaration_matches_runtime(self):
        config = self.root / "jsconfig.json"
        declaration = self.root / "reader-globals.d.ts"
        original = (ROOT / "typings/reader-globals.d.ts").read_text()
        declaration.write_text(original)
        self.assertIn("static/search/requests/infrastructure/response-cache.js", load_type_config("jsconfig.strict.json")["files"])
        config.write_text(json.dumps({"compilerOptions": {"allowJs": True, "checkJs": True, "noEmit": True,
            "strict": True, "target": "esnext", "moduleDetection": "force"},
            "files": [str(declaration), str(ROOT / "static/search/requests/infrastructure/response-cache.js")]}))
        check = ["node", ROOT / "node_modules/typescript/bin/tsc", "--project", config]
        self.assert_check(self.run_check(*check), True, "")
        before = "  constructor(limit: number, ttl: number, budget?: number);"
        self.assertEqual(original.count(before), 1)
        declaration.write_text(original.replace(before, "  constructor(limit: string, ttl: number, budget?: number);"))
        self.assert_check(self.run_check(*check), False, "TS2322")

    def test_search_response_cache_generic_type_rejects_wrong_keys_and_values(self):
        source = self.root / "static/cache-usage.js"
        config = self.root / "jsconfig.json"
        config.write_text(json.dumps({"compilerOptions": {"allowJs": True, "checkJs": True, "noEmit": True,
            "strict": True, "target": "esnext"},
            "files": [str(ROOT / "typings/reader-globals.d.ts"), str(source)]}))
        check = ["node", ROOT / "node_modules/typescript/bin/tsc", "--project", config]
        prefix = '/** @type {BoundedResponseCache<{value: number}>} */ const cache = new BoundedResponseCache(2, 100);\n'
        source.write_text(prefix + 'cache.set("a", {value: 1}); cache.get("a")?.value;\n')
        self.assert_check(self.run_check(*check), True, "")
        source.write_text(prefix + 'cache.set(42, {value: 1});\n')
        self.assert_check(self.run_check(*check), False, "TS2345")
        source.write_text(prefix + 'cache.set("a", {value: "wrong"});\n')
        self.assert_check(self.run_check(*check), False, "TS2322")

    def test_search_result_identity_coverage_gate_fails_closed(self):
        paths = ["static/search/results/domain/result-identity.js", "static/search/catalog/domain/record-path.js",
                 "scripts/search/check_search_result_identity_coverage.mjs", "tests/search/baselines/test_search_stable_id_baseline.mjs", "static/app.js"]
        for path in [*paths, "scripts/check_tap_contracts.mjs"]:
            target = self.root / path
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / path, target)
        check = ["node", paths[2]]
        self.assert_check(self.run_check(*check), True, "result-identity.js")
        test = self.root / paths[3]
        source = test.read_text()
        name = 'path lookup remains lazy through early returns and Repo conversion'
        self.assertEqual(source.count("test('" + name + "'"), 1)
        test.write_text(source.replace("test('" + name + "'", "test('renamed contract'"))
        self.assert_check(self.run_check(*check), False, "passing named contracts")
        test.write_text(source.replace("test('" + name + "'", "test.skip('" + name + "'"))
        self.assert_check(self.run_check(*check), False, "passing named contracts")
        for extra in ('console.log("skipped 0"); test.skip("extra skip", () => {});',
                      'console.log("todo 0"); test.todo("extra todo");',
                      'console.log("skipped 0");', 'console.log("todo 0");'):
            test.write_text(source + "\n" + extra + "\n")
            self.assert_check(self.run_check(*check), False, "passing named contracts")
        test.write_text(source.replace("test('" + name + "', () => {", "test('" + name + "', () => { throw new Error('identity failure');"))
        self.assert_check(self.run_check(*check), False, "identity failure")
        test.unlink()
        self.assert_check(self.run_check(*check), False, "passing named contracts")
        test.write_text(source)
        gate = self.root / paths[2]
        gate_source = gate.read_text()
        include = "--test-coverage-include=**/static/search/results/domain/result-identity.js"
        self.assertEqual(gate_source.count(include), 1)
        gate.write_text(gate_source.replace(include, "--test-coverage-include=**/missing-identity.js"))
        self.assert_check(self.run_check(*check), False, "exactly one fully covered source row")

    def test_search_result_identity_declaration_matches_runtime(self):
        config = self.root / "jsconfig.json"
        declaration = self.root / "reader-globals.d.ts"
        original = (ROOT / "typings/reader-globals.d.ts").read_text()
        declaration.write_text(original)
        self.assertIn("static/search/results/domain/result-identity.js", load_type_config("jsconfig.strict.json")["files"])
        config.write_text(json.dumps({"compilerOptions": {"allowJs": True, "checkJs": True, "noEmit": True,
            "strict": True, "target": "esnext", "moduleDetection": "force"},
            "files": [str(declaration), str(ROOT / "static/search/results/domain/result-identity.js")]}))
        check = ["node", ROOT / "node_modules/typescript/bin/tsc", "--project", config]
        self.assert_check(self.run_check(*check), True, "")
        before = "declare var VoiceOfMLSearchIdentity: {getResultStableId(result: unknown): string};"
        self.assertEqual(original.count(before), 1)
        declaration.write_text(original.replace(before, before.replace("): string};", "): number};")))
        self.assert_check(self.run_check(*check), False, "TS2322")

    def test_search_result_identity_rejects_wrong_return_types(self):
        source = self.root / "static/identity-usage.js"
        config = self.root / "jsconfig.json"
        config.write_text(json.dumps({"compilerOptions": {"allowJs": True, "checkJs": True, "noEmit": True,
            "strict": True, "target": "esnext"}, "files": [str(ROOT / "typings/reader-globals.d.ts"), str(source)]}))
        check = ["node", ROOT / "node_modules/typescript/bin/tsc", "--project", config]
        source.write_text('VoiceOfMLSearchIdentity.getResultStableId(null);\n')
        self.assert_check(self.run_check(*check), True, "")
        source.write_text('VoiceOfMLSearchIdentity.getResultStableId(null, () => "");\n')
        self.assert_check(self.run_check(*check), False, "TS2554")
        source.write_text('/** @type {number} */ const id = VoiceOfMLSearchIdentity.getResultStableId(null);\n')
        self.assert_check(self.run_check(*check), False, "TS2322")

    def test_search_folder_selection_coverage_gate_fails_closed(self):
        paths = ["static/search/sidebar/domain/folder-selection.js", "scripts/search/check_search_folder_selection_coverage.mjs",
                 "tests/search/baselines/test_search_folder_selection_baseline.mjs"]
        for path in [*paths, "scripts/check_tap_contracts.mjs"]:
            target = self.root / path
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / path, target)
        check = ["node", paths[1]]
        self.assert_check(self.run_check(*check), True, "folder-selection.js")
        test = self.root / paths[2]
        source = test.read_text()
        name = "lookup projects full and partial states for every node kind"
        self.assertEqual(source.count("test('" + name + "'"), 1)
        test.write_text(source.replace("test('" + name + "'", "test('renamed contract'"))
        self.assert_check(self.run_check(*check), False, "passing named contracts")
        test.write_text(source.replace("test('" + name + "'", "test.skip('" + name + "'"))
        self.assert_check(self.run_check(*check), False, "passing named contracts")
        for extra in ('console.log("skipped 0"); test.skip("extra skip", () => {});',
                      'console.log("todo 0"); test.todo("extra todo");',
                      'console.log("skipped 0");', 'console.log("todo 0");'):
            test.write_text(source + "\n" + extra + "\n")
            self.assert_check(self.run_check(*check), False, "passing named contracts")
        test.write_text(source.replace("test('" + name + "', () => {", "test('" + name + "', () => { throw new Error('folder selection failure');"))
        self.assert_check(self.run_check(*check), False, "folder selection failure")
        test.unlink()
        self.assert_check(self.run_check(*check), False, "passing named contracts")
        test.write_text(source)
        module = self.root / paths[0]
        module_source = module.read_text()
        # An unreachable branch must drop branch coverage below the 100% floor.
        probe = "    if (!node) return { full: false, partial: false };\n"
        self.assertEqual(module_source.count(probe), 1)
        module.write_text(module_source.replace(probe, probe + "    if (node === globalThis) return { full: true, partial: true };\n"))
        self.assert_check(self.run_check(*check), False, "exactly one fully covered source row")
        module.write_text(module_source)
        gate = self.root / paths[1]
        gate_source = gate.read_text()
        include = "--test-coverage-include=**/static/search/sidebar/domain/folder-selection.js"
        self.assertEqual(gate_source.count(include), 1)
        gate.write_text(gate_source.replace(include, "--test-coverage-include=**/missing-folder-selection.js"))
        self.assert_check(self.run_check(*check), False, "exactly one fully covered source row")

    def test_search_folder_selection_declaration_matches_runtime(self):
        config = self.root / "jsconfig.json"
        declaration = self.root / "reader-globals.d.ts"
        original = (ROOT / "typings/reader-globals.d.ts").read_text()
        declaration.write_text(original)
        for name in ("jsconfig.strict.json", "jsconfig.search-exact.json", "jsconfig.check.json"):
            self.assertIn("static/search/sidebar/domain/folder-selection.js", load_type_config(name)["files"])
        config.write_text(json.dumps({"compilerOptions": {"allowJs": True, "checkJs": True, "noEmit": True,
            "strict": True, "noUncheckedIndexedAccess": True, "exactOptionalPropertyTypes": True,
            "target": "esnext", "moduleDetection": "force"},
            "files": [str(declaration), str(ROOT / "static/search/sidebar/domain/folder-selection.js")]}))
        check = ["node", ROOT / "node_modules/typescript/bin/tsc", "--project", config]
        self.assert_check(self.run_check(*check), True, "")
        before = "  folderPathCovered(path: string, subtreeSet: ReadonlySet<string>): boolean;"
        self.assertEqual(original.count(before), 1)
        declaration.write_text(original.replace(before, before.replace("): boolean;", "): string;")))
        self.assert_check(self.run_check(*check), False, "TS2322")
        state = "interface VoiceOfMLFolderSelectionState {full: boolean; partial: boolean}"
        self.assertEqual(original.count(state), 1)
        declaration.write_text(original.replace(state, "interface VoiceOfMLFolderSelectionState {full: boolean; partial: boolean; extra: string}"))
        self.assert_check(self.run_check(*check), False, "TS2741")

    def test_search_folder_selection_rejects_wrong_argument_and_return_types(self):
        source = self.root / "static/folder-selection-usage.js"
        config = self.root / "jsconfig.json"
        config.write_text(json.dumps({"compilerOptions": {"allowJs": True, "checkJs": True, "noEmit": True,
            "strict": True, "target": "esnext"}, "files": [str(ROOT / "typings/reader-globals.d.ts"), str(source)]}))
        check = ["node", ROOT / "node_modules/typescript/bin/tsc", "--project", config]
        api = "const api = VoiceOfMLSearchFolderSelection;\nconst node = {path: \"a\", children: [{path: \"a/b\"}]};\n"
        source.write_text(api + "/** @type {boolean} */ const covered = api.folderPathCovered(\"a/b\", new Set([\"a\"]));\n"
                          "const lookup = api.createFolderSelectionLookup([node], new Set(), new Set());\n"
                          "/** @type {{full: boolean, partial: boolean}} */ const state = api.folderSelectionState(node, new Set(), new Set(), lookup);\n"
                          "api.folderSelectionState(null, new Set(), new Set());\n"
                          "api.applyFolderSelectionToNode(node, document.createElement(\"div\"), new Set(), new Set(), null);\n")
        self.assert_check(self.run_check(*check), True, "")
        for usage, diagnostic in (
                ('api.folderPathCovered(1, new Set());\n', "TS2345"),
                ('api.folderPathCovered("a", new Set([1]));\n', "TS2345"),
                ('api.folderPathCovered("a");\n', "TS2554"),
                ('/** @type {string} */ const covered = api.folderPathCovered("a", new Set());\n', "TS2322"),
                ('api.createFolderSelectionLookup([{children: []}], new Set(), new Set());\n', "TS2741"),
                ('/** @type {Map<string, boolean>} */ const lookup = api.createFolderSelectionLookup([], new Set(), new Set());\n', "TS2322"),
                ('/** @type {number} */ const full = api.folderSelectionState(node, new Set(), new Set()).full;\n', "TS2322"),
                ('api.applyFolderSelectionToNode(node, {}, new Set(), new Set());\n', "TS2741"),
                ('/** @type {boolean} */ const result = api.applyFolderSelectionToNode(node, document.body, new Set(), new Set());\n', "TS2322"),
                ('api.applyFolderSelectionToNode(node, document.body, new Set(), new Set(), new Map([["a", 1]]));\n', "TS2345"),
                ('VoiceOfMLSearchFolderSelection.normalizeFolderSelection(new Set(), new Set());\n', "TS2339")):
            source.write_text(api + usage)
            self.assert_check(self.run_check(*check), False, diagnostic)

    def test_search_window_page_coverage_gate_fails_closed(self):
        paths = ["static/search/results/window/domain/page.js", "scripts/search/check_search_window_page_coverage.mjs",
                 "tests/search/baselines/test_search_window_page_baseline.mjs", "tests/search/baselines/test_search_window_page_module.mjs",
                 "tests/search/baselines/search-window-original.js.fixture", "static/app.js", "scripts/check_tap_contracts.mjs"]
        for path in paths:
            target = self.root / path
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / path, target)
        check = ["node", paths[1]]
        self.assert_check(self.run_check(*check), True, "page.js")
        test = self.root / paths[2]
        source = test.read_text()
        name = "page validation preserves getter, array and coercion evaluation order"
        self.assertEqual(source.count("test('" + name + "'"), 1)
        test.write_text(source.replace("test('" + name + "'", "test.skip('" + name + "'"))
        self.assert_check(self.run_check(*check), False, "passing named contracts")
        test.write_text(source)
        module_test = self.root / paths[3]
        module_source = module_test.read_text()
        arity_check = "    if (arguments.length >= 4) args.push(expected);"
        self.assertEqual(module_source.count(arity_check), 1)
        for replacement in ("    args.push(expected);", "    if (expected !== undefined) args.push(expected);"):
            with self.subTest(replacement=replacement):
                module_test.write_text(module_source.replace(arity_check, replacement))
                self.assert_check(self.run_check(*check), False, "malformed adapter must preserve argument counts and values")
        module_test.write_text(module_source)
        fixture = self.root / paths[4]
        original_fixture = fixture.read_text()
        fixture.write_text(original_fixture + "\n// tampered\n")
        self.assert_check(self.run_check(*check), False, "reviewed original validator changed")
        fixture.write_text(original_fixture)
        module = self.root / paths[0]
        original = module.read_text()
        probe = "    if (!data || !Array.isArray(data.results) || invalidContents(data, page, pageSize) ||\n"
        self.assertEqual(original.count(probe), 1)
        module.write_text(original.replace(probe, "    if (data === globalThis) return;\n" + probe))
        self.assert_check(self.run_check(*check), False, "exactly one fully covered source row")
        module.write_text(original)
        gate = self.root / paths[1]
        gate_source = gate.read_text()
        include = "--test-coverage-include=**/static/search/results/window/domain/page.js"
        self.assertEqual(gate_source.count(include), 1)
        gate.write_text(gate_source.replace(include, "--test-coverage-include=**/missing-window.js"))
        self.assert_check(self.run_check(*check), False, "exactly one fully covered source row")

    def assert_window_page_composition(self):
        # Production redirects only stdout into app.js; diagnostics must not
        # satisfy the assertion when the composer writes to the wrong stream.
        result = subprocess.run(["node", "scripts/build/compose_app.mjs"], cwd=self.root, text=True,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=os.environ.copy(), timeout=30)
        self.assertEqual(result.returncode, 0, result.stderr)
        module = (self.root / "static/search/results/window/domain/page.js").read_text()
        host = (self.root / "static/app.js").read_text()
        self.assertGreater(len(module), 0)
        self.assertGreater(len(host), 0)
        self.assertEqual(result.stdout.count(module), 1, "window page must occur once in composer output")
        self.assertEqual(result.stdout.count(host), 1, "host must occur once in composer output")
        self.assertLess(result.stdout.index(module), result.stdout.index(host), "window page must precede host")

    def test_search_window_page_build_contract_fails_closed(self):
        paths = ["static/index.html", "static/sw.js", "static/reader-resources.js", "scripts/build/compose_app.mjs",
                 "tests/support/shell_assets.mjs", "tests/search/build/test_search_record_path_build.mjs"]
        for path in paths:
            target = self.root / path
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / path, target)
        check = ["node", paths[-1]]
        self.assert_check(self.run_check(*check), True, "record path source and bundled shell/SW contracts preserved")
        html = self.root / paths[0]
        original_html = html.read_text()
        name = 'search/results/window/domain/page.js'
        static_base = '/search/static/'
        # Locate executable tags, not identical markup in comments or inert SVGs.
        locate = r'''
            import {readFileSync} from 'node:fs';
            import {shellScriptPaths} from './tests/support/shell_assets.mjs';
            const html = readFileSync('static/index.html', 'utf8').replace(/\r\n?/g, '\n');
            // Translate parse5's UTF-16 offsets to Python string indices.
            const index = offset => Array.from(html.slice(0, offset)).length;
            const tags = [];
            shellScriptPaths(html, process.argv[1], {onScript(path, {startOffset, endOffset}) {
              tags.push([path, index(startOffset), index(endOffset)]);
            }});
            console.log(JSON.stringify(tags));
        '''
        result = self.run_check('node', '--input-type=module', '-e', locate, static_base)
        self.assert_check(result, True, '')
        tags = json.loads(result.stdout)

        def tag_span(path):
            spans = [(start, end) for src, start, end in tags if src == path]
            self.assertEqual(len(spans), 1, path)
            return spans[0]

        def mutate_tags(*replacements):
            updated = original_html
            for (start, end), replacement in sorted(replacements, reverse=True):
                updated = updated[:start] + replacement + updated[end:]
            html.write_text(updated)

        page_span = tag_span(name)
        tag = original_html[slice(*page_span)]
        # Whitespace, a historical comment and SVG src do not change HTML loads.
        reflow = re.sub(r'^<script\s+', '<script\n  ', tag)
        comment = '<!-- ' + tag + ' -->'
        svg = '<svg>' + tag + '</svg>'
        mutate_tags((page_span, reflow + '\n' + comment + '\n' + svg))
        self.assert_check(self.run_check(*check), True, 'bundled shell/SW contracts preserved')
        for replacement in (comment, svg, tag + '\n' + tag):
            mutate_tags((page_span, replacement))
            self.assert_check(self.run_check(*check), False, 'window page source script must be present once')
        app_span = tag_span('app.js')
        app = original_html[slice(*app_span)]
        for dependency in (name, 'reader-resources.js'):
            with self.subTest(dependency=dependency):
                span = tag_span(dependency)
                script = original_html[slice(*span)]
                mutate_tags((span, ''), (app_span, app + '\n' + script))
                self.assert_check(self.run_check(*check), False, f'{dependency} must load before app.js')
                mutate_tags((span, script[:7] + ' async' + script[7:]))
                self.assert_check(self.run_check(*check), False, f'{dependency} must be an ordered classic script')
        mutate_tags((page_span, tag[:7] + ' defer' + tag[7:]))
        self.assert_check(self.run_check(*check), False, 'blocking script would execute before a deferred dependency')
        html.write_text(original_html.replace('<head>', '<head><base href="/wrong/">', 1))
        self.assert_check(self.run_check(*check), False, 'bundled shell must contain only the application script')
        html.write_text(original_html)
        worker = self.root / paths[1]
        original_worker = worker.read_text()
        worker.write_text(f'// Old precache path: "{static_base}{name}"\n' + original_worker)
        self.assert_check(self.run_check(*check), True, 'bundled shell/SW contracts preserved')
        install_entries = 'PRECACHE_URLS.map(revalidatedRequest)'
        self.assertEqual(original_worker.count(install_entries), 1)
        # Exercise raw strings as well as Request objects in the release install.
        for entry in (json.dumps(static_base + name), json.dumps('./static/' + name),
                      f'new Request("./static/../static/{name}?v=1#asset")'):
            with self.subTest(precache=entry):
                worker.write_text(original_worker.replace(install_entries, f'[...{install_entries}, {entry}]'))
                self.assert_check(self.run_check(*check), False, 'must not be individually precached in production')
        for entries in (f'PRECACHE_URLS.filter(url => url !== "{static_base}{name}").map(revalidatedRequest)',
                        f'[...{install_entries}, new Request("{static_base}{name}")]'):
            with self.subTest(dev_precache=entries):
                # Omit the window page or add it twice, only in the source install.
                worker.write_text(original_worker.replace(install_entries,
                    f'(READER_SHELL_INTEGRITY === "development" ? {entries} : {install_entries})'))
                self.assert_check(self.run_check(*check), False, f'{name} must be precached once in development')
        worker.write_text(original_worker)
        compose = self.root / paths[3]
        original_compose = compose.read_text()
        dependency = 'resources.searchHostFiles'
        self.assertEqual(original_compose.count(dependency), 1)
        compose.write_text(original_compose.replace(dependency, f'{dependency}.filter(file => file !== "{name}")'))
        self.assert_check(self.run_check(*check), False, "bundled shell must contain only the application script")
        compose.write_text(original_compose)
        resources = self.root / paths[2]
        original_resources = resources.read_text()
        resource = '      "search/results/window/domain/page.js",\n'
        self.assertEqual(original_resources.count(resource), 1)
        resources.write_text(original_resources.replace(resource, ""))
        self.assert_check(self.run_check(*check), False, "bundled shell must contain only the application script")
        resources.write_text(original_resources)

        # Execute the actual CLI on its complete production inputs, not just its
        # exported dependency metadata. The deploy job consumes stdout as app.js.
        shutil.copytree(ROOT / "static", self.root / "static", dirs_exist_ok=True)
        self.assert_window_page_composition()
        emit = '[...APP_DEPENDENCIES, "app.js"]'
        self.assertEqual(original_compose.count(emit), 1)
        compose.write_text(original_compose.replace(emit,
            '[...APP_DEPENDENCIES.filter(file => file !== "search/results/window/domain/page.js"), "app.js"]'))
        with self.assertRaisesRegex(AssertionError, "window page must occur once in composer output"):
            self.assert_window_page_composition()
        compose.write_text(original_compose.replace(emit,
            '[...APP_DEPENDENCIES, "app.js", "search/results/window/domain/page.js"]'))
        with self.assertRaisesRegex(AssertionError, "window page must occur once in composer output"):
            self.assert_window_page_composition()
        compose.write_text(original_compose.replace(emit, '["app.js", ...APP_DEPENDENCIES]'))
        with self.assertRaisesRegex(AssertionError, "window page must precede host"):
            self.assert_window_page_composition()
        output = "process.stdout.write("
        self.assertEqual(original_compose.count(output), 1)
        compose.write_text(original_compose.replace(output, "process.stderr.write("))
        with self.assertRaisesRegex(AssertionError, "window page must occur once in composer output"):
            self.assert_window_page_composition()

    def test_search_window_page_strict_type_contract(self):
        for name in ("jsconfig.strict.json", "jsconfig.search-exact.json", "jsconfig.check.json"):
            self.assertIn("static/search/results/window/domain/page.js", load_type_config(name)["files"])
        declaration = self.root / "reader-globals.d.ts"
        original = (ROOT / "typings/reader-globals.d.ts").read_text()
        declaration.write_text(original)
        config = self.root / "jsconfig.json"
        config.write_text(json.dumps({"compilerOptions": {"allowJs": True, "checkJs": True, "noEmit": True,
            "strict": True, "noUncheckedIndexedAccess": True, "exactOptionalPropertyTypes": True,
            "target": "esnext", "moduleDetection": "force"},
            "files": [str(declaration), str(ROOT / "static/search/results/window/domain/page.js")]}))
        check = ["node", ROOT / "node_modules/typescript/bin/tsc", "--project", config]
        self.assert_check(self.run_check(*check), True, "")
        before = "  validate(data: VoiceOfMLSearchWindowPageData | null | undefined, page: number, pageSize: number, expected?: VoiceOfMLSearchWindowExpected | null | undefined): void;"
        self.assertEqual(original.count(before), 1)
        declaration.write_text(original.replace(before, before.replace("): void;", "): number;")))
        self.assert_check(self.run_check(*check), False, "TS2322")
        declaration.write_text(original)
        usage = self.root / "static/search-window-page-usage.js"
        config.write_text(json.dumps({"compilerOptions": {"allowJs": True, "checkJs": True, "noEmit": True,
            "strict": True, "target": "esnext"}, "files": [str(declaration), str(usage)]}))
        usage.write_text('VoiceOfMLSearchWindowPage.validate({results: [], page: 1, page_size: 10, total: "bad"}, 1, 10);\n')
        self.assert_check(self.run_check(*check), False, "TS2322")

    def test_search_window_page_test_types_fail_closed(self):
        config_name = "jsconfig.window-page-tests.json"
        config = load_type_config(config_name)
        options = config["compilerOptions"]
        for option in ("allowJs", "checkJs", "noEmit", "strict", "noUncheckedIndexedAccess", "exactOptionalPropertyTypes"):
            self.assertIs(options.get(option), True, option)
        for option in ("noImplicitAny", "strictNullChecks", "strictFunctionTypes", "strictBindCallApply",
                       "strictPropertyInitialization", "strictBuiltinIteratorReturn", "alwaysStrict", "useUnknownInCatchVariables"):
            self.assertIsNot(options.get(option), False, option)
        for option in ("skipLibCheck", "skipDefaultLibCheck", "noCheck"):
            self.assertFalse(options.get(option, False), option)
        for option in ("typeRoots", "paths"):
            self.assertNotIn(option, options)
        self.assertNotIn("extends", config)
        self.assertEqual(options.get("types"), ["node"])
        self.assertEqual(options.get("target"), "esnext")
        self.assertEqual(options.get("module"), "esnext")
        self.assertEqual(options.get("moduleResolution"), "bundler")
        expected_files = {
            "typings/reader-globals.d.ts",
            "static/search/results/window/domain/page.js",
            "scripts/check_tap_contracts.mjs",
            "scripts/search/check_search_window_page_coverage.mjs",
            "tests/search/baselines/test_search_window_page_baseline.mjs",
            "tests/search/baselines/test_search_window_page_module.mjs",
        }
        self.assertEqual(set(config["files"]), expected_files)
        self.assertEqual(len(config["files"]), len(expected_files))
        package = json.loads((ROOT / "package.json").read_text())
        lock = json.loads((ROOT / "package-lock.json").read_text())
        self.assertEqual(package["devDependencies"].get("@types/node"), "26.6.12")
        self.assertNotIn("@types/node", package.get("dependencies", {}))
        self.assertEqual(lock["packages"][""]["devDependencies"].get("@types/node"), "26.6.12")
        self.assertEqual(lock["packages"]["node_modules/@types/node"]["version"], "26.6.12")
        self.assertEqual(lock["packages"]["node_modules/undici-types"]["version"], "8.9.0")
        self.assertIn("tsc --project config/types/" + config_name, package["scripts"]["types"].split(" && "))
        for relative in expected_files:
            target = self.root / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / relative, target)
        (self.root / config_name).write_text(json.dumps(config))
        check = ["node", ROOT / "node_modules/typescript/bin/tsc", "--project", config_name, "--pretty", "false"]
        self.assert_check(self.run_check(*check), True, "")

        baseline = "tests/search/baselines/test_search_window_page_baseline.mjs"
        module = "tests/search/baselines/test_search_window_page_module.mjs"
        gate = "scripts/search/check_search_window_page_coverage.mjs"
        tap = "scripts/check_tap_contracts.mjs"
        production = "static/search/results/window/domain/page.js"
        declaration = "typings/reader-globals.d.ts"
        probes = [
            (baseline, "\nfunction windowBaselineProbe(value) { return value; }\n", "TS7006"),
            (module, "\nfunction windowModuleProbe(value) { return value; }\n", "TS7006"),
            (gate, "\nspawnSync(process.execPath, [], {encoding: 123});\n", "TS2769"),
            (gate, "\nfunction windowGateProbe(value) { return value; }\n", "TS7006"),
            (tap, '\nhasPassingTapContracts(123, [{name: "contract"}]);\n', "TS2345"),
            (tap, "\nfunction windowTapProbe(value) { return value; }\n", "TS7006"),
            (production, '\n  /** @type {number} */ const windowProductionProbe = "bad";\n', "TS2322"),
            (declaration, '\ndeclare const windowDeclarationProbe: MissingWindowDeclarationType;\n', "TS2304"),
            (baseline, '\npage({total: "bad"});\n', "TS2322"),
            (baseline, '\ncompare(() => [page(), "bad", 2, null]);\n', "TS2322"),
            (baseline, '\ncompare(() => [page(), 1, "bad", null]);\n', "TS2322"),
            (module, '\nvalidateMalformed({}, "bad", 2);\n', "TS2345"),
            (module, '\nvalidateMalformed({}, 1, "bad");\n', "TS2345"),
            (module, '\nvalidateMalformed({}, 1, 2, {total: "bad"});\n', "TS2322"),
            (module, '\nvalidateMalformed({}, 1, 2, {total: 3, generation: 42});\n', "TS2322"),
            (module, '\nvalidate({results: [], page: 1, page_size: 2, total: "bad"}, 1, 2);\n', "TS2322"),
        ]
        for relative, addition, diagnostic in probes:
            with self.subTest(file=relative, addition=addition):
                target = self.root / relative
                original = target.read_text()
                try:
                    target.write_text(original + addition)
                    result = self.run_check(*check)
                    self.assert_check(result, False, diagnostic)
                    errors = [line for line in result.stdout.splitlines() if "error TS" in line]
                    self.assertEqual(len(errors), 1, result.stdout)
                    self.assertIn(f"error {diagnostic}:", errors[0], result.stdout)
                finally:
                    target.write_text(original)
        self.assert_check(self.run_check(*check), True, "")

    def test_search_recovery_coverage_gate_fails_closed(self):
        paths = ["static/search/results/domain/recovery.js", "scripts/search/check_search_recovery_coverage.mjs",
                 "tests/search/baselines/test_search_recovery_baseline.mjs", "tests/search/baselines/test_search_recovery_module.mjs",
                 "tests/search/baselines/search-recovery-original.js.fixture", "static/app.js", "scripts/check_tap_contracts.mjs"]
        for path in paths:
            target = self.root / path
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / path, target)
        check = ["node", paths[1]]
        self.assert_check(self.run_check(*check), True, "recovery.js")
        test = self.root / paths[2]
        source = test.read_text()
        name = "recovery getter reads and error propagation remain observable"
        self.assertEqual(source.count("test('" + name + "'"), 1)
        test.write_text(source.replace("test('" + name + "'", "test.skip('" + name + "'"))
        self.assert_check(self.run_check(*check), False, "passing named contracts")
        test.write_text(source)
        fixture = self.root / paths[4]
        original_fixture = fixture.read_text()
        fixture.write_text(original_fixture + "\n// tampered\n")
        self.assert_check(self.run_check(*check), False, "reviewed original classifier changed")
        fixture.write_text(original_fixture)
        module = self.root / paths[0]
        original = module.read_text()
        probe = "    if (!error || error.name === \"AbortError\") return false;\n"
        self.assertEqual(original.count(probe), 1)
        module.write_text(original.replace(probe, probe + "    if (error === globalThis) return false;\n"))
        self.assert_check(self.run_check(*check), False, "exactly one fully covered source row")
        module.write_text(original)
        gate = self.root / paths[1]
        gate_source = gate.read_text()
        include = "--test-coverage-include=**/static/search/results/domain/recovery.js"
        self.assertEqual(gate_source.count(include), 1)
        gate.write_text(gate_source.replace(include, "--test-coverage-include=**/missing-recovery.js"))
        self.assert_check(self.run_check(*check), False, "exactly one fully covered source row")

    def test_search_recovery_strict_type_contract(self):
        for name in ("jsconfig.strict.json", "jsconfig.search-exact.json", "jsconfig.check.json"):
            self.assertIn("static/search/results/domain/recovery.js", load_type_config(name)["files"])
        declaration = self.root / "reader-globals.d.ts"
        original = (ROOT / "typings/reader-globals.d.ts").read_text()
        declaration.write_text(original)
        config = self.root / "jsconfig.json"
        config.write_text(json.dumps({"compilerOptions": {"allowJs": True, "checkJs": True, "noEmit": True,
            "strict": True, "noUncheckedIndexedAccess": True, "exactOptionalPropertyTypes": True,
            "target": "esnext", "moduleDetection": "force"},
            "files": [str(declaration), str(ROOT / "static/search/results/domain/recovery.js")]}))
        check = ["node", ROOT / "node_modules/typescript/bin/tsc", "--project", config]
        self.assert_check(self.run_check(*check), True, "")
        before = "  isRecoverable(error: {name?: string | undefined; status?: number | undefined; code?: string | undefined; message?: string | undefined} | null | undefined): boolean;"
        self.assertEqual(original.count(before), 1)
        declaration.write_text(original.replace(before, before.replace("): boolean;", "): number;")))
        self.assert_check(self.run_check(*check), False, "TS2322")
        declaration.write_text(original)
        usage = self.root / "static/search-recovery-usage.js"
        config.write_text(json.dumps({"compilerOptions": {"allowJs": True, "checkJs": True, "noEmit": True,
            "strict": True, "target": "esnext"}, "files": [str(declaration), str(usage)]}))
        usage.write_text('VoiceOfMLSearchRecovery.isRecoverable({status: "503"});\n')
        self.assert_check(self.run_check(*check), False, "TS2322")

    def test_sidebar_markup_coverage_gate_fails_closed(self):
        paths = ["static/search/sidebar/presentation/markup.js", "scripts/search/check_sidebar_markup_coverage.mjs",
                 "tests/search/baselines/test_sidebar_markup_baseline.mjs", "tests/search/baselines/test_sidebar_markup_differential.mjs",
                 "tests/search/baselines/test_sidebar_markup_module.mjs", "tests/search/baselines/sidebar-original-render.js.fixture",
                 "static/search/sidebar/presentation/directory.js",
                 "static/app.js", "scripts/check_tap_contracts.mjs"]
        for path in paths:
            target = self.root / path
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / path, target)
        if (ROOT / "pyrightconfig.json").exists():
            shutil.copyfile(ROOT / "pyrightconfig.json", self.root / "pyrightconfig.json")
        check = ["node", paths[1]]
        self.assert_check(self.run_check(*check), True, "markup.js")
        test = self.root / paths[3]
        source = test.read_text()
        name = "object-valued escaped labels preserve coercion and callback order"
        self.assertEqual(source.count("test('" + name + "'"), 1)
        test.write_text(source.replace("test('" + name + "'", "test.skip('" + name + "'"))
        self.assert_check(self.run_check(*check), False, "passing named contracts")
        test.write_text(source)
        fixture = self.root / paths[5]
        original_fixture = fixture.read_text()
        fixture.write_text(original_fixture + "\n// tampered\n")
        self.assert_check(self.run_check(*check), False, "reviewed original renderer changed")
        fixture.write_text(original_fixture)
        module = self.root / paths[0]
        original = module.read_text()
        probe = "function browserMarkup(data, repo, path, ports) {\n"
        self.assertEqual(original.count(probe), 1)
        module.write_text(original.replace(probe, probe + "  if (data === globalThis) return '';\n"))
        self.assert_check(self.run_check(*check), False, "exactly one fully covered source row")
        module.write_text(original)
        gate = self.root / paths[1]
        gate_source = gate.read_text()
        include = "--test-coverage-include=**/static/search/sidebar/presentation/markup.js"
        self.assertEqual(gate_source.count(include), 1)
        gate.write_text(gate_source.replace(include, "--test-coverage-include=**/missing-sidebar.js"))
        self.assert_check(self.run_check(*check), False, "exactly one fully covered source row")

    def test_sidebar_markup_strict_type_contract(self):
        for name in ("jsconfig.strict.json", "jsconfig.search-exact.json", "jsconfig.check.json"):
            self.assertIn("static/search/sidebar/presentation/markup.js", load_type_config(name)["files"])
        declaration = self.root / "reader-globals.d.ts"
        original = (ROOT / "typings/reader-globals.d.ts").read_text()
        declaration.write_text(original)
        config = self.root / "jsconfig.json"
        config.write_text(json.dumps({"compilerOptions": {"allowJs": True, "checkJs": True, "noEmit": True,
            "strict": True, "noUncheckedIndexedAccess": True, "exactOptionalPropertyTypes": True,
            "target": "esnext", "moduleDetection": "force"},
            "files": [str(declaration), str(ROOT / "static/search/sidebar/presentation/markup.js")]}))
        check = ["node", ROOT / "node_modules/typescript/bin/tsc", "--project", config]
        self.assert_check(self.run_check(*check), True, "")
        before = '  browserMarkup(data: VoiceOfMLSidebarEntries, repo: string, path: string, ports: VoiceOfMLSidebarPorts): string;'
        self.assertEqual(original.count(before), 1)
        declaration.write_text(original.replace(before, before.replace("): string;", "): number;")))
        self.assert_check(self.run_check(*check), False, "TS2322")
        declaration.write_text(original)
        usage = self.root / "static/sidebar-usage.js"
        config.write_text(json.dumps({"compilerOptions": {"allowJs": True, "checkJs": True, "noEmit": True,
            "strict": True, "target": "esnext"}, "files": [str(declaration), str(usage)]}))
        usage.write_text('VoiceOfMLSearchSidebarRender.browserMarkup({}, "r", "p", "other");\n')
        self.assert_check(self.run_check(*check), False, "TS2345")
        usage.write_text('VoiceOfMLSearchSidebarRender.browserMarkup({}, "r", "p", "pages", {});\n')
        self.assert_check(self.run_check(*check), False, "TS2554")

    def test_search_view_key_coverage_gate_fails_closed(self):
        paths = ["static/search/positions/domain/view-key.js", "scripts/search/check_search_view_key_coverage.mjs",
                 "tests/search/baselines/test_search_view_key_baseline.mjs", "tests/search/baselines/test_search_view_key_module.mjs",
                 "static/app.js", "scripts/check_tap_contracts.mjs", "static/search/shared/domain/stable-stringify.js"]
        for path in paths:
            target = self.root / path
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / path, target)
        # Docker's static-gate stage omits Dockerfile but copies this Space-only project.
        if (ROOT / "pyrightconfig.json").exists():
            shutil.copyfile(ROOT / "pyrightconfig.json", self.root / "pyrightconfig.json")
        check = ["node", paths[1]]
        self.assert_check(self.run_check(*check), True, "view-key.js")
        test = self.root / paths[2]
        source = test.read_text()
        name = "a reentrant filter getter cannot make an old memo a hit"
        self.assertEqual(source.count("test('" + name + "'"), 1)
        test.write_text(source.replace("test('" + name + "'", "test.skip('" + name + "'"))
        self.assert_check(self.run_check(*check), False, "passing named contracts")
        test.write_text(source.replace("test('" + name + "', () => {", "test('" + name + "', () => { throw new Error('view key failure');"))
        self.assert_check(self.run_check(*check), False, "view key failure")
        test.unlink()
        self.assert_check(self.run_check(*check), False, "passing named contracts")
        test.write_text(source)
        module = self.root / paths[0]
        original = module.read_text()
        probe = "    const {state, surface, getSort} = getSource();\n"
        self.assertEqual(original.count(probe), 1)
        module.write_text(original.replace(probe, probe + "    if (state === globalThis) throw new Error('unreachable');\n"))
        self.assert_check(self.run_check(*check), False, "exactly one fully covered source row")
        module.write_text(original)
        gate = self.root / paths[1]
        gate_source = gate.read_text()
        include = "--test-coverage-include=**/static/search/positions/domain/view-key.js"
        self.assertEqual(gate_source.count(include), 1)
        gate.write_text(gate_source.replace(include, "--test-coverage-include=**/missing-view-key.js"))
        self.assert_check(self.run_check(*check), False, "exactly one fully covered source row")

    def test_search_view_key_strict_type_contract(self):
        for name in ("jsconfig.strict.json", "jsconfig.search-exact.json", "jsconfig.check.json"):
            self.assertIn("static/search/positions/domain/view-key.js", load_type_config(name)["files"])
        declaration = self.root / "reader-globals.d.ts"
        original = (ROOT / "typings/reader-globals.d.ts").read_text()
        declaration.write_text(original)
        config = self.root / "jsconfig.json"
        config.write_text(json.dumps({"compilerOptions": {"allowJs": True, "checkJs": True, "noEmit": True,
            "strict": True, "noUncheckedIndexedAccess": True, "exactOptionalPropertyTypes": True,
            "target": "esnext", "moduleDetection": "force"},
            "files": [str(declaration), str(ROOT / "static/search/positions/domain/view-key.js")]}))
        check = ["node", ROOT / "node_modules/typescript/bin/tsc", "--project", config]
        self.assert_check(self.run_check(*check), True, "")
        before = "    getEncoder: () => (projection: VoiceOfMLSearchViewProjection) => string): VoiceOfMLSearchViewMemo;"
        self.assertEqual(original.count(before), 1)
        declaration.write_text(original.replace(before, before.replace("): VoiceOfMLSearchViewMemo;", "): number;")))
        self.assert_check(self.run_check(*check), False, "TS2322")
        declaration.write_text(original)
        usage = self.root / "static/view-key-usage.js"
        config.write_text(json.dumps({"compilerOptions": {"allowJs": True, "checkJs": True, "noEmit": True,
            "strict": True, "target": "esnext"}, "files": [str(declaration), str(usage)]}))
        usage.write_text('VoiceOfMLSearchViewKey.resolve(1, () => null, () => () => false, () => JSON.stringify);\n')
        self.assert_check(self.run_check(*check), False, "TS2345")

    def test_search_stable_stringify_coverage_gate_fails_closed(self):
        paths = ["static/search/shared/domain/stable-stringify.js", "scripts/search/check_search_stable_stringify_coverage.mjs",
                 "tests/search/baselines/test_search_stable_stringify_baseline.mjs", "static/app.js",
                 "scripts/check_tap_contracts.mjs"]
        for path in paths:
            target = self.root / path
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / path, target)
        check = ["node", paths[1]]
        self.assert_check(self.run_check(*check), True, "stable-stringify.js")
        test = self.root / paths[2]
        source = test.read_text()
        name = "property access order and exception propagation remain observable"
        self.assertEqual(source.count("test('" + name + "'"), 1)
        test.write_text(source.replace("test('" + name + "'", "test.skip('" + name + "'"))
        self.assert_check(self.run_check(*check), False, "passing named contracts")
        test.write_text(source.replace("test('" + name + "', () => {", "test('" + name + "', () => { throw new Error('canonical failure');"))
        self.assert_check(self.run_check(*check), False, "canonical failure")
        test.unlink()
        self.assert_check(self.run_check(*check), False, "passing named contracts")
        test.write_text(source)
        module = self.root / paths[0]
        original = module.read_text()
        probe = "    if (value && typeof value === \"object\") {\n"
        self.assertEqual(original.count(probe), 1)
        module.write_text(original.replace(probe, probe + "      if (value === globalThis) return '{}';\n"))
        self.assert_check(self.run_check(*check), False, "exactly one fully covered source row")
        module.write_text(original)
        gate = self.root / paths[1]
        gate_source = gate.read_text()
        include = "--test-coverage-include=**/static/search/shared/domain/stable-stringify.js"
        self.assertEqual(gate_source.count(include), 1)
        gate.write_text(gate_source.replace(include, "--test-coverage-include=**/missing-canonical.js"))
        self.assert_check(self.run_check(*check), False, "exactly one fully covered source row")

    def test_search_stable_stringify_strict_type_contract(self):
        for name in ("jsconfig.strict.json", "jsconfig.search-exact.json", "jsconfig.check.json"):
            self.assertIn("static/search/shared/domain/stable-stringify.js", load_type_config(name)["files"])
        declaration = self.root / "reader-globals.d.ts"
        original = (ROOT / "typings/reader-globals.d.ts").read_text()
        declaration.write_text(original)
        config = self.root / "jsconfig.json"
        config.write_text(json.dumps({"compilerOptions": {"allowJs": True, "checkJs": True, "noEmit": True,
            "strict": True, "noUncheckedIndexedAccess": True, "exactOptionalPropertyTypes": True,
            "target": "esnext", "moduleDetection": "force"},
            "files": [str(declaration), str(ROOT / "static/search/shared/domain/stable-stringify.js")]}))
        check = ["node", ROOT / "node_modules/typescript/bin/tsc", "--project", config]
        self.assert_check(self.run_check(*check), True, "")
        before = "  stableStringify(value: unknown, getVisit: () => (value: unknown) => string | undefined): string | undefined;"
        self.assertEqual(original.count(before), 1)
        declaration.write_text(original.replace(before, before.replace(": string | undefined;", ": number;")))
        self.assert_check(self.run_check(*check), False, "TS2322")
        declaration.write_text(original)
        usage = self.root / "static/canonical-usage.js"
        config.write_text(json.dumps({"compilerOptions": {"allowJs": True, "checkJs": True, "noEmit": True,
            "strict": True, "target": "esnext"}, "files": [str(declaration), str(usage)]}))
        usage.write_text('VoiceOfMLSearchCanonical.stableStringify({}, () => value => JSON.stringify(value));\n')
        self.assert_check(self.run_check(*check), True, "")
        usage.write_text('VoiceOfMLSearchCanonical.stableStringify({}, 1);\n')
        self.assert_check(self.run_check(*check), False, "TS2345")

    def test_search_height_index_coverage_gate_fails_closed(self):
        paths = ["static/search/results/virtual/domain/height-index.js", "scripts/search/check_search_height_index_coverage.mjs",
                 "tests/search/baselines/test_search_height_index_baseline.mjs"]
        for path in [*paths, "scripts/check_tap_contracts.mjs"]:
            target = self.root / path
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / path, target)
        check = ["node", paths[1]]
        self.assert_check(self.run_check(*check), True, "height-index.js")
        test = self.root / paths[2]
        source = test.read_text()
        name = "sparse trees store per-row deltas over the shared base"
        self.assertEqual(source.count("test('" + name + "'"), 1)
        test.write_text(source.replace("test('" + name + "'", "test('renamed contract'"))
        self.assert_check(self.run_check(*check), False, "passing named contracts")
        test.write_text(source.replace("test('" + name + "'", "test.skip('" + name + "'"))
        self.assert_check(self.run_check(*check), False, "passing named contracts")
        test.write_text(source.replace("test('" + name + "', () => {", "test('" + name + "', () => { throw new Error('height index failure');"))
        self.assert_check(self.run_check(*check), False, "height index failure")
        test.unlink()
        self.assert_check(self.run_check(*check), False, "passing named contracts")
        test.write_text(source)
        module = self.root / paths[0]
        module_source = module.read_text()
        # An unreachable branch must drop branch coverage below the 100% floor.
        probe = "    if (state.sparseHeights) {\n"
        self.assertEqual(module_source.count(probe), 1)
        module.write_text(module_source.replace(probe, probe + "      if (state.heights === globalThis) return [];\n"))
        self.assert_check(self.run_check(*check), False, "exactly one fully covered source row")
        module.write_text(module_source)
        gate = self.root / paths[1]
        gate_source = gate.read_text()
        include = "--test-coverage-include=**/static/search/results/virtual/domain/height-index.js"
        self.assertEqual(gate_source.count(include), 1)
        gate.write_text(gate_source.replace(include, "--test-coverage-include=**/missing-height-index.js"))
        self.assert_check(self.run_check(*check), False, "exactly one fully covered source row")

    def test_search_height_index_declaration_matches_runtime(self):
        config = self.root / "jsconfig.json"
        declaration = self.root / "reader-globals.d.ts"
        original = (ROOT / "typings/reader-globals.d.ts").read_text()
        declaration.write_text(original)
        for name in ("jsconfig.strict.json", "jsconfig.search-exact.json", "jsconfig.check.json"):
            self.assertIn("static/search/results/virtual/domain/height-index.js", load_type_config(name)["files"])
        config.write_text(json.dumps({"compilerOptions": {"allowJs": True, "checkJs": True, "noEmit": True,
            "strict": True, "noUncheckedIndexedAccess": True, "exactOptionalPropertyTypes": True,
            "target": "esnext", "moduleDetection": "force"},
            "files": [str(declaration), str(ROOT / "static/search/results/virtual/domain/height-index.js")]}))
        check = ["node", ROOT / "node_modules/typescript/bin/tsc", "--project", config]
        self.assert_check(self.run_check(*check), True, "")
        before = "  totalHeight(state: VoiceOfMLHeightIndexState): number;"
        self.assertEqual(original.count(before), 1)
        declaration.write_text(original.replace(before, before.replace("): number;", "): string;")))
        self.assert_check(self.run_check(*check), False, "TS2322")
        field = "  heightsDirty: boolean;"
        self.assertEqual(original.count(field), 1)
        declaration.write_text(original.replace(field, "  heightsDirty: string;"))
        self.assert_check(self.run_check(*check), False, "TS2322")

    def test_search_height_index_rejects_wrong_argument_and_return_types(self):
        source = self.root / "static/height-index-usage.js"
        config = self.root / "jsconfig.json"
        config.write_text(json.dumps({"compilerOptions": {"allowJs": True, "checkJs": True, "noEmit": True,
            "strict": True, "target": "esnext"}, "files": [str(ROOT / "typings/reader-globals.d.ts"), str(source)]}))
        check = ["node", ROOT / "node_modules/typescript/bin/tsc", "--project", config]
        api = "const api = VoiceOfMLSearchHeightIndex;\nconst state = {heights: [1], heightTree: [], heightsDirty: true, sparseHeights: false, heightBase: 60};\n"
        source.write_text(api + "/** @type {number} */ const total = api.totalHeight(state);\n"
                          "const tree = api.ensureTree(state);\n"
                          "const grown = api.extendTree(state, 0);\n"
                          "api.fenwickAdd(tree, 1, 2);\n")
        self.assert_check(self.run_check(*check), True, "")
        for usage, diagnostic in (
                ('api.totalHeight({heights: []});\n', "TS2739"),
                ('api.totalHeight();\n', "TS2554"),
                ('/** @type {string} */ const total = api.totalHeight(state);\n', "TS2322"),
                ('/** @type {string} */ const grown = api.extendTree(state, 0);\n', "TS2322"),
                ('api.extendTree(state);\n', "TS2554"),
                ('api.fenwickAdd([], "1", 2);\n', "TS2345"),
                ('api.offsetOf(state, "1");\n', "TS2345"),
                ('api.indexAt(state, null);\n', "TS2345")):
            source.write_text(api + usage)
            self.assert_check(self.run_check(*check), False, diagnostic)

    def test_search_response_validation_coverage_gate_fails_closed(self):
        paths = ["static/search/requests/domain/response-validation.js", "scripts/search/check_search_response_validation_coverage.mjs",
                 "tests/search/baselines/test_search_response_validation_baseline.mjs", "static/app.js"]
        for path in [*paths, "scripts/check_tap_contracts.mjs"]:
            target = self.root / path
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / path, target)
        check = ["node", paths[1]]
        self.assert_check(self.run_check(*check), True, "response-validation.js")
        test = self.root / paths[2]
        source = test.read_text()
        name = 'complete, final, empty and past-end pages preserve exact cardinality'
        self.assertEqual(source.count("test('" + name + "'"), 1)
        test.write_text(source.replace("test('" + name + "'", "test('renamed contract'"))
        self.assert_check(self.run_check(*check), False, "passing named contracts")
        test.write_text(source.replace("test('" + name + "'", "test.skip('" + name + "'"))
        self.assert_check(self.run_check(*check), False, "passing named contracts")
        for extra in ('console.log("skipped 0"); test.skip("extra skip", () => {});',
                      'console.log("todo 0"); test.todo("extra todo");',
                      'console.log("skipped 0");', 'console.log("todo 0");'):
            test.write_text(source + "\n" + extra + "\n")
            self.assert_check(self.run_check(*check), False, "passing named contracts")
        test.write_text(source.replace("test('" + name + "', () => {",
                                       "test('" + name + "', () => { throw new Error('contract failure');"))
        self.assert_check(self.run_check(*check), False, "contract failure")
        test.unlink()
        self.assert_check(self.run_check(*check), False, "passing named contracts")
        test.write_text(source)
        gate = self.root / paths[1]
        gate_source = gate.read_text()
        include = "--test-coverage-include=**/static/search/requests/domain/response-validation.js"
        self.assertEqual(gate_source.count(include), 1)
        gate.write_text(gate_source.replace(include, "--test-coverage-include=**/missing-validator.js"))
        self.assert_check(self.run_check(*check), False, "exactly one fully covered source row")

    def test_search_response_validation_declaration_matches_runtime(self):
        config = self.root / "jsconfig.json"
        declaration = self.root / "reader-globals.d.ts"
        original = (ROOT / "typings/reader-globals.d.ts").read_text()
        declaration.write_text(original)
        self.assertIn("static/search/requests/domain/response-validation.js", load_type_config("jsconfig.strict.json")["files"])
        config.write_text(json.dumps({"compilerOptions": {"allowJs": True, "checkJs": True, "noEmit": True,
            "strict": True, "target": "esnext", "moduleDetection": "force"},
            "files": [str(declaration), str(ROOT / "static/search/requests/domain/response-validation.js")]}))
        check = ["node", ROOT / "node_modules/typescript/bin/tsc", "--project", config]
        self.assert_check(self.run_check(*check), True, "")
        for before, after in [("expectedPage: number, expectedPageSize: number): unknown",
                               "expectedPage: string, expectedPageSize: number): unknown"),
                              ("expectedPage: number, expectedPageSize: number): unknown",
                               "expectedPage: number, expectedPageSize: number): boolean")]:
            self.assertEqual(original.count(before), 1)
            declaration.write_text(original.replace(before, after))
            self.assert_check(self.run_check(*check), False, "TS2322")

    def test_search_response_validation_rejects_wrong_argument_types(self):
        source = self.root / "static/validation-usage.js"
        config = self.root / "jsconfig.json"
        config.write_text(json.dumps({"compilerOptions": {"allowJs": True, "checkJs": True, "noEmit": True,
            "strict": True, "target": "esnext"},
            "files": [str(ROOT / "typings/reader-globals.d.ts"), str(source)]}))
        check = ["node", ROOT / "node_modules/typescript/bin/tsc", "--project", config]
        source.write_text('VoiceOfMLSearchValidation.isValidSearchResponse(null, 1, 2);\n')
        self.assert_check(self.run_check(*check), True, "")
        source.write_text('VoiceOfMLSearchValidation.isValidSearchResponse(null, "1", 2);\n')
        self.assert_check(self.run_check(*check), False, "TS2345")
        source.write_text('VoiceOfMLSearchValidation.isValidSearchResponse(null, 1, {});\n')
        self.assert_check(self.run_check(*check), False, "TS2345")
        source.write_text('/** @type {number} */ const value = VoiceOfMLSearchValidation.isValidSearchResponse(null, 1, 2);\n')
        self.assert_check(self.run_check(*check), False, "TS2322")
        source.write_text('/** @type {boolean} */ const value = VoiceOfMLSearchValidation.isValidSearchResponse(null, 1, 2);\n')
        self.assert_check(self.run_check(*check), False, "TS2322")
        source.write_text('const value = VoiceOfMLSearchValidation.isValidSearchResponse(null, 1, 2);\n'
                          'if (typeof value === "boolean") { /** @type {boolean} */ const checked = value; }\n')
        self.assert_check(self.run_check(*check), True, "")

    def test_search_file_types_coverage_gate_fails_closed(self):
        paths = ["static/search/catalog/domain/file-types.js", "scripts/search/check_search_file_types_coverage.mjs",
                 "tests/search/baselines/test_search_extension_inventory_baseline.mjs", "static/app.js"]
        for path in [*paths, "scripts/check_tap_contracts.mjs"]:
            target = self.root / path
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / path, target)
        check = ["node", paths[1]]
        self.assert_check(self.run_check(*check), True, "file-types.js")
        test = self.root / paths[2]
        original = test.read_text()
        for extra in ('console.log("skipped 0"); test.skip("extra skip", () => {});',
                      'console.log("todo 0"); test.todo("extra todo");',
                      'console.log("skipped 0");', 'console.log("todo 0");'):
            test.write_text(original + "\n" + extra + "\n")
            self.assert_check(self.run_check(*check), False, "passing named contracts")
        test.write_text('import test from "node:test"; test("empty", () => {});\n')
        self.assert_check(self.run_check(*check), False, "exactly one fully covered source row")
        test.write_text('throw new Error("failed file types test");\n')
        self.assert_check(self.run_check(*check), False, "failed file types test")
        test.write_text('import vm from "node:vm"; import fs from "node:fs";\n'
                        'const filename = process.cwd() + "/static/search/catalog/domain/file-types.js";\n'
                        'vm.runInNewContext(fs.readFileSync(filename, "utf8"), {}, {filename});\n')
        self.assert_check(self.run_check(*check), False, "coverage")
        names = ["all 67 ordered filter extensions are pinned, including case-sensitive lookup",
                 "all 77 icon mappings and their case-insensitive lookup are pinned",
                 "fallback, inherited keys, errors and lowercase invocation match the original",
                 "original lexical inventories cannot be reassigned or shadowed through global properties",
                 "const bindings retain their original mutable array and map contents",
                 "inventory data is isolated between script evaluations"]
        test.write_text('import vm from "node:vm"; import fs from "node:fs"; import test from "node:test";\n'
                        'const filename=process.cwd()+"/static/search/catalog/domain/file-types.js";\n'
                        'vm.runInNewContext(fs.readFileSync(filename,"utf8"),{}, {filename});\n' +
                        '\n'.join('test.skip(' + json.dumps(name) + ', () => {});' for name in names))
        self.assert_check(self.run_check(*check), False, "coverage")

    def test_search_file_types_declaration_matches_runtime(self):
        config = self.root / "jsconfig.json"
        declaration = self.root / "reader-globals.d.ts"
        original = (ROOT / "typings/reader-globals.d.ts").read_text()
        declaration.write_text(original)
        self.assertIn("static/search/catalog/domain/file-types.js", load_type_config("jsconfig.strict.json")["files"])
        config.write_text(json.dumps({"compilerOptions": {"allowJs": True, "checkJs": True, "noEmit": True,
            "strict": True, "target": "esnext", "moduleDetection": "force"},
            "files": [str(declaration), str(ROOT / "static/search/catalog/domain/file-types.js")]}))
        check = ["node", ROOT / "node_modules/typescript/bin/tsc", "--project", config]
        self.assert_check(self.run_check(*check), True, "")
        for before, after in [
            ("orderedExtensions: string[];", "orderedExtensions: number[];"),
            ("fileIconMap: Record<string, string | object>", "fileIconMap: Record<string, number>")
        ]:
            self.assertEqual(original.count(before), 1)
            declaration.write_text(original.replace(before, after))
            self.assert_check(self.run_check(*check), False, "TS2322")

    def test_search_highlight_coverage_gate_fails_closed(self):
        paths = ["static/search/results/presentation/highlight.js", "scripts/search/check_search_highlight_coverage.mjs",
                 "tests/search/highlight/test_search_highlight_contract.js"]
        for path in [*paths, "scripts/check_tap_contracts.mjs"]:
            target = self.root / path
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / path, target)
        check = ["node", "scripts/search/check_search_highlight_coverage.mjs"]
        self.assert_check(self.run_check(*check), True, "highlight.js")
        test = self.root / paths[2]
        source = test.read_text()
        name = 'HTML escaping preserves text and protects attribute and markup delimiters'
        self.assertEqual(source.count('test("' + name + '"'), 1)
        test.write_text(source.replace('test("' + name + '"', 'test("renamed contract"'))
        self.assert_check(self.run_check(*check), False, "passing named contracts")
        test.write_text(source.replace('test("' + name + '"', 'test.skip("' + name + '"'))
        self.assert_check(self.run_check(*check), False, "passing named contracts")
        test.write_text(source + '\ntest("' + name + '", () => {});\n')
        self.assert_check(self.run_check(*check), False, "passing named contracts")
        test.write_text(source + '\ntest.skip("additional skipped contract", () => {});\n')
        self.assert_check(self.run_check(*check), False, "passing named contracts")
        test.write_text(source + '\ntest.todo("unfinished contract");\n')
        self.assert_check(self.run_check(*check), False, "passing named contracts")
        for extra in ('console.log("skipped 0"); test.skip("extra skip", () => {});',
                      'console.log("todo 0"); test.todo("extra todo");',
                      'console.log("skipped 0");', 'console.log("todo 0");'):
            test.write_text(source + "\n" + extra + "\n")
            self.assert_check(self.run_check(*check), False, "passing named contracts")
        test.write_text('require("node:test")("empty", () => {});\n')
        self.assert_check(self.run_check(*check), False, "exactly one source row")
        test.write_text('throw new Error("failed highlight test");\n')
        self.assert_check(self.run_check(*check), False, "failed highlight test")
        test.write_text('const vm = require("vm"), fs = require("fs");\n'
                        'const filename = process.cwd() + "/static/search/results/presentation/highlight.js";\n'
                        'vm.runInNewContext(fs.readFileSync(filename, "utf8"), {}, {filename});\n')
        self.assert_check(self.run_check(*check), False, "coverage")

    def test_search_highlight_coverage_checks_fractional_minimum(self):
        for path in ("static/search/results/presentation/highlight.js", "scripts/search/check_search_highlight_coverage.mjs",
                     "tests/search/highlight/test_search_highlight_contract.js", "scripts/check_tap_contracts.mjs"):
            target = self.root / path
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / path, target)
        gate = self.root / "scripts/search/check_search_highlight_coverage.mjs"
        source = gate.read_text()
        report = self.run_check('node', gate)
        self.assert_check(report, True, 'highlight.js |')
        self.assert_coverage_threshold_fixture(gate, source, report.stdout, 'highlight.js', 'above each minimum')

    def test_search_highlight_declaration_matches_runtime(self):
        config = self.root / "jsconfig.json"
        declaration = self.root / "reader-globals.d.ts"
        original = (ROOT / "typings/reader-globals.d.ts").read_text()
        declaration.write_text(original)
        self.assertIn("static/search/results/presentation/highlight.js", load_type_config("jsconfig.strict.json")["files"])
        config.write_text(json.dumps({"compilerOptions": {"allowJs": True, "checkJs": True, "noEmit": True,
            "strict": True, "target": "esnext", "moduleDetection": "force"},
            "files": [str(declaration), str(ROOT / "static/search/results/presentation/highlight.js")]}))
        check = ["node", ROOT / "node_modules/typescript/bin/tsc", "--project", config]
        self.assert_check(self.run_check(*check), True, "")
        for before, after in [
            ("declare function escapeHTML(text: unknown): string | undefined;", "declare function escapeHTML(text: unknown): number;"),
            ("declare function escapeHTML(text: unknown): string | undefined;", "declare function escapeHTML(text: unknown): string;"),
            ("declare function getHighlightRegex(query: string): RegExp | null;",
             "declare function getHighlightRegex(query: string): RegExp;"),
            ("declare function highlightText(text: unknown, query: string | null | undefined): string | undefined;",
             "declare function highlightText(text: unknown, query: string | number | null | undefined): string | undefined;"),
            ("declare function highlightText(text: unknown, query: string | null | undefined): string | undefined;",
             "declare function highlightText(text: unknown, query: string | null | undefined): string;")
        ]:
            self.assertEqual(original.count(before), 1)
            declaration.write_text(original.replace(before, after))
            self.assert_check(self.run_check(*check), False, "TS2322")

    def test_search_record_path_coverage_gate_fails_closed(self):
        paths = ["static/search/catalog/domain/record-path.js", "scripts/search/check_search_record_path_coverage.mjs",
                 "tests/search/record-path/test_search_record_path.js", "static/app.js"]
        for path in [*paths, "scripts/check_tap_contracts.mjs"]:
            target = self.root / path
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / path, target)
        check = ["node", "scripts/search/check_search_record_path_coverage.mjs"]
        self.assert_check(self.run_check(*check), True, "record-path.js")
        test = self.root / paths[2]
        original = test.read_text()
        marker = 'search record paths preserve filenames, separators and URL encoding'
        self.assertEqual(original.count(marker), 1)
        test.write_text(original.replace(marker, 'missing path completion marker'))
        self.assert_check(self.run_check(*check), False, "passing named tests")
        for extra in ('require("node:test").skip("extra skip", () => {});',
                      'require("node:test").todo("extra todo");'):
            test.write_text(original + "\n" + extra + "\n")
            self.assert_check(self.run_check(*check), False, "passing named tests")
        for extra in ('console.log("skipped 0"); require("node:test").skip("extra skip", () => {});',
                      'console.log("todo 0"); require("node:test").todo("extra todo");',
                      'console.log("skipped 0");', 'console.log("todo 0");'):
            test.write_text(original + "\n" + extra + "\n")
            self.assert_check(self.run_check(*check), False, "passing named tests")
        test.write_text(original + '\nrequire("node:test")("unexpected failure", () => { throw new Error("path assertion failure"); });\n')
        self.assert_check(self.run_check(*check), False, "path assertion failure")
        test.write_text('require("node:test")("empty", () => {});\n')
        self.assert_check(self.run_check(*check), False, "exactly one fully covered source row")
        test.write_text('throw new Error("failed path test");\n')
        self.assert_check(self.run_check(*check), False, "failed path test")
        test.write_text('const vm = require("vm"), fs = require("fs");\n'
                        'const filename = process.cwd() + "/static/search/catalog/domain/record-path.js";\n'
                        'vm.runInNewContext(fs.readFileSync(filename, "utf8"), {}, {filename});\n')
        self.assert_check(self.run_check(*check), False, "coverage")

    def test_search_record_path_declaration_matches_runtime(self):
        config = self.root / "jsconfig.json"
        declaration = self.root / "reader-globals.d.ts"
        original = (ROOT / "typings/reader-globals.d.ts").read_text()
        declaration.write_text(original)
        self.assertIn("static/search/catalog/domain/record-path.js", load_type_config("jsconfig.strict.json")["files"])
        config.write_text(json.dumps({"compilerOptions": {"allowJs": True, "checkJs": True, "noEmit": True,
            "strict": True, "target": "esnext", "moduleDetection": "force"},
            "files": [str(declaration), str(ROOT / "static/search/catalog/domain/record-path.js")]}))
        check = ["node", ROOT / "node_modules/typescript/bin/tsc", "--project", config]
        self.assert_check(self.run_check(*check), True, "")
        for before, after in [
            ("declare function encodeRecordPath(path: string | null | undefined): string;",
             "declare function encodeRecordPath(path: string | null | undefined): number;"),
            ("declare function buildRecordRelativePath(record: {File?: string; Extension?: string; Folder?: string[] | null}): string;",
             "declare function buildRecordRelativePath(record: {File?: string | number; Extension?: string; Folder?: string[] | null}): string;")
        ]:
            self.assertEqual(original.count(before), 1)
            declaration.write_text(original.replace(before, after))
            self.assert_check(self.run_check(*check), False, "TS2322")

    def test_search_size_coverage_gate_fails_closed(self):
        paths = ["static/search/results/presentation/size-format.js", "scripts/search/check_search_size_coverage.mjs",
                 "tests/search/size/test_search_size_format.js", "tests/search/size/test_search_size_render_contract.js"]
        for path in [*paths, "scripts/check_tap_contracts.mjs"]:
            target = self.root / path
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / path, target)
        check = ["node", "scripts/search/check_search_size_coverage.mjs"]
        self.assert_check(self.run_check(*check), True, "size-format.js")
        render = self.root / paths[3]
        original = render.read_text()
        names = ["display preserves binary boundaries and historical precision",
                 "display retains original coercion and empty-value behavior",
                 "display retains prototype and normalized cache behavior"]
        for name in names:
            anchor = 'test("' + name + '"'
            self.assertEqual(original.count(anchor), 1)
            for replacement in ('test("renamed contract"', 'test.skip("' + name + '"', 'test.todo("' + name + '"'):
                render.write_text(original.replace(anchor, replacement))
                self.assert_check(self.run_check(*check), False, "passing named tests")
        for extra in ('test("' + names[0] + '", () => {});', 'test.skip("extra skip", () => {});',
                      'test.todo("extra todo");'):
            render.write_text(original + "\n" + extra + "\n")
            self.assert_check(self.run_check(*check), False, "passing named tests")
        for extra in ('console.log("skipped 0"); test.skip("extra skip", () => {});',
                      'console.log("todo 0"); test.todo("extra todo");',
                      'console.log("skipped 0");', 'console.log("todo 0");'):
            render.write_text(original + "\n" + extra + "\n")
            self.assert_check(self.run_check(*check), False, "passing named tests")
        render.write_text(original)
        formatted = self.root / paths[2]
        formatted_source = formatted.read_text()
        marker = 'search size formatting, strict bounds and URL round trips passed'
        self.assertEqual(formatted_source.count(marker), 1)
        formatted.write_text(formatted_source.replace(marker, 'missing size completion marker'))
        self.assert_check(self.run_check(*check), False, "passing named tests")
        formatted.write_text(formatted_source)
        for test in paths[2:]:
            (self.root / test).write_text('require("node:test")("empty", () => {});\n')
        self.assert_check(self.run_check(*check), False, "exactly one fully covered source row")
        shutil.copyfile(ROOT / paths[2], self.root / paths[2])
        self.assert_check(self.run_check(*check), False, "coverage")
        (self.root / paths[2]).write_text('require("node:test")("empty", () => {});\n')
        shutil.copyfile(ROOT / paths[3], self.root / paths[3])
        self.assert_check(self.run_check(*check), False, "coverage")
        (self.root / paths[3]).write_text('require("node:test")("empty", () => {});\n')
        (self.root / paths[2]).write_text('throw new Error("failed size test");\n')
        self.assert_check(self.run_check(*check), False, "failed size test")

    def test_search_size_display_declaration_matches_runtime(self):
        declaration = self.root / "reader-globals.d.ts"
        original = (ROOT / "typings/reader-globals.d.ts").read_text()
        declaration.write_text(original)
        config = self.root / "jsconfig.json"
        config.write_text(json.dumps({"compilerOptions": {"allowJs": True, "checkJs": True, "noEmit": True,
            "strict": True, "target": "esnext", "moduleDetection": "force"},
            "files": [str(declaration), str(ROOT / "static/search/results/presentation/size-format.js")]}))
        check = ["node", ROOT / "node_modules/typescript/bin/tsc", "--project", config]
        self.assert_check(self.run_check(*check), True, "")
        before = "declare function formatSize(bytes: number | string | null | undefined): string | object | undefined;"
        self.assertEqual(original.count(before), 1)
        for after in ("declare function formatSize(bytes: number | string | null | undefined): number;",
                      "declare function formatSize(bytes: number | string | null | undefined): string;",
                      "declare function formatSize(bytes: number | string | null | undefined): string | object;"):
            declaration.write_text(original.replace(before, after))
            self.assert_check(self.run_check(*check), False, "TS2322")

    def test_request_manager_coverage_gate_fails_closed(self):
        paths = ["static/reader/core/reader-request-manager.js", "scripts/reader/check_request_manager_coverage.mjs",
                 "tests/reader/transport/test_reader_request_manager.js", "tests/reader/transport/test_reader_initial_recovery.js",
                 "tests/reader/transport/test_reader_request_manager_edges.js"]
        for path in [*paths, "scripts/check_tap_contracts.mjs"]:
            target = self.root / path
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / path, target)
        check = ["node", paths[1]]
        self.assert_check(self.run_check(*check), True, "reader-request-manager.js")
        source = self.root / paths[2]
        original = source.read_text()
        before = 'require("node:test")("reader request manager behavior",'
        self.assertEqual(original.count(before), 1)
        source.write_text(original.replace(before, 'require("node:test")("renamed request contract",'))
        self.assert_check(self.run_check(*check), False, "passing named tests")
        source.write_text(original + '\nrequire("node:test").skip("unexpected skipped check", () => {});\n')
        self.assert_check(self.run_check(*check), False, "passing named tests")
        source.write_text(original + '\nrequire("node:test").todo("unfinished check");\n')
        self.assert_check(self.run_check(*check), False, "passing named tests")
        for extra in ('console.log("skipped 0"); require("node:test").skip("extra skip", () => {});',
                      'console.log("todo 0"); require("node:test").todo("extra todo");',
                      'console.log("skipped 0");', 'console.log("todo 0");'):
            source.write_text(original + "\n" + extra + "\n")
            self.assert_check(self.run_check(*check), False, "passing named tests")
        source.write_text(original + '\nrequire("node:test")("reader request manager behavior", () => {});\n')
        self.assert_check(self.run_check(*check), False, "passing named tests")
        source.write_text(original)
        markers = ["reader request manager contracts passed", "reader initial response recovery contracts passed",
                   "reader request manager edge contracts passed"]
        for path, marker in zip(paths[2:], markers):
            test = self.root / path
            before = test.read_text()
            self.assertEqual(before.count(marker), 1)
            test.write_text(before.replace(marker, "missing completion marker"))
            self.assert_check(self.run_check(*check), False, "passing named tests")
            test.write_text(before)
        for path in paths[2:]:
            (self.root / path).write_text('require("node:test")("empty", () => {});\n')
        self.assert_check(self.run_check(*check), False, "exactly one source coverage row")
        (self.root / paths[2]).write_text('throw new Error("failed request test");\n')
        self.assert_check(self.run_check(*check), False, "failed request test")
        (self.root / paths[2]).write_text('const vm = require("vm"), fs = require("fs");\n'
            'const filename = process.cwd() + "/static/reader/core/reader-request-manager.js";\n'
            'vm.runInNewContext(fs.readFileSync(filename, "utf8"), {}, {filename});\n')
        self.assert_check(self.run_check(*check), False, "coverage")

    def test_request_manager_disposal_mutation_is_detected(self):
        # Once the late response is released, a missing owner cancellation
        # must fail an assertion instead of leaving the fake-timer test idle.
        paths = ["static/reader/core/reader-request-manager.js", "tests/reader/transport/test_reader_request_manager_edges.js"]
        for path in paths:
            target = self.root / path
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / path, target)
        source = self.root / paths[0]
        original = source.read_text()
        before = 'for (const record of active) abort(record, new DOMException("Reader disposed", "AbortError"));'
        self.assertEqual(original.count(before), 1)
        source.write_text(original.replace(before, 'for (const record of active) void record;'))
        self.assert_check(self.run_check("node", "--test", "--test-reporter=tap", paths[1]), False,
                          "Missing expected rejection")

    def test_search_size_declaration_matches_runtime(self):
        config = self.root / "jsconfig.json"
        declaration = self.root / "reader-globals.d.ts"
        original = (ROOT / "typings/reader-globals.d.ts").read_text()
        declaration.write_text(original)
        config.write_text(json.dumps({"compilerOptions": {"allowJs": True, "checkJs": True, "noEmit": True,
            "strict": True, "target": "esnext", "moduleDetection": "force"},
            "files": [str(declaration), str(ROOT / "static/search/results/presentation/size-format.js")]}))
        check = ["node", ROOT / "node_modules/typescript/bin/tsc", "--project", config]
        self.assert_check(self.run_check(*check), True, "")
        before = "declare function fmtSizeUrl(bytes: number | null | undefined): string | null;"
        self.assertEqual(original.count(before), 1)
        declaration.write_text(original.replace(before,
            "declare function fmtSizeUrl(bytes: number | null | undefined): number;"))
        self.assert_check(self.run_check(*check), False, "TS2322")

    def test_request_manager_coverage_gate_fails_on_fractional_regression(self):
        paths = ["static/reader/core/reader-request-manager.js", "scripts/reader/check_request_manager_coverage.mjs",
                 "tests/reader/transport/test_reader_request_manager.js", "tests/reader/transport/test_reader_initial_recovery.js",
                 "tests/reader/transport/test_reader_request_manager_edges.js"]
        for path in [*paths, "scripts/check_tap_contracts.mjs"]:
            target = self.root / path
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / path, target)
        gate = self.root / paths[1]
        source = gate.read_text()
        report = self.run_check('node', gate)
        self.assert_check(report, True, 'reader-request-manager.js |')
        self.assert_coverage_threshold_fixture(gate, source, report.stdout, 'reader-request-manager.js', 'above each minimum')

    def test_request_manager_async_test_runner_rejects_unfinished_test(self):
        test = self.root / "tests/pending-request.js"
        # Depending on timer scheduling, Node may cancel the pending promise
        # on event-loop drain or report the test's own timeout.
        test.write_text('require("node:test")("unfinished", {timeout: 25}, async () => new Promise(() => {}));\n')
        result = self.run_check("node", "--test", "--test-reporter=tap", test)
        self.assert_check(result, False, "not ok 1 - unfinished")
        self.assertRegex(result.stdout, r"Promise resolution is still pending|test timed out")

        # A live timer resolves well after the deadline, exercising the runner's
        # timeout rather than idle-loop cancellation or a permanently idle task.
        test.write_text('require("node:test")("unfinished", {timeout: 25}, async () => {\n'
                        '  await new Promise(resolve => setTimeout(resolve, 200));\n'
                        '  console.log("late completion");\n'
                        '});\n')
        result = self.run_check("node", "--test", "--test-reporter=tap", test)
        self.assert_check(result, False, "test timed out")
        self.assertIn("not ok 1 - unfinished", result.stdout)
        self.assertNotRegex(result.stdout, r"(?m)^ok \d+ - unfinished$")

    def test_strict_reader_request_manager_contract(self):
        source = self.root / "static/request-usage.js"
        config = self.root / "jsconfig.json"
        config.write_text(json.dumps({"compilerOptions": {"allowJs": True, "checkJs": True, "noEmit": True,
            "strict": True, "target": "esnext"},
            "files": [str(ROOT / "typings/reader-globals.d.ts"), "static/request-usage.js"]}))
        check = ["node", ROOT / "node_modules/typescript/bin/tsc", "--project", config]
        valid = ('const manager = VoiceOfMLReaderRequests.createReaderRequestManager({initialIdleMs: 10});\n'
                 'manager.request("/a", 1000, {signal: new AbortController().signal}).then(r => r.text());\n'
                 'manager.requestBuffered("/b", 1000, 8).then(r => r.json()); manager.dispose();\n')
        source.write_text(valid)
        self.assert_check(self.run_check(*check), True, "")
        for bad in ('manager.request("/a", "slow");', 'manager.requestBuffered("/a", 10, "huge");',
                    'manager.request("/a", 10).then(r => r.notAResponseMethod());',
                    'VoiceOfMLReaderRequests.createReaderRequestManager({initialIdleMs: "slow"});'):
            with self.subTest(bad=bad):
                source.write_text(valid + bad + "\n")
                self.assert_check(self.run_check(*check), False, "error TS")

    def test_request_manager_declaration_matches_runtime(self):
        config = self.root / "jsconfig.json"
        declaration = self.root / "reader-globals.d.ts"
        original = (ROOT / "typings/reader-globals.d.ts").read_text()
        declaration.write_text(original)
        config.write_text(json.dumps({"compilerOptions": {"allowJs": True, "checkJs": True, "noEmit": True,
            "strict": True, "target": "esnext", "moduleDetection": "force"},
            "files": [str(declaration), str(ROOT / "static/reader/core/reader-request-manager.js")]}))
        check = ["node", ROOT / "node_modules/typescript/bin/tsc", "--project", config]
        self.assert_check(self.run_check(*check), True, "")
        valid = "readonly pendingCount: number;\n  readonly activeCount: number;\n  readonly disposed: boolean;"
        self.assertEqual(original.count(valid), 1)
        declaration.write_text(original.replace(valid, valid.replace("activeCount: number", "activeCount: string")))
        self.assert_check(self.run_check(*check), False, "TS2322")

    def test_pdf_network_coverage_gate_fails_closed(self):
        paths = ["static/reader/pdf/reader-pdf-network.mjs", "static/reader/core/reader-security.js",
                 "static/reader/pdf/reader-pdf-engine.mjs", "scripts/reader/check_pdf_network_coverage.mjs",
                 "scripts/reader/check_pdf_network_mutations.mjs",
                 "tests/reader/pdf-network/test_reader_pdf_backpressure.mjs", "tests/reader/pdf-network/test_reader_pdf_network_contract.mjs",
                 "tests/reader/pdf-network/test_reader_pdf_sparse_ranges.mjs"]
        for path in [*paths, "static/reader/pdf/reader-pdf-range-cache.mjs", "static/reader/pdf/reader-pdf-range-hints.mjs"]:
            target = self.root / path
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / path, target)
        check = ["node", "scripts/reader/check_pdf_network_coverage.mjs"]
        shutil.copyfile(ROOT / "tests/reader/pdf-network/test_pdf_range_hints_contract.mjs",
                        self.root / "tests/reader/pdf-network/test_pdf_range_hints_contract.mjs")
        live = self.run_check(*check, tap_stdout=True)
        self.assert_check(live, True, "reader-pdf-network.mjs")
        gate = self.root / check[1]
        source = gate.read_text()
        report = live.stdout
        message = "passing named tests"
        contracts = [("tests/reader/pdf-network/test_pdf_range_hints_contract.mjs",
                      "PDF range hints: bounded scheduling and malformed inputs passed"),
                     ("tests/reader/pdf-network/test_reader_pdf_backpressure.mjs",
                      "429 feedback, shared spacing, bounded retry, version consistency and cancellation passed"),
                     ("tests/reader/pdf-network/test_reader_pdf_network_contract.mjs",
                      "PDF network contracts: cache identity, safe revalidation and live cancellation passed"),
                     ("tests/reader/pdf-network/test_reader_pdf_sparse_ranges.mjs",
                      "Sparse PDF detection, exact demand ranges, bounded concurrency and disposal passed")]
        # Reuse this real TAP report for parser-only negative controls. Changing
        # a required marker or summary cannot affect the PDF coverage itself.
        self.assert_coverage_child_result(gate, source, report, 0, True, "reader-pdf-network.mjs")
        for path, marker in contracts:
            with self.subTest(path=path):
                line = f"# {marker}\n# Subtest: {path}\n"
                self.assertEqual(report.count(line), 1)
                subtest = f"# Subtest: {path}\n"
                for replacement in (subtest, "# wrong PDF completion marker\n" + subtest):
                    self.assert_coverage_child_result(gate, source, report.replace(line, replacement),
                                                      0, False, message)
        for field in ("skipped", "todo"):
            line = f"# {field} 0\n"
            self.assertEqual(report.count(line), 1)
            nonzero = report.replace(line, f"# {field} 1\n")
            cases = (nonzero, line + nonzero, line + report)
            for case, tap in zip(("nonzero", "forged zero", "duplicate zero"), cases, strict=True):
                with self.subTest(field=field, case=case):
                    self.assert_coverage_child_result(gate, source, tap, 0, False, message)
        self.assert_coverage_child_result(gate, source, report, 1, False, message)
        test = self.root / contracts[1][0]
        test.write_text(test.read_text() + '\nthrow new Error("PDF network assertion failure");\n')
        self.assert_check(self.run_check(*check), False, "PDF network assertion failure")
        empty = 'import { test } from "node:test"; test("empty", () => {});\n'
        for path in [*paths, contracts[0][0]]:
            if path.startswith("tests/"):
                (self.root / path).write_text(empty)
        self.assert_check(self.run_check(*check), False, "exactly one source coverage row")
        (self.root / "tests/reader/pdf-network/test_reader_pdf_network_contract.mjs").write_text(
            'import "../../../static/reader/pdf/reader-pdf-network.mjs";\n')
        self.assert_check(self.run_check(*check), False, "coverage")

    def test_pdf_network_coverage_gate_enforces_fractional_minimum(self):
        paths = ["static/reader/pdf/reader-pdf-network.mjs", "static/reader/core/reader-security.js",
                 "static/reader/pdf/reader-pdf-engine.mjs", "scripts/reader/check_pdf_network_coverage.mjs",
                 "tests/reader/pdf-network/test_reader_pdf_backpressure.mjs", "tests/reader/pdf-network/test_reader_pdf_network_contract.mjs",
                 "tests/reader/pdf-network/test_reader_pdf_sparse_ranges.mjs"]
        for path in [*paths, "static/reader/pdf/reader-pdf-range-cache.mjs", "static/reader/pdf/reader-pdf-range-hints.mjs"]:
            target = self.root / path
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / path, target)
        shutil.copyfile(ROOT / "tests/reader/pdf-network/test_pdf_range_hints_contract.mjs",
                        self.root / "tests/reader/pdf-network/test_pdf_range_hints_contract.mjs")
        gate = self.root / paths[3]
        source = gate.read_text()
        measured = self.run_check("node", paths[3], tap_stdout=True)
        self.assert_check(measured, True, "reader-pdf-network.mjs")
        message = 'PDF network coverage gate requires passing named tests'
        self.assert_coverage_threshold_fixture(gate, source, measured.stdout, 'reader-pdf-network.mjs', message)
        self.assert_coverage_threshold_fixture(gate, source, measured.stdout, 'all files', message,
                                               minimum='aggregateMinimum')
        for module in ("cache", "hints"):
            name = f"reader-pdf-range-{module}.mjs"
            self.assert_coverage_threshold_fixture(gate, source, measured.stdout, name, message,
                                                   minimum=f"{module}Minimum")
            pattern = rf"^#\s+{re.escape(name)}\s*\|[^\n]+\n"
            rows = re.findall(pattern, measured.stdout, flags=re.M)
            self.assertEqual(len(rows), 1)
            row = rows[0]
            for report in (measured.stdout.replace(row, ""), measured.stdout.replace(row, row * 2)):
                self.assert_coverage_child_result(gate, source, report, 0, False, "exactly one source coverage row")

    def test_pdf_network_coverage_gate_rejects_removed_branch_coverage(self):
        paths = ["static/reader/pdf/reader-pdf-network.mjs", "static/reader/core/reader-security.js",
                 "static/reader/pdf/reader-pdf-engine.mjs", "scripts/reader/check_pdf_network_coverage.mjs",
                 "tests/reader/pdf-network/test_reader_pdf_backpressure.mjs", "tests/reader/pdf-network/test_reader_pdf_network_contract.mjs",
                 "tests/reader/pdf-network/test_reader_pdf_sparse_ranges.mjs"]
        for path in [*paths, "static/reader/pdf/reader-pdf-range-cache.mjs"]:
            target = self.root / path
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / path, target)
        shutil.copyfile(ROOT / "static/reader/pdf/reader-pdf-range-hints.mjs",
                        self.root / "static/reader/pdf/reader-pdf-range-hints.mjs")
        test = self.root / paths[5]
        source = test.read_text()
        shutil.copyfile(ROOT / "tests/reader/pdf-network/test_pdf_range_hints_contract.mjs",
                        self.root / "tests/reader/pdf-network/test_pdf_range_hints_contract.mjs")
        start = source.index("  // The optional shared cache belongs")
        end = source.index("  // Once a previously validated origin", start)
        test.write_text(source[:start] + source[end:])
        self.assert_check(self.run_check("node", paths[3]), False,
                          "PDF network coverage gate requires passing named tests")

    def test_pdf_network_coverage_gate_keeps_cancellation_test(self):
        paths = ["static/reader/pdf/reader-pdf-network.mjs", "static/reader/core/reader-security.js",
                 "static/reader/pdf/reader-pdf-engine.mjs", "scripts/reader/check_pdf_network_coverage.mjs",
                 "scripts/reader/check_pdf_network_mutations.mjs",
                 "tests/reader/pdf-network/test_reader_pdf_backpressure.mjs", "tests/reader/pdf-network/test_reader_pdf_network_contract.mjs",
                 "tests/reader/pdf-network/test_reader_pdf_sparse_ranges.mjs"]
        for path in [*paths, "static/reader/pdf/reader-pdf-range-cache.mjs"]:
            target = self.root / path
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / path, target)
        shutil.copyfile(ROOT / "static/reader/pdf/reader-pdf-range-hints.mjs",
                        self.root / "static/reader/pdf/reader-pdf-range-hints.mjs")
        shutil.copyfile(ROOT / "tests/reader/pdf-network/test_pdf_range_hints_contract.mjs",
                        self.root / "tests/reader/pdf-network/test_pdf_range_hints_contract.mjs")
        test = self.root / paths[5]
        original = test.read_text()
        begin = "  // BEGIN_PDF_ADMISSION_CANCELLATION\n"
        end = "  // END_PDF_ADMISSION_CANCELLATION\n"
        self.assertEqual(original.count(begin), 1)
        self.assertEqual(original.count(end), 1)
        start = original.index(begin)
        finish = original.index(end, start) + len(end)
        test.write_text(original[:start] + original[finish:])
        # Aggregate coverage alone cannot detect loss of this regression test;
        # the same lines execute in other paths. The explicit mutant must die.
        self.assert_check(self.run_check("node", paths[4]), False,
                          "post-admission cancellation mutant survived")

    def test_reader_core_coverage_gate_requires_every_source(self):
        paths = ["static/reader/formats/reader-section-virtualizer.js",
                 "static/reader/formats/reader-chapter-repository.js",
                 "static/reader/ui/reader-scroll-anchor.js", "static/reader/core/reader-contract.js",
                 "static/reader/core/reader-security.js", "scripts/reader/check_reader_core_coverage.mjs",
                 "tests/reader/layout/test_reader_section_virtualizer.js",
                 "tests/reader/chapters/test_reader_chapter_scheduler.js", "tests/reader/chapters/test_reader_chapter_preload.js",
                 "tests/reader/layout/test_reader_scroll_anchor.js"]
        boundary_paths = ["static/reader/pdf/reader-djvu-loader.mjs",
                          "static/reader/formats/reader-chapter-format.mjs",
                          "static/reader/ui/reader-document-styles.mjs",
                          "static/reader/formats/reader-format-controller.mjs",
                          "static/reader/ui/reader-progress.mjs",
                          "static/reader/core/reader-source.mjs", "static/reader/core/reader-lifecycle.mjs", "static/reader/pdf/reader-pdf-text.js",
                          "tests/reader/chapters/test_chapter_format_validation.mjs",
                          "tests/reader/core/test_pdf_text_context.js",
                          "tests/reader/core/test_reader_contract_pdf_document.js",
                          "tests/reader/core/test_reader_format_controller_boundary.mjs",
                          "static/reader/pdf/reader-pdf-search.mjs",
                          "static/reader/ui/reader-bookmarks.mjs",
                          "tests/reader/pdf-search/test_native_pdf_progress.mjs",
                          "tests/reader/test_reader_bookmark_handoff.mjs",
                          "tests/reader/core/test_reader_source_boundary.mjs",
                          "tests/reader/security/test_reader_security_boundary.js"]
        for path in [*paths, *boundary_paths, "scripts/check_tap_contracts.mjs"]:
            target = self.root / path
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / path, target)
        check = ["node", paths[5]]
        self.assert_check(self.run_check(*check), True, "reader-chapter-repository.js")
        boundary = self.root / "tests/reader/core/test_reader_format_controller_boundary.mjs"
        boundary_source = boundary.read_text()
        anchor = 'test("resolution ignores non-string extensions and preserves the existing extension"'
        self.assertEqual(boundary_source.count(anchor), 1)
        boundary.write_text(boundary_source.replace(anchor, anchor.replace('test(', 'test.skip(')))
        self.assert_check(self.run_check(*check), False, "Reader boundary gate requires all named tests to pass")
        boundary.write_text(boundary_source)
        gate = self.root / paths[5]
        original_gate = gate.read_text()
        scheduler = 'tests/reader/chapters/test_reader_chapter_scheduler.js'
        preload = 'tests/reader/chapters/test_reader_chapter_preload.js'
        list_anchor = f'"{scheduler}", "{preload}"'
        self.assertEqual(original_gate.count(list_anchor), 1)
        gate.write_text(original_gate.replace(list_anchor, f'"{scheduler}", "{scheduler}"'))
        self.assert_check(self.run_check(*check), False, "passing named tests")
        gate.write_text(original_gate)
        chapter_test = self.root / scheduler
        original_test = chapter_test.read_text()
        chapter_test.write_text(original_test + '\nrequire("node:test").skip("unrelated skipped check", () => {});\n')
        self.assert_check(self.run_check(*check), False, "passing named tests")
        chapter_test.write_text(original_test + '\nrequire("node:test").todo("unfinished check");\n')
        self.assert_check(self.run_check(*check), False, "passing named tests")
        for extra in ('console.log("skipped 0"); require("node:test").skip("extra skip", () => {});',
                      'console.log("todo 0"); require("node:test").todo("extra todo");',
                      'console.log("skipped 0");', 'console.log("todo 0");'):
            chapter_test.write_text(original_test + "\n" + extra + "\n")
            self.assert_check(self.run_check(*check), False, "passing named tests")
        marker = 'reader chapter scheduler contracts passed'
        self.assertEqual(original_test.count(marker), 1)
        chapter_test.write_text(original_test.replace(marker, 'renamed success marker'))
        self.assert_check(self.run_check(*check), False, "passing named tests")
        chapter_test.write_text(original_test)
        scroll_test = self.root / paths[-1]
        scroll_test.write_text('const test = require("node:test"); test("empty", () => {});\n')
        self.assert_check(self.run_check(*check), False, "reader-scroll-anchor.js")
        scroll_test.write_text('require("../../../static/reader/ui/reader-scroll-anchor.js");\n')
        self.assert_check(self.run_check(*check), False, "coverage")

    def test_pdf_network_safety_mutation_gate_rejects_unexpected_failure(self):
        paths = ["static/reader/pdf/reader-pdf-network.mjs", "tests/reader/pdf-network/test_reader_pdf_backpressure.mjs",
                 "tests/reader/pdf-network/test_reader_pdf_network_contract.mjs", "scripts/reader/check_pdf_network_mutations.mjs"]
        for path in [*paths, "static/reader/pdf/reader-pdf-range-cache.mjs", "static/reader/pdf/reader-pdf-range-hints.mjs"]:
            target = self.root / path
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / path, target)
        shutil.copyfile(ROOT / "tests/reader/pdf-network/test_pdf_range_hints_contract.mjs",
                        self.root / "tests/reader/pdf-network/test_pdf_range_hints_contract.mjs")
        check = ["node", paths[3]]
        self.assert_check(self.run_check(*check), True, '"total":8,"killed":8,"survived":0,"errors":0')
        (self.root / paths[1]).write_text('import "../../../static/reader/pdf/reader-pdf-network.mjs";\nthrow Error("unrelated");\n')
        self.assert_check(self.run_check(*check), False, "unexpected failure, not a killed mutant")

    def test_pdf_hints_mutation_gate_requires_stream_boundary_regression(self):
        paths = ["static/reader/pdf/reader-pdf-network.mjs", "static/reader/pdf/reader-pdf-range-cache.mjs",
                 "static/reader/pdf/reader-pdf-range-hints.mjs", "scripts/reader/check_pdf_network_mutations.mjs",
                 "tests/reader/pdf-network/test_reader_pdf_backpressure.mjs",
                 "tests/reader/pdf-network/test_reader_pdf_network_contract.mjs",
                 "tests/reader/pdf-network/test_pdf_range_hints_contract.mjs"]
        for path in paths:
            target = self.root / path
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / path, target)
        hints = self.root / paths[-1]
        source = hints.read_text()
        line = "assert.equal(choosePdfRangeChunkSize(fakeStream,large),chunk,\n  'fake sparse tree in stream must not change range chunk size');\n"
        self.assertEqual(source.count(line), 1)
        hints.write_text(source.replace(line, ""))
        self.assert_check(self.run_check("node", paths[3]), False, "sparse tree in stream mutant survived")

    def test_chapter_scheduler_type_contract_rejects_invalid_index(self):
        source = self.root / "static/chapter-usage.js"
        config = self.root / "jsconfig.json"
        config.write_text(json.dumps({"compilerOptions": {"allowJs": True, "checkJs": True, "noEmit": True,
            "strict": False, "skipLibCheck": True, "target": "esnext"},
            "files": [str(ROOT / "typings/reader-globals.d.ts"), "static/chapter-usage.js"]}))
        check = ["node", ROOT / "node_modules/typescript/bin/tsc", "--project", config]
        create = ('const chapters = VoiceOfMLReaderChapters.createChapterScheduler({ '
                  'create: async (index, signal, priority) => index });\n')
        source.write_text(create + 'chapters.load(42);\n')
        self.assert_check(self.run_check(*check), True, "")
        source.write_text(create + 'chapters.load("not a chapter number");\n')
        self.assert_check(self.run_check(*check), False, "TS2345")

    def test_strict_chapter_repository_and_scheduler_contracts(self):
        # Keep the frozen shard ID; the surviving contract is the scheduler.
        source = self.root / "static/chapter-strict-usage.js"
        config = self.root / "jsconfig.json"
        config.write_text(json.dumps({"compilerOptions": {"allowJs": True, "checkJs": True, "noEmit": True,
            "strict": True, "target": "esnext"},
            "files": [str(ROOT / "typings/reader-globals.d.ts"), "static/chapter-strict-usage.js"]}))
        check = ["node", ROOT / "node_modules/typescript/bin/tsc", "--project", config]
        valid = ('const chapters = VoiceOfMLReaderChapters.createChapterScheduler({create: async '
                 '(index, signal, priority) => { signal.throwIfAborted(); return `${index}:${priority}`; }});\n'
                 'chapters.load(0).then(value => value.toUpperCase()); chapters.prefetch([1, 2]);\n')
        source.write_text(valid)
        self.assert_check(self.run_check(*check), True, "")
        for bad, diagnostic in (
            ('chapters.load("wrong");', "TS2345"),
            ('VoiceOfMLReaderChapters.createChapterScheduler({concurrency: 1});', "TS2741"),
            ('chapters.load(1).then(value => value.toFixed());', "TS2551"),
            ('chapters.prefetch(["wrong"]);', "TS2322"),
        ):
            with self.subTest(bad=bad):
                source.write_text(valid + bad + "\n")
                self.assert_check(self.run_check(*check), False, diagnostic)

    def test_strict_section_virtualizer_type_contract(self):
        source = self.root / "static/virtualizer-strict-usage.js"
        config = self.root / "jsconfig.json"
        config.write_text(json.dumps({"compilerOptions": {"allowJs": True, "checkJs": True, "noEmit": True,
            "strict": True, "target": "esnext"},
            "files": [str(ROOT / "typings/reader-globals.d.ts"), "static/virtualizer-strict-usage.js"]}))
        check = ["node", ROOT / "node_modules/typescript/bin/tsc", "--project", config]
        valid = ('const sections = VoiceOfMLReaderVirtual.createSectionVirtualizer({'
                 'limit: 9, getLoaded: () => [document.body], getIndex: node => node.tabIndex, '
                 'getHeight: node => node.clientHeight, virtualize: (node, index, height) => '
                 'node.style.height = `${height}px`, release: index => index, '
                 'canVirtualize: node => !node.hidden});\nsections.trim(1); sections.dispose();\n')
        source.write_text(valid)
        self.assert_check(self.run_check(*check), True, "")
        for bad, diagnostic in (
            ('sections.trim("wrong");', "TS2345"),
            ('VoiceOfMLReaderVirtual.createSectionVirtualizer({limit: 9});', "TS2739"),
            ('VoiceOfMLReaderVirtual.createSectionVirtualizer({limit: 9, getLoaded: () => [document.body], '
             'getIndex: node => node.noSuchProperty, getHeight: node => node.clientHeight, '
             'virtualize: () => {}, release: () => {}});', "TS2339"),
        ):
            with self.subTest(bad=bad):
                source.write_text(valid + bad + "\n")
                self.assert_check(self.run_check(*check), False, diagnostic)

    def test_strict_scroll_anchor_type_contract(self):
        source = self.root / "static/scroll-strict-usage.js"
        config = self.root / "jsconfig.json"
        config.write_text(json.dumps({"compilerOptions": {"allowJs": True, "checkJs": True, "noEmit": True,
            "strict": True, "target": "esnext"},
            "files": [str(ROOT / "typings/reader-globals.d.ts"), "static/scroll-strict-usage.js"]}))
        check = ["node", ROOT / "node_modules/typescript/bin/tsc", "--project", config]
        valid = ('const manager = VoiceOfMLReaderScroll.createScrollAnchorManager('
                 '{viewport: document.body, candidates: () => [document.body]});\n'
                 'const saved = manager.capture(); manager.restore(saved);\n'
                 'const resultLength = manager.preserve(() => "text").length;\n'
                 'manager.whenIdle(() => console.log(resultLength)); manager.observe(document.body);\n'
                 'VoiceOfMLReaderScroll.createScrollAnchorManager({viewport: document.body, candidates: () => [], '
                 'requestFrame: callback => 1, cancelFrame: id => {}, '
                 'setTimer: (callback, delay) => { if (typeof callback === "function") callback(); return 1; }, '
                 'clearTimer: id => {}});\n')
        source.write_text(valid)
        self.assert_check(self.run_check(*check), True, "")
        for bad, diagnostic in (
            ('VoiceOfMLReaderScroll.createScrollAnchorManager({viewport: "bad", candidates: () => []});', "TS2322"),
            ('VoiceOfMLReaderScroll.createScrollAnchorManager({viewport: document.body, candidates: () => [3]});', "TS2322"),
            ('manager.restore({node: document.body, offset: "bad", generation: 1});', "TS2322"),
            ('manager.preserve(() => "text").toFixed();', "TS2551"),
            ('manager.whenIdle("bad");', "TS2345"),
            ('VoiceOfMLReaderScroll.createScrollAnchorManager({viewport: document.body, candidates: () => [], '
             'setTimer: () => "wrong"});', "TS2322"),
        ):
            with self.subTest(bad=bad):
                source.write_text(valid + bad + "\n")
                self.assert_check(self.run_check(*check), False, diagnostic)

    def test_scroll_anchor_declaration_matches_runtime(self):
        config = self.root / "jsconfig.json"
        declaration = self.root / "reader-globals.d.ts"
        original = (ROOT / "typings/reader-globals.d.ts").read_text()
        declaration.write_text(original)
        config.write_text(json.dumps({"compilerOptions": {"allowJs": True, "checkJs": True, "noEmit": True,
            "strict": True, "target": "esnext", "moduleDetection": "force"},
            "files": [str(declaration), str(ROOT / "static/reader/ui/reader-scroll-anchor.js")]}))
        check = ["node", ROOT / "node_modules/typescript/bin/tsc", "--project", config]
        self.assert_check(self.run_check(*check), True, "")
        valid_return = "restore(snapshot?: ReaderScrollAnchor | null): boolean;"
        self.assertEqual(original.count(valid_return), 1)
        declaration.write_text(original.replace(valid_return, "restore(snapshot?: ReaderScrollAnchor | null): string;"))
        self.assert_check(self.run_check(*check), False, "TS2322")

    def test_search_session_declaration_matches_strict_runtime(self):
        config = self.root / "jsconfig.json"
        declaration = self.root / "reader-globals.d.ts"
        original = (ROOT / "typings/reader-globals.d.ts").read_text()
        declaration.write_text(original)
        self.assertIn("static/search/execution/application/session.js", load_type_config("jsconfig.strict.json")["files"])
        config.write_text(json.dumps({"compilerOptions": {"allowJs": True, "checkJs": True, "noEmit": True,
            "strict": True, "target": "esnext", "moduleDetection": "force"},
            "files": [str(declaration), str(ROOT / "static/search/execution/application/session.js")]}))
        check = ["node", ROOT / "node_modules/typescript/bin/tsc", "--project", config]
        self.assert_check(self.run_check(*check), True, "")
        for before, after in [
            ("openSearchSessionDB(): Promise<IDBDatabase>;", "openSearchSessionDB(): Promise<string>;"),
            ("persistSearchSession(): Promise<void>;", "persistSearchSession(): Promise<number>;"),
            ("restoreSearchSession(): Promise<boolean>;", "restoreSearchSession(): Promise<string>;")
        ]:
            self.assertEqual(original.count(before), 1)
            declaration.write_text(original.replace(before, after))
            self.assert_check(self.run_check(*check), False, "TS2322")
        declaration.write_text(original)
        implementation = self.root / "static/search-session.js"
        source = (ROOT / "static/search/execution/application/session.js").read_text()
        before = "return { openSearchSessionDB, persistSearchSession, restoreSearchSession };"
        self.assertEqual(source.count(before), 1)
        config.write_text(json.dumps({"compilerOptions": {"allowJs": True, "checkJs": True, "noEmit": True,
            "strict": True, "target": "esnext", "moduleDetection": "force"}, "files": [str(declaration), str(implementation)]}))
        for after in [
            'return { openSearchSessionDB: async () => "bad", persistSearchSession, restoreSearchSession };',
            'return { openSearchSessionDB, persistSearchSession: async () => 42, restoreSearchSession };',
            'return { openSearchSessionDB, persistSearchSession, restoreSearchSession: async () => "bad" };'
        ]:
            implementation.write_text(source.replace(before, after))
            self.assert_check(self.run_check(*check), False, "TS2322")

    def test_search_session_rejects_invalid_policy_and_return_types(self):
        source = self.root / "static/session-usage.js"
        config = self.root / "jsconfig.json"
        config.write_text(json.dumps({"compilerOptions": {"allowJs": True, "checkJs": True, "noEmit": True,
            "strict": True, "target": "esnext"}, "files": [str(ROOT / "typings/reader-globals.d.ts"), str(source)]}))
        check = ["node", ROOT / "node_modules/typescript/bin/tsc", "--project", config]
        source.write_text('const s=VoiceOfMLSearchSession.createSearchSession({canPersist:()=>true,canRestore:t=>!t||t.protocol==="https:"});\n'
                          '/** @type {Promise<boolean>} */ const restored=s.restoreSearchSession();\n')
        self.assert_check(self.run_check(*check), True, "")
        source.write_text('const s=VoiceOfMLSearchSession.createSearchSession({canPersist:()=>true,canRestore:()=>true});\n'
                          '/** @type {Promise<string>} */ const db=s.openSearchSessionDB();\n')
        self.assert_check(self.run_check(*check), False, "TS2322")
        source.write_text('const s=VoiceOfMLSearchSession.createSearchSession({canPersist:()=>true,canRestore:()=>true});\n'
                          '/** @type {Promise<number>} */ const saved=s.persistSearchSession();\n')
        self.assert_check(self.run_check(*check), False, "TS2322")
        source.write_text('VoiceOfMLSearchSession.createSearchSession({canPersist:()=>"yes",canRestore:()=>true});\n')
        self.assert_check(self.run_check(*check), False, "TS2322")
        source.write_text('VoiceOfMLSearchSession.createSearchSession({canPersist:()=>true,canRestore:()=>1});\n')
        self.assert_check(self.run_check(*check), False, "TS2322")
        source.write_text('const s=VoiceOfMLSearchSession.createSearchSession({canPersist:()=>true,canRestore:()=>true});\n'
                          '/** @type {Promise<string>} */ const restored=s.restoreSearchSession();\n')
        self.assert_check(self.run_check(*check), False, "TS2322")

    def test_reader_navigation_exact_contract_rejects_wrong_usage_and_untrusted_json(self):
        original = load_type_config("jsconfig.search-exact.json")
        files = [str(ROOT / file) for file in original["files"]]
        source = self.root / "static/navigation-type-usage.js"
        config = self.root / "jsconfig-navigation.json"
        config.write_text(json.dumps({"compilerOptions": original["compilerOptions"], "files": files + [str(source)]}))
        check = ["node", ROOT / "node_modules/typescript/bin/tsc", "--project", config]
        source.write_text('const nav=VoiceOfMLReaderNavigation.createNavigation("/reader.html");\n'
                          'const saved=nav.saved(); if(typeof saved === "object" && saved !== null && "readerUrl" in saved) '
                          'console.log(saved.readerUrl);\n'
                          '/** @type {HTMLIFrameElement|null} */ const frame=nav.backgroundReader;\n'
                          'nav.clear(new URL("https://example.test")); nav.disposeBackground();\n')
        self.assert_check(self.run_check(*check), True, "")
        cases = [
            ('const n=VoiceOfMLReaderNavigation.createNavigation(42);', 'TS2345'),
            ('const n=VoiceOfMLReaderNavigation.createNavigation("/reader.html"); n.parse(42);', 'TS2345'),
            ('const n=VoiceOfMLReaderNavigation.createNavigation("/reader.html"); n.mergeSearchParams("/", "", {keys:[3]});', 'TS2322'),
            ('const n=VoiceOfMLReaderNavigation.createNavigation("/reader.html"); n.saved().readerUrl;', 'TS2571'),
            ('const n=VoiceOfMLReaderNavigation.createNavigation("/reader.html");\n/** @type {string} */ const frame=n.backgroundReader;', 'TS2322'),
            ('const n=VoiceOfMLReaderNavigation.createNavigation("/reader.html");\n/** @type {HTMLIFrameElement} */ const frame=n.replace("/reader.html", {});', 'TS2322'),
            ('VoiceOfMLReaderNavigation.createNavigation("/reader.html", {resume:42});', 'TS2322'),
        ]
        for program, error in cases:
            with self.subTest(program=program):
                source.write_text(program + '\n')
                self.assert_check(self.run_check(*check), False, error)

        # Compile an isolated physical copy of the implementation with the
        # production exact options; a permissive declaration alone cannot pass.
        implementation = self.root / "static/search/reader-host/application/navigation.js"
        implementation.parent.mkdir(parents=True, exist_ok=True)
        body = (ROOT / "static/search/reader-host/application/navigation.js").read_text()
        implementation.write_text(body)
        declarations = ROOT / "typings/reader-globals.d.ts"
        config.write_text(json.dumps({"compilerOptions": original["compilerOptions"],
                                      "files": [str(declarations), str(implementation)]}))
        self.assert_check(self.run_check(*check), True, "")
        anchors = [
            ('/** @param {string | URL} raw */\n    function parse(raw)',
             '/** @param {number} raw */\n    function parse(raw)'),
            ('/** @returns {unknown} */\n    function saved()',
             '/** @returns {number} */\n    function saved()'),
            ('return Object.freeze({\n      parse,',
             'return Object.freeze({\n      parse: () => 123,'),
        ]
        for before, after in anchors:
            with self.subTest(implementation=before):
                self.assertEqual(body.count(before), 1)
                implementation.write_text(body.replace(before, after))
                self.assert_check(self.run_check(*check), False, "TS2322")

    def test_reader_navigation_baseline_gate_fails_closed(self):
        paths = ["static/search/reader-host/application/navigation.js", "scripts/search/check_reader_navigation_baseline.mjs",
                 "tests/search/reader-navigation/test_reader_navigation_baseline.mjs", "scripts/check_tap_contracts.mjs",
                 "static/reader/core/reader-contract.js"]
        for path in paths:
            target = self.root / path
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / path, target)
        check = ["node", paths[1]]
        self.assert_tap_success(self.run_check(*check))
        test = self.root / paths[2]
        source = test.read_text()
        # A new passing case must not require updating the self-test's total.
        test.write_text(source + "\ntest('additional navigation contract', () => {});\n")
        self.assert_tap_success(self.run_check(*check))
        for new_name in (
            'replacement revision preserves a Reader opened synchronously during disposal',
            'ordinary replacement carries handoff and focus while releasing background ownership',
            'close recovery validates both search routes without changing history or private handoff',
            'recovery survives late shell load and records handoff only on native link activation',
        ):
            new_anchor = "test('" + new_name + "'"
            self.assertEqual(source.count(new_anchor), 1)
            test.write_text(source.replace(new_anchor, "test('missing new contract'"))
            self.assert_check(self.run_check(*check), False, "all named baseline contracts")
        name = 'remember stores a private reader URL but exposes a sanitized history URL'
        anchor = "test('" + name + "'"
        self.assertEqual(source.count(anchor), 1)
        for replacement in ("test('renamed contract'", "test.skip('" + name + "'", "test.todo('" + name + "'"):
            test.write_text(source.replace(anchor, replacement))
            self.assert_check(self.run_check(*check), False, "all named baseline contracts")
        for extra in ("test('" + name + "', () => {});", "test.skip('extra skip', () => {});",
                      "test.todo('extra todo');", 'console.log("skipped 0");', 'console.log("todo 0");'):
            test.write_text(source + "\n" + extra + "\n")
            self.assert_check(self.run_check(*check), False, "all named baseline contracts")
        test.write_text(source.replace(anchor + ", () => {", anchor + ", () => { throw new Error('navigation baseline failed');"))
        self.assert_check(self.run_check(*check), False, "navigation baseline failed")
        test.unlink()
        self.assert_check(self.run_check(*check), False, "all named baseline contracts")
        test.write_text(source)
        (self.root / paths[0]).unlink()
        self.assert_check(self.run_check(*check), False, "all named baseline contracts")

    def test_reader_navigation_coverage_gate_requires_exact_source_row_and_thresholds(self):
        paths = ["static/search/reader-host/application/navigation.js", "scripts/search/check_reader_navigation_baseline.mjs",
                 "tests/search/reader-navigation/test_reader_navigation_baseline.mjs", "scripts/check_tap_contracts.mjs",
                 "static/reader/core/reader-contract.js"]
        for path in paths:
            target = self.root / path
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / path, target)
        gate = self.root / paths[1]
        original = gate.read_text()
        live = self.run_check('node', paths[1], tap_stdout=True)
        self.assert_tap_success(live)
        report = live.stdout
        module = 'navigation.js'
        message = 'one source row above each minimum'
        self.assert_coverage_child_result(gate, original, report, 0, True, module)
        # Change the report, not the parser, while keeping the child exit status successful.
        [row] = re.findall(rf'(?m)^#\s+{re.escape(module)}\s*\|[^\n]+\n', report)
        for case, replacement in (('missing', ''), ('duplicate', row + row),
                                  ('wrong source', row.replace(module, f'other-{module}', 1))):
            with self.subTest(row=case):
                self.assert_coverage_child_result(gate, original, report.replace(row, replacement, 1), 0, False, message)
        # The shared fixture expects a single-line declaration with spaces around '='.
        fixture_source = re.sub(r'(?m)^[ \t]*const\s+minimum\s*=\s*\[([^]]+)\]\s*;',
                                lambda match: f"const minimum = [{' '.join(match[1].split())}];", original)
        try:
            self.assert_coverage_threshold_fixture(gate, fixture_source, report, module, message)
        finally:
            gate.write_text(original)

    def test_reader_image_loader_coverage_gate_fails_closed(self):
        paths = ["static/reader/formats/reader-image-loader.mjs", "scripts/reader/check_reader_image_loader_coverage.mjs",
                 "scripts/check_tap_contracts.mjs", "tests/reader/images/test_reader_image_loader.mjs",
                 "tests/reader/images/test_reader_image_loader_contract.mjs"]
        for path in paths:
            target = self.root / path
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / path, target)
        check = ["node", paths[1]]
        live_report = self.run_check(*check)
        self.assert_check(live_report, True, "reader-image-loader.mjs |")
        test = self.root / paths[4]
        source = test.read_text()
        name = 'image cancellation settles immediately even when the reader stays active'
        anchor = "test('" + name + "'"
        self.assertEqual(source.count(anchor), 1)
        for replacement in ("test('renamed contract'", "test.skip('" + name + "'", "test.todo('" + name + "'"):
            test.write_text(source.replace(anchor, replacement))
            self.assert_check(self.run_check(*check), False, 'Reader image loader requires named contracts')
        for extra in ("test('" + name + "', () => {});", "test.skip('extra skip', () => {});",
                      "test.todo('extra todo');", 'console.log("skipped 0");', 'console.log("todo 0");'):
            test.write_text(source + "\n" + extra + "\n")
            self.assert_check(self.run_check(*check), False, 'Reader image loader requires named contracts')
        test.unlink()
        self.assert_check(self.run_check(*check), False, 'Reader image loader requires named contracts')
        test.write_text(source)
        legacy = self.root / paths[3]
        legacy_source = legacy.read_text()
        marker = 'Reader image loader: direct load, cleanup, cancellation, HTTP errors and bounded fallback passed'
        self.assertEqual(legacy_source.count(marker), 1)
        legacy.write_text(legacy_source.replace(marker, 'missing completion marker'))
        self.assert_check(self.run_check(*check), False, 'Reader image loader requires named contracts')
        legacy.write_text(legacy_source)
        gate = self.root / paths[1]
        original = gate.read_text()
        anchor = 'const rows = text.split(/\\r?\\n/).flatMap(line => {'
        self.assertEqual(original.count(anchor), 1)
        altered = original.replace(anchor, 'const observedRows = text.split(/\\r?\\n/).flatMap(line => {')
        gate.write_text(altered.replace('const required = [', 'const rows = [];\nconst required = ['))
        self.assert_check(self.run_check(*check), False, 'exactly one source row')
        gate.write_text(original.replace('const required = [', 'const duplicateRows = rows.concat(rows);\nconst required = [')
                        .replace('rows.length !== 1', 'duplicateRows.length !== 1'))
        self.assert_check(self.run_check(*check), False, 'exactly one source row')
        self.assertEqual(original.count('reader-image-loader\\.mjs'), 1)
        gate.write_text(original.replace('reader-image-loader\\.mjs', 'missing-image-loader\\.mjs'))
        self.assert_check(self.run_check(*check), False, 'exactly one source row')
        self.assert_coverage_threshold_fixture(gate, original, live_report.stdout, 'reader-image-loader.mjs',
                                               'Reader image loader requires named contracts')

    def test_pdf_prefetch_contract_gate_fails_closed(self):
        dependencies = ['static/reader/pdf/reader-pdf-search.mjs',
                        'static/reader/pdf/reader-pdf-text-runtime.mjs',
                        'static/reader/search/reader-pdf-book-search.mjs',
                        'static/reader/search/workers/reader-pdf-book-search-worker.mjs',
                        'static/reader/search/reader-pdf-book-url.mjs',
                        'static/reader/search/reader-pdf-search-stream.mjs',
                        'static/reader/search/reader-pdf-search-decode.mjs',
                        'static/reader/search/reader-pdf-partition-shape.mjs',
                        'static/reader/search/reader-pdf-partition-config.mjs',
                        'static/reader/search/reader-pdf-partition-policy.mjs',
                        'static/reader/search/reader-pdf-partition-page.mjs',
                        'static/reader/search/reader-pdf-partition-requests.mjs',
                        'static/reader/search/reader-pdf-book-compact.mjs',
                        'static/reader/search/reader-book-text.js',
                        'static/reader/search/reader-pdf-hit-projection.mjs',
                        'static/reader/search/reader-pdf-book-validate.mjs',
                        'static/reader/core/reader-security.js']
        for path in dependencies:
            target = self.root / path
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / path, target)
        paths = ['scripts/reader/check_pdf_prefetch_contracts.mjs', 'scripts/check_tap_contracts.mjs',
                 'tests/reader/pdf-search/test_pdf_prefetch_schedule.mjs',
                 'tests/reader/pdf-search/test_prefetch_priority.mjs',
                 'tests/reader/pdf-search/handshake-bootstrap.mjs']
        for path in paths:
            target = self.root / path
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / path, target)
        check = ['node', paths[0]]
        message = 'PDF prefetch requires eight passing named contracts'
        self.assert_tap_success(self.run_check(*check))
        for path in paths[2:4]:
            source = self.root / path
            original = source.read_text()
            source.unlink()
            self.assert_check(self.run_check(*check), False, message)
            source.write_text('invalid syntax ! !\n')
            self.assert_check(self.run_check(*check), False, message)
            source.write_text(original)
        source = self.root / paths[2]
        original = source.read_text()
        anchor = "test('scheduled idle prefetch must not cancel a pending foreground PDF search'"
        self.assertEqual(original.count(anchor), 1)
        for replacement in (anchor.replace('test(', 'test.skip('), anchor.replace('scheduled idle', 'renamed idle')):
            source.write_text(original.replace(anchor, replacement))
            self.assert_check(self.run_check(*check), False, message)
        source.write_text(original)
        for name in ('missing OCR manifest reports no concentrated text',
                     'missing OCR source rejects before constructing a search client'):
            anchor = "test('" + name + "'"
            self.assertEqual(original.count(anchor), 1)
            for replacement in ("test('renamed OCR contract'", "test.skip('" + name + "'"):
                source.write_text(original.replace(anchor, replacement))
                self.assert_check(self.run_check(*check), False, message)
        source.write_text(original)
        worker = self.root / paths[4]
        worker_original = worker.read_text()
        worker.write_text("throw new Error('worker did not start');\n")
        self.assert_check(self.run_check(*check), False, message)
        worker.write_text(worker_original)
        self.assert_tap_success(self.run_check(*check))
        gate = self.root / paths[0]
        gate_original = gate.read_text()
        self.assertEqual(gate_original.count('timeout: 45000'), 1)
        gate.write_text(gate_original.replace('timeout: 45000', 'timeout: 1000'))
        source.write_text("import test from 'node:test';\ntest('hang', () => new Promise(() => setInterval(() => {}, 1000)));\n")
        result = subprocess.run(check, cwd=self.root, text=True, stdout=subprocess.PIPE,
                                stderr=subprocess.STDOUT, timeout=10)
        self.assert_check(result, False, message)
        self.assertIn('ETIMEDOUT', result.stdout)

    def test_pdf_book_client_coverage_gate_fails_closed(self):
        paths = ['static/reader/search/reader-pdf-book-search.mjs',
                 'scripts/reader/check_pdf_book_client_coverage.mjs', 'scripts/check_tap_contracts.mjs',
                 'tests/reader/pdf-search/test_pdf_book_client.mjs']
        for path in paths:
            target = self.root / path
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / path, target)
        check = ['node', paths[1]]
        message = 'PDF book-search client requires named contracts'
        self.assert_tap_success(self.run_check(*check))
        source = self.root / paths[3]
        original = source.read_text()
        for name in ('prefetch reentered from progress cannot interrupt search', 'repeated prefetch replaces prefetch'):
            anchor = "test('" + name + "'"
            self.assertEqual(original.count(anchor), 1)
            for replacement in ("test('removed contract'", "test.skip('" + name + "'"):
                source.write_text(original.replace(anchor, replacement))
                self.assert_check(self.run_check(*check), False, message)
        source.write_text(original)
        self.assert_tap_success(self.run_check(*check))
        client = self.root / paths[0]
        client_original = client.read_text()
        guard = '    if (type === "prefetch" && pending && pending.type !== "prefetch")\n      return Promise.reject(new DOMException("Search in progress", "AbortError"));\n'
        self.assertEqual(client_original.count(guard), 1)
        client.write_text(client_original.replace(guard, ''))
        self.assert_check(self.run_check(*check), False, message)
        client.write_text(client_original)
        name = 'a page requested during progress uses the current partial session'
        anchor = "test('" + name + "'"
        self.assertEqual(original.count(anchor), 1)
        for replacement in ("test('renamed contract'", "test.skip('" + name + "'", "test.todo('" + name + "'"):
            source.write_text(original.replace(anchor, replacement))
            self.assert_check(self.run_check(*check), False, message)
        for extra in ("test('" + name + "', () => {});", "test.skip('extra skip', () => {});",
                      "test.todo('extra todo');", 'console.log("skipped 0");', 'console.log("todo 0");',
                      'console.log("pass 9");', 'console.log("end of coverage report");'):
            source.write_text(original + '\n' + extra + '\n')
            self.assert_check(self.run_check(*check), False, message)
        self.assertIn(anchor + ',async()=>{', original)
        source.write_text(original.replace(anchor + ',async()=>{',
                                           anchor + ",async()=>{throw new Error('injected client failure');"))
        self.assert_check(self.run_check(*check), False, 'injected client failure')
        source.unlink()
        self.assert_check(self.run_check(*check), False, message)
        source.write_text(original)
        gate = self.root / paths[1]
        gate_original = gate.read_text()
        self.assertEqual(gate_original.count('[100,100,100]'), 1)
        for minimum in ('[100.01,100,100]', '[100,100.01,100]', '[100,100,100.01]'):
            gate.write_text(gate_original.replace('[100,100,100]', minimum))
            self.assert_check(self.run_check(*check), False, message)
        self.assertEqual(gate_original.count('reader-pdf-book-search\\.mjs'), 1)
        gate.write_text(gate_original.replace('reader-pdf-book-search\\.mjs', 'missing-pdf-book-search\\.mjs'))
        self.assert_check(self.run_check(*check), False, message)

    def test_reader_v3_gates_fail_closed(self):
        paths = ['static/reader/pdf/reader-v3.mjs', 'static/reader/core/reader-contract.js',
                 'static/reader/core/reader-security.js', 'static/reader/pdf/reader-pdf-text-runtime.mjs',
                 'static/reader/pdf/reader-pdf-page-window.mjs', 'static/reader/pdf/reader-pdf-renderer.mjs',
                 'scripts/reader/check_reader_v3_coverage.mjs', 'scripts/reader/check_reader_v3_mutations.mjs',
                 'scripts/check_tap_contracts.mjs', 'tests/reader/pdf-v3/test_reader_v3_untrusted.mjs',
                 'tests/reader/pdf-v3/test_dataset_primary_policy.mjs', 'tests/reader/pdf-v3/test_reader_v3_ocr_retained.mjs',
                 'tests/reader/djvu/test_reader_djvu_only.mjs', 'static/reader/pdf/reader-pdf-text.js']
        for path in paths:
            target = self.root / path
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / path, target)
        # Cover the binary-search miss and LRU eviction without changing gate counts.
        fixture_test = self.root / paths[9]
        content = fixture_test.read_text()
        anchor = "  assert.deepEqual(await repository().textPage(json(indexRef), 1), layer);"
        self.assertEqual(content.count(anchor), 1)
        fixture_test.write_text(content.replace(anchor, anchor + """
  const { partitionFor } = await import('../../../static/reader/pdf/reader-v3.mjs');
  assert.equal(partitionFor([{start: 2, end: 2}], 1), null);
  const calls = [];
  const lru = createV3Repository({pageCount: 1, sourceSha: s, resourceUrl: r => r.path,
    readJson: (url, ref) => { calls.push(ref.sha256); return {url}; }});
  const refs = Array.from({length: 5}, (_, i) => ({...indexRef, sha256: String(i).repeat(64)}));
  for (const r of refs) await lru.read(r);
  await lru.read(refs[0]);
  assert.equal(calls.filter(sha => sha === refs[0].sha256).length, 2);
"""))
        coverage, mutation = ['node', paths[6]], ['node', paths[7]]
        report = self.run_check(*coverage)
        self.assert_tap_success(report)
        self.assert_check(self.run_check(*mutation), True, '"total":7,"killed":7,"survived":0,"errors":0')
        gate, test, source, mutant_gate = (self.root / paths[i] for i in (6, 9, 0, 7))
        gate_original, test_original, source_original, mutant_original = (
            p.read_text() for p in (gate, test, source, mutant_gate))
        try:
            self.assert_coverage_threshold_fixture(gate, gate_original, report.stdout, 'reader-v3.mjs',
                                                   'reader-v3 coverage requires')
            row = r'reader-v3\.mjs\s*\|'
            self.assertEqual(gate_original.count(row), 1)
            gate.write_text(gate_original.replace(row, r'missing-v3\.mjs\s*\|'))
            self.assert_check(self.run_check(*coverage), False, 'reader-v3 coverage requires')
            gate.write_text(gate_original)
            anchor = "test('page map null entry'"
            self.assertEqual(test_original.count(anchor), 1)
            test.write_text(test_original.replace(anchor, "test.skip('page map null entry'"))
            self.assert_check(self.run_check(*coverage), False, 'reader-v3 coverage requires')
            test.write_text(test_original)
            anchor = '!p || p.page !== i + 1'
            self.assertEqual(source_original.count(anchor), 1)
            source.write_text(source_original.replace(anchor, 'p.page !== i + 1'))
            self.assert_check(self.run_check(*mutation), False, 'expected exactly one target')
            source.write_text(source_original)
            test.write_text(test_original + '\nthis is invalid syntax !!!\n')
            self.assert_check(self.run_check(*mutation), False, 'baseline failed')
            test.write_text(test_original)
            diagnostic = 'Missing expected exception (invalid).'
            self.assertEqual(mutant_original.count(diagnostic), 1)
            mutant_gate.write_text(mutant_original.replace(diagnostic, 'unrelated diagnostic'))
            self.assert_check(self.run_check(*mutation), False, 'unexpected failure')
        finally:
            gate.write_text(gate_original)
            test.write_text(test_original)
            source.write_text(source_original)
            mutant_gate.write_text(mutant_original)

    def test_pdf_text_store_timeout_probe_keeps_baseline_deadline(self):
        import ast
        module = ast.parse(Path(__file__).read_text())
        method = next(node for node in ast.walk(module) if isinstance(node, ast.FunctionDef)
                      and node.name == 'test_pdf_text_store_targeted_mutants_fail_closed')
        literals = [node.value for node in ast.walk(method)
                    if isinstance(node, ast.Constant) and isinstance(node.value, str)]
        self.assertIn("    writeFileSync(target,mutant);\n    const result=run();", literals)
        timed = next(value for value in literals if value.startswith('    writeFileSync(target,mutant);\n')
                     and 'timeout:500' in value)
        self.assertIn("killSignal:'SIGKILL'", timed)
        self.assertNotIn('timeout:15000', literals)
        gate = (ROOT / 'scripts/reader/check_pdf_text_store_mutations.mjs').read_text()
        self.assertEqual(gate.count("const run=()=>spawnSync(process.execPath,args,{encoding:'utf8',timeout:15000,killSignal:'SIGKILL'});"), 1)
        self.assertEqual(gate.count("const baseline=run();"), 1)
        self.assertEqual(gate.count("    writeFileSync(target,mutant);\n    const result=run();"), 1)

    def test_pdf_text_store_targeted_mutants_fail_closed(self):
        paths = ['static/reader/pdf/reader-pdf-text-store.mjs',
                 'scripts/reader/check_pdf_text_store_mutations.mjs',
                 'tests/reader/pdf-search/test_pdf_text_store.mjs']
        for path in paths:
            target = self.root / path
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / path, target)
        gate = self.root / paths[1]
        script = gate.read_text()
        # Exercise one targeted mutant per run without changing its logic.
        anchor = 'const counts = countMutantResults(probes);'
        self.assertEqual(script.count(anchor), 1)
        script = script.replace(anchor, 'const counts = countMutantResults(probes.slice(0, 1));')
        test = self.root / paths[2]
        original = test.read_text()
        name = 'synchronous work throw aborts queued write before promise settles'
        anchor = "test('" + name + "'"
        self.assertEqual(original.count(anchor), 1)
        cases = {
            'syntax': original + '\nthis is invalid javascript !\n',
            'missing': original.replace(anchor, "test('renamed contract'"),
            'skip': original.replace(anchor, "test.skip('" + name + "'"),
            'unexpected assertion': original.replace(anchor + ',async()=>{',
                anchor + ",async()=>{throw new (await import('node:assert')).AssertionError({message:'wrong'});"),
            'forged output': original + '\nconsole.log("pass 1");\n',
        }
        for label, content in cases.items():
            with self.subTest(label=label):
                self.assertNotEqual(content, original)
                test.write_text(content)
                gate.write_text(script)
                result = self.run_check('node', paths[1])
                self.assert_check(result, False, '"killed":0,"survived":0,"errors":1')
        # Timeout only the mutant: the unmodified source completes normally.
        test.write_text(original)
        before = "after:'catch (_) {}\\n        }).catch(reject);'"
        self.assertEqual(script.count(before), 1)
        # Only shorten the injected mutant deadline. Keep the baseline's real
        # 15s budget so slow startup cannot masquerade as the intended timeout.
        mutant_setup = """    writeFileSync(target,mutant);
    const result=run();"""
        self.assertEqual(script.count(mutant_setup), 1)
        timed_mutant = """    writeFileSync(target,mutant);
    const result=spawnSync(process.execPath,args,{encoding:'utf8',timeout:500,killSignal:'SIGKILL'});"""
        gate.write_text(script.replace(before, "after:'catch (_) { while (true) {} }\\n        }).catch(reject);'")
                        .replace(mutant_setup, timed_mutant))
        result = self.run_check('node', paths[1])
        self.assert_check(result, False, '"killed":0,"survived":0,"errors":1')
        self.assertIn('timed out or failed to execute', result.stdout)

    def test_pdf_text_store_gates_fail_closed(self):
        paths = ['static/reader/pdf/reader-pdf-text-store.mjs',
                 'scripts/reader/check_pdf_text_store_coverage.mjs', 'scripts/reader/check_pdf_text_store_mutations.mjs',
                 'scripts/check_tap_contracts.mjs', 'tests/reader/pdf-search/test_pdf_text_store.mjs']
        for path in paths:
            target = self.root / path
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / path, target)
        coverage = ['node', paths[1]]
        mutation = ['node', paths[2]]
        message = 'PDF text-store coverage requires named contracts and exactly one source row above each minimum'
        live = self.run_check(*coverage, tap_stdout=True)
        self.assert_tap_success(live)
        self.assert_check(self.run_check(*mutation), True, '"total":19,"killed":19,"survived":0,"errors":0')
        source = self.root / paths[4]
        original = source.read_text()
        name = 'entry, age, time reversal and invalid arguments fail closed'
        anchor = "test('" + name + "'"
        self.assertEqual(original.count(anchor), 1)
        for replacement in ("test('renamed contract'", "test.skip('" + name + "'", "test.todo('" + name + "'"):
            source.write_text(original.replace(anchor, replacement))
            self.assert_check(self.run_check(*coverage), False, message)
        for extra in ("test.skip('extra skip', () => {});", "test.todo('extra todo');",
                      'console.log("skipped 0");', 'console.log("pass 20");'):
            source.write_text(original + '\n' + extra + '\n')
            self.assert_check(self.run_check(*coverage), False, message)
        for added in ('zero ledger detects hidden pages and asymmetric counters',
                      'empty zero ledger counts without clearing',
                      'zero ledger count handler throw aborts before settlement',
                      'zero ledger count sync failure rolls back before settlement',
                      'zero ledger count request failure rolls back before settlement'):
            added_anchor = "test('" + added + "'"
            self.assertEqual(original.count(added_anchor), 1)
            for replacement in ("test('renamed contract'", "test.skip('" + added + "'", "test.todo('" + added + "'"):
                source.write_text(original.replace(added_anchor, replacement))
                self.assert_check(self.run_check(*coverage), False, message)
        source.write_text(original.replace(anchor + ',async()=>{',
                                           anchor + ",async()=>{throw new Error('injected store failure');"))
        self.assert_check(self.run_check(*coverage), False, 'injected store failure')
        source.write_text(original)
        gate = self.root / paths[1]
        gate_original = gate.read_text()
        report = live.stdout
        module = 'reader-pdf-text-store.mjs'
        self.assert_coverage_child_result(gate, gate_original, report, 0, True, module)
        [row] = re.findall(rf'(?m)^#\s+{re.escape(module)}\s*\|[^\n]+\n', report)
        for case, replacement in (('missing', ''), ('duplicate', row + row),
                                  ('wrong source', row.replace(module, f'other-{module}', 1))):
            with self.subTest(row=case):
                self.assert_coverage_child_result(gate, gate_original, report.replace(row, replacement, 1), 0, False, message)
        fixture_source = re.sub(r'(?m)^[ \t]*const\s+minimum\s*=\s*\[([^]]+)\]\s*;',
                                lambda match: f"const minimum = [{' '.join(match[1].split())}];", gate_original)
        try:
            self.assert_coverage_threshold_fixture(gate, fixture_source, report, module, message)
        finally:
            gate.write_text(gate_original)
        # A targeted mutant must not be killed by a different assertion or a
        # syntax error, even if the expected diagnostic is printed elsewhere.
        marker = "    const result=store.put(1,'x').then(value=>{events.push('settled');return value;});\n    assert.equal(await result,false,'synthetic transaction error must fail');"
        self.assertEqual(original.count(marker), 1)
        for injected in ("    assert.fail('unrelated');\n",
                         "    console.log('prevented error must abort before settlement');\n    assert.fail('unrelated');\n"):
            source.write_text(original.replace(marker, injected + marker))
            result = self.run_check(*mutation)
            self.assert_check(result, False, 'transaction error handler removed: baseline failed')
            self.assertIn('"killed":1,"survived":0,"errors":1', result.stdout)
        source.write_text(original + '\nthis is not valid javascript !\n')
        result = self.run_check(*mutation)
        self.assert_check(result, False, 'sync throw does not abort: baseline failed')
        self.assertIn('"killed":0,"survived":0,"errors":1', result.stdout)
        source.write_text(original.replace("assert.equal(await pdfTextStoreKey(data),a);",
                                           "assert.equal(await pdfTextStoreKey(data),a);\n  throw new Error('unrelated');"))
        result = self.run_check(*mutation)
        self.assert_check(result, False, 'cache key omits version: baseline failed')
        self.assertIn('"killed":4,"survived":0,"errors":1', result.stdout)
        for line, diagnostic in (("assert.equal(await store.get(2),null,'TTL is exclusive at the boundary');",
                                  'expired page accepted mutant survived'),
                                 ("assert.equal(await store.get(1),null,'corrupt ledger must purge old page');assert.equal(await store.get(2),'new');",
                                  'corrupt ledger retained mutant survived'),
                                 ("assert.equal(await store.get(2),'y'.repeat(30),'failed replacement must preserve original page');",
                                  'full replacement commits deletion: unexpected failure')):
            self.assertEqual(original.count(line), 1)
            source.write_text(original.replace(line, ''))
            self.assert_check(self.run_check(*mutation), False, diagnostic)

    def test_reader_text_coverage_gate_fails_closed(self):
        paths = ['static/reader/formats/reader-text-format.mjs',
                 'scripts/reader/check_reader_text_coverage.mjs', 'scripts/check_tap_contracts.mjs',
                 'tests/reader/text/test_reader_text_baseline.mjs',
                 'tests/reader/text/test_reader_text_faults.mjs',
                 'static/reader/ui/reader-speech.mjs']
        for path in paths:
            target = self.root / path
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / path, target)
        check = ['node', paths[1]]
        message = 'Reader text requires named contracts and exactly one source row above each minimum'
        live = self.run_check(*check, tap_stdout=True)
        self.assert_tap_success(live)
        source = self.root / paths[3]
        original = source.read_text()
        name = 'stream rejects an oversized body and cancels its reader'
        anchor = "test('" + name + "'"
        self.assertEqual(original.count(anchor), 1)
        for replacement in ("test('renamed contract'", "test.skip('" + name + "'", "test.todo('" + name + "'"):
            source.write_text(original.replace(anchor, replacement))
            self.assert_check(self.run_check(*check), False, message)
        for extra in ("test('" + name + "', () => {});", "test.skip('extra skip', () => {});",
                      "test.todo('extra todo');", 'console.log("skipped 0");', 'console.log("todo 0");',
                      'console.log("pass 15");', 'console.log("end of coverage report");'):
            source.write_text(original + '\n' + extra + '\n')
            self.assert_check(self.run_check(*check), False, message)
        self.assertIn(anchor + ',async()=>{', original)
        source.write_text(original.replace(anchor + ',async()=>{',
                                           anchor + ",async()=>{throw new Error('injected text failure');"))
        self.assert_check(self.run_check(*check), False, 'injected text failure')
        source.unlink()
        self.assert_check(self.run_check(*check), False, message)
        source.write_text(original)
        gate = self.root / paths[1]
        gate_original = gate.read_text()
        report = live.stdout
        module = 'reader-text-format.mjs'
        self.assert_coverage_child_result(gate, gate_original, report, 0, True, module)
        [row] = re.findall(rf'(?m)^#\s+{re.escape(module)}\s*\|[^\n]+\n', report)
        for case, replacement in (('missing', ''), ('duplicate', row + row),
                                  ('wrong source', row.replace(module, f'other-{module}', 1))):
            with self.subTest(row=case):
                self.assert_coverage_child_result(gate, gate_original, report.replace(row, replacement, 1), 0, False, message)
        fixture_source = re.sub(r'(?m)^[ \t]*const\s+minimum\s*=\s*\[([^]]+)\]\s*;',
                                lambda match: f"const minimum = [{' '.join(match[1].split())}];", gate_original)
        try:
            self.assert_coverage_threshold_fixture(gate, fixture_source, report, module, message)
        finally:
            gate.write_text(gate_original)

    def test_reader_media_coverage_gate_fails_closed(self):
        paths = ['static/reader/formats/reader-media-format.mjs',
                 'scripts/reader/check_reader_media_coverage.mjs', 'scripts/check_tap_contracts.mjs',
                 'tests/reader/media/test_reader_media_baseline.mjs',
                 'tests/reader/media/test_reader_media_metadata.mjs',
                 'tests/reader/copy_reader_vendor.test.mjs',
                 'tests/reader/media/test_ruffle_closure.mjs', 'tests/service_worker/test_ruffle_retention.js',
                 'scripts/build/copy_reader_vendor.mjs',
                 'scripts/build/check_reader_release.mjs', 'static/reader-resources.js', 'static/sw.js', 'static/reader.html',
                 'static/reader/core/reader-source.mjs', 'static/reader/core/reader-document-loader.mjs']
        for path in paths:
            target = self.root / path
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / path, target)
        check = ['node', paths[1]]
        message = 'Reader media requires named contracts and exactly one source row'
        source = self.root / paths[4]
        added = 'extra passing media test'
        original = source.read_text() + f'\ntest({added!r}, () => {{ assert.equal(new FakeMedia("audio").tagName, "audio"); }});\n'
        source.write_text(original)
        report = self.run_check(*check, timeout=120, tap_stdout=True)
        self.assert_tap_success(report, multiple_reports=True)
        primary_report, separator, _ = report.stdout.partition('\nTAP version 13\n')
        self.assertTrue(separator)
        self.assertIn(f'# Subtest: {added}\n', primary_report)
        primary_report += '\n'
        total = len(re.findall(r'(?m)^ok \d+ - ', primary_report))
        row = r'^#\s+reader-media-format\.mjs\s*\|[^\n]*'

        # A real console log collides with the summary even though Node's tests pass.
        source.write_text(original + f'\nconsole.log("pass {total}");\n')
        forged = self.run_check(*check)
        self.assert_check(forged, False, message)
        self.assertEqual(forged.stdout.splitlines().count(f'# pass {total}'), 2)

        # Real runner failures, including a coverage loss with unchanged passing contracts.
        name = 'resource cleanup rejects pending metadata and removes listeners'
        anchor = f'test({name!r}, async () => {{'
        self.assertEqual(original.count(anchor), 1)
        source.write_text(original.replace(anchor, anchor + " throw new Error('injected media failure');"))
        self.assert_check(self.run_check(*check), False, 'injected media failure')
        source.unlink()
        self.assert_check(self.run_check(*check), False, message)
        unknown_duration = '    {restorationReady:true,time:4,duration:Infinity,expected:4},\n'
        self.assertEqual(original.count(unknown_duration), 1)
        source.write_text(original.replace(unknown_duration, ''))
        regression = self.run_check(*check, tap_stdout=True)
        self.assert_check(regression, False, message)
        self.assert_passing_tap(regression.stdout)
        self.assertEqual(re.findall(r'(?m)^# Subtest: .+$', regression.stdout),
                         re.findall(r'(?m)^# Subtest: .+$', primary_report))
        self.assertIn('branch coverage', regression.stdout + regression.stderr)
        [baseline_row] = re.findall(row, primary_report, flags=re.M)
        [regression_row] = re.findall(row, regression.stdout, flags=re.M)
        self.assertLess(float(regression_row.split('|')[2]), float(baseline_row.split('|')[2]))

        # Replay report-only corruptions with exit status 0 so the parser must reject them.
        gate = self.root / paths[1]
        gate_original = gate.read_text()

        def replace_line(pattern, replacement):
            tap, count = re.subn(pattern + r'\n', lambda _: replacement, primary_report, flags=re.M)
            self.assertEqual(count, 1, pattern)
            return tap

        inflated = primary_report.replace(f'\n1..{total}\n# tests {total}\n# suites 0\n# pass {total}\n',
                                          f'\n1..{total + 1}\n# tests {total + 1}\n# suites 0\n# pass {total + 1}\n')
        self.assertNotEqual(inflated, primary_report)
        cases = {
            'missing plan': replace_line(r'^1\.\.\d+', ''),
            'missing tests total': replace_line(r'^# tests \d+', ''),
            'missing pass total': replace_line(r'^# pass \d+', ''),
            'duplicate plan': primary_report + f'1..{total}\n',
            'logged plan': primary_report + f'# 1..{total}\n',
            'logged pass': primary_report + f'# pass {total}\n',
            'malformed tests line': primary_report + '# tests bogus\n',
            'mismatched pass total': replace_line(r'^# pass \d+', f'# pass {total - 1}\n'),
            'inflated but matching totals': inflated,
            'nonsequential result': replace_line(rf'^ok \d+ - {re.escape(added)}', f'ok {total + 1} - {added}\n'),
            'failed result': replace_line(rf'^ok \d+ - {re.escape(added)}', f'not ok {total} - {added}\n'),
            'skip directive': replace_line(rf'^ok \d+ - {re.escape(added)}', f'ok {total} - {added} # SKIP\n'),
            'todo directive': replace_line(rf'^ok \d+ - {re.escape(added)}', f'ok {total} - {added} # TODO\n'),
            'missing coverage marker': replace_line(r'^# start of coverage report', ''),
            'duplicate coverage marker': primary_report + '# end of coverage report\n',
            'missing source row': replace_line(row, ''),
            'duplicate source row': primary_report + baseline_row + '\n',
        }
        for summary in ('fail', 'cancelled', 'skipped', 'todo'):
            cases[f'nonzero {summary}'] = replace_line(rf'^# {summary} 0', f'# {summary} 1\n')
        for summary in ('skipped', 'todo'):
            cases[f'logged {summary}'] = primary_report + f'# {summary} 0\n'
        for contract in (name, 'stalled proxy retries the proxy instead of the blocked dataset host'):
            self.assertEqual(primary_report.count(contract), 2)
            cases[f'missing {contract}'] = primary_report.replace(contract, 'renamed contract')
        cases['duplicate required name'] = primary_report.replace(added, name)
        for index, metric in enumerate(('line', 'branch', 'function')):
            scores = ['100.00'] * 3
            scores[index] = '99.99'
            cases[f'low {metric} coverage'] = replace_line(row, '# reader-media-format.mjs | ' + ' | '.join(scores) + ' |\n')
        self.assert_coverage_child_result(gate, gate_original, primary_report, 0, True, '')
        self.assert_coverage_child_result(gate, gate_original, primary_report, 1, False, message)
        for case, tap in cases.items():
            with self.subTest(case=case):
                self.assert_coverage_child_result(gate, gate_original, tap, 0, False, message)

    def test_reader_djvu_contract_gate_fails_closed(self):
        for name in ('scripts/reader/check_reader_djvu_contracts.mjs', 'scripts/check_tap_contracts.mjs'):
            target = self.root / name
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / name, target)
        # V8 resolves symlinks before applying coverage includes. Copy the
        # source into the fixture so the exact source row is really measured.
        shutil.copytree(ROOT / 'static/reader', self.root / 'static/reader')
        shutil.copyfile(ROOT / 'static/reader-resources.js', self.root / 'static/reader-resources.js')
        names = ('only', 'png', 'range', 'range_fallback', 'scheduler', 'source_integrity', 'worker')
        directory = self.root / 'tests/reader/djvu'
        directory.mkdir(parents=True)
        for name in names:
            shutil.copyfile(ROOT / 'tests/reader/djvu' / f'test_reader_djvu_{name}.mjs',
                            directory / f'test_reader_djvu_{name}.mjs')
        boundary = directory / 'test_reader_djvu_range_boundaries.mjs'
        shutil.copyfile(ROOT / 'tests/reader/djvu/test_reader_djvu_range_boundaries.mjs', boundary)
        for name in ('audit', 'text_runtime', 'engine_cleanup'):
            filename = f'test_reader_djvu_{name}.mjs'
            shutil.copyfile(ROOT / 'tests/reader/djvu' / filename, directory / filename)
        # Only the explicit test scripts change in these live negatives; their
        # shared Reader dependencies, cwd and environment stay fixed. Capture
        # successful child results on the clean run, then use that cache read-only.
        preload = self.root / 'djvu-child-replay.mjs'
        preload.write_text('''
import childProcess from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync, readFileSync, writeFileSync} from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';

const {spawnSync} = childProcess;
const cache = new URL('./djvu-child-results.json', import.meta.url);
const replay = existsSync(cache);
const results = new Map(replay ? JSON.parse(readFileSync(cache, 'utf8')) : []);
if (!replay) process.on('exit', code => {
  if (code === 0) writeFileSync(cache, JSON.stringify([...results]));
});
childProcess.spawnSync = (exe, args, options) => {
  const scripts = args.filter(arg => !arg.startsWith('-'));
  if (args[0] !== '--test' || !scripts.length || !scripts.every(script =>
    /^tests[/]reader[/]djvu[/]test_reader_djvu_[a-z_]+[.]mjs$/.test(script) && existsSync(script))) {
    return spawnSync(exe, args, options);
  }
  const inputs = scripts.map(script => createHash('sha256').update(readFileSync(script)).digest('hex'));
  const key = JSON.stringify([exe, args, options, inputs]);
  if (replay && results.has(key)) return results.get(key);
  const result = spawnSync(exe, args, options);
  if (!replay && result.status === 0 && !result.error) results.set(key, result);
  return result;
};
syncBuiltinESMExports();
''')
        check = ['node', '--import', preload.as_uri(), 'scripts/reader/check_reader_djvu_contracts.mjs']
        message = 'DjVu contracts require seven named scripts'
        live = self.run_check(*check, tap_stdout=True)
        self.assert_tap_success(live, multiple_reports=True)
        self.assertTrue((self.root / 'djvu-child-results.json').is_file())
        worker = directory / 'test_reader_djvu_worker.mjs'
        source = worker.read_text()
        marker = 'DjVu Worker bounds, errors, timeout, cancellation and geometry checks passed'
        self.assertEqual(source.count(marker), 1)
        for replacement in ('renamed completion marker', ''):
            worker.write_text(source.replace(marker, replacement))
            self.assert_check(self.run_check(*check), False, message)
        worker.write_text(source + "\nthrow new Error('injected DjVu failure');\n")
        self.assert_check(self.run_check(*check), False, 'injected DjVu failure')
        worker.unlink()
        self.assert_check(self.run_check(*check), False, message)
        for summary in ('skipped 0', 'skipped 1', 'todo 0', 'todo 1', 'pass 7'):
            worker.write_text(source.replace("console.log('" + marker + "'", "console.log('" + summary + "');\nconsole.log('" + marker + "'"))
            self.assert_check(self.run_check(*check), False, message)
        worker.write_text(source)
        gate = self.root / 'scripts/reader/check_reader_djvu_contracts.mjs'
        original = gate.read_text()
        anchor = '...required.map(({name}) => name)'
        self.assertEqual(original.count(anchor), 1)
        gate.write_text(original.replace(anchor, '...required.slice(1).map(({name}) => name)'))
        self.assert_check(self.run_check(*check), False, message)
        gate.write_text(original.replace(anchor, '...required.slice(0, 6).map(({name}) => name)'))
        self.assert_check(self.run_check(*check), False, message)
        gate.write_text(original)
        boundary_source = boundary.read_text()
        boundary_name = 'reads reject invalid lengths and offsets without dispatching new windows'
        self.assertEqual(boundary_source.count(boundary_name), 1)
        boundary.write_text(boundary_source.replace(boundary_name, 'renamed boundary contract'))
        self.assert_check(self.run_check(*check), False, message)
        boundary.write_text(boundary_source.replace("test('" + boundary_name + "'", "test.skip('" + boundary_name + "'"))
        self.assert_check(self.run_check(*check), False, message)
        exact_boundary = 'Content-Range decimal coordinates are bounded and identity-pinned'
        self.assertEqual(boundary_source.count(exact_boundary), 1)
        boundary.write_text(boundary_source.replace(exact_boundary, 'renamed exact boundary'))
        self.assert_check(self.run_check(*check), False, message)
        boundary.write_text(boundary_source.replace("test('" + exact_boundary + "'", "test.skip('" + exact_boundary + "'"))
        self.assert_check(self.run_check(*check), False, message)
        boundary.unlink()
        self.assert_check(self.run_check(*check), False, message)
        boundary.write_text(boundary_source)
        for summary in ('skipped 0', 'todo 0', 'pass 2', 'end of coverage report'):
            boundary.write_text(boundary_source + '\nconsole.log(' + json.dumps(summary) + ');\n')
            self.assert_check(self.run_check(*check), False, message)
        boundary.write_text(boundary_source)
        for name in ('worker', 'scheduler', 'source_integrity'):
            test = directory / f'test_reader_djvu_{name}.mjs'
            body = test.read_text()
            test.write_text(body + '\nconsole.log("end of coverage report");\n')
            self.assert_check(self.run_check(*check), False, message)
            test.write_text(body)

        # The gate prints seven separate child reports. Replay by coverage
        # include, not by call order or by handing each child merged TAP.
        parts = re.split(r'(?=^TAP version 13\n)', live.stdout, flags=re.M)
        self.assertEqual(parts[0], '')
        self.assertEqual(len(parts[1:]), 7)
        reports = {'': parts[1]}
        floors = {'range': (100, 88, 80), 'worker': (100, 93, 100), 'scheduler': (100, 92, 100),
                  'adapter': (99, 90, 100), 'identity': (100, 96, 100), 'loader': (100, 85, 100)}
        keys = {module: f'--test-coverage-include=**/static/reader/pdf/reader-djvu-{module}.mjs' for module in floors}
        rows = {}
        for module, key in keys.items():
            pattern = rf'^#\s+reader-djvu-{module}\.mjs\s*\|[^\n]+\n'
            matches = [(part, row) for part in parts[2:] for row in re.findall(pattern, part, flags=re.M)]
            self.assertEqual(len(matches), 1, module)
            reports[key], rows[module] = matches[0]
        self.assertCountEqual(reports.values(), parts[1:])

        def replay(result, success, failed_child=None):
            child_source = (f'const reports = new Map(Object.entries({json.dumps(result)}));\n'
                            f'const failedChild = {json.dumps(failed_child)};\n'
                            'export function spawnSync(_exe, args) {\n'
                            '  const key = args.find(arg => arg.startsWith("--test-coverage-include=")) ?? "";\n'
                            '  if (!reports.has(key)) throw Error(`Unexpected child: ${key}`);\n'
                            '  return {status: key === failedChild ? 1 : 0, stdout: reports.get(key)};\n'
                            '}\n')
            self.assert_gate_child_fixture(gate, original, child_source, success, '# pass 7' if success else message)

        replay(reports, True)
        for key in reports:
            with self.subTest(failed_child=key or "base suite"):
                replay(reports, False, failed_child=key)
        for module, key in keys.items():
            row = rows[module]
            scores = floors[module]
            header = row.split('|', 1)[0]
            equal = f"{header}| {' | '.join(f'{score:.2f}' for score in scores)} |\n"
            with self.subTest(module=module, case="equal to floor"):
                replay({**reports, key: reports[key].replace(row, equal)}, True)
            cases = {"missing": "", "duplicate": row * 2}
            for index, metric in enumerate(('lines', 'branches', 'functions')):
                values = list(scores)
                values[index] -= 0.01
                cases[metric] = f"{header}| {' | '.join(f'{value:.2f}' for value in values)} |\n"
            for case, replacement in cases.items():
                with self.subTest(module=module, case=case):
                    changed = reports[key].replace(row, replacement)
                    replay({**reports, key: changed}, False)

    def test_reader_lifecycle_coverage_gate_fails_closed(self):
        paths = ["static/reader/core/reader-lifecycle.mjs", "scripts/reader/check_reader_lifecycle_coverage.mjs",
                 "scripts/check_tap_contracts.mjs", "tests/reader/lifecycle/test_reader_lifecycle.mjs"]
        for path in paths:
            target = self.root / path
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / path, target)
        check = ["node", paths[1]]
        report = self.run_check(*check)
        self.assert_check(report, True, 'reader-lifecycle.mjs |')
        test = self.root / paths[3]
        source = test.read_text()
        name = 'error classification preserves dynamic getter access and uncoerced matching codes'
        anchor = "test('" + name + "'"
        self.assertEqual(source.count(anchor), 1)
        for replacement in ("test('renamed contract'", "test.skip('" + name + "'", "test.todo('" + name + "'"):
            test.write_text(source.replace(anchor, replacement))
            self.assert_check(self.run_check(*check), False, 'Reader lifecycle requires named contracts')
        for extra in ("test('" + name + "', () => {});", "test.skip('extra skip', () => {});",
                      "test.todo('extra todo');", 'console.log("skipped 0");', 'console.log("pass 99");',
                      'console.log("duration_ms 1");', 'console.log("end of coverage report");'):
            test.write_text(source + "\n" + extra + "\n")
            self.assert_check(self.run_check(*check), False, 'Reader lifecycle requires named contracts')
        test.unlink()
        self.assert_check(self.run_check(*check), False, 'Reader lifecycle requires named contracts')
        test.write_text(source)
        gate = self.root / paths[1]
        original = gate.read_text()
        anchor = 'const rows = text.split(/\\r?\\n/).flatMap(line => {'
        self.assertEqual(original.count(anchor), 1)
        altered = original.replace(anchor, 'const observedRows = text.split(/\\r?\\n/).flatMap(line => {')
        gate.write_text(altered.replace('const required = [', 'const rows = [];\nconst required = ['))
        self.assert_check(self.run_check(*check), False, 'exactly one source row')
        gate.write_text(original.replace('const required = [', 'const duplicateRows = rows.concat(rows);\nconst required = [')
                        .replace('rows.length !== 1', 'duplicateRows.length !== 1'))
        self.assert_check(self.run_check(*check), False, 'exactly one source row')
        self.assertEqual(original.count('reader-lifecycle\\.mjs'), 1)
        gate.write_text(original.replace('reader-lifecycle\\.mjs', 'missing-lifecycle\\.mjs'))
        self.assert_check(self.run_check(*check), False, 'exactly one source row')
        self.assert_coverage_threshold_fixture(gate, original, report.stdout, 'reader-lifecycle.mjs',
                                               'Reader lifecycle requires named contracts')

    def test_search_readability_baseline_gate_fails_closed(self):
        paths = ["static/app.js", "scripts/search/check_search_readability_baseline.mjs",
                 "tests/search/baselines/test_search_readability_baseline.mjs", "scripts/check_tap_contracts.mjs",
                 "static/reader/core/reader-contract.js"]
        for path in paths:
            target = self.root / path
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / path, target)
        check = ["node", paths[1]]
        self.assert_tap_success(self.run_check(*check))
        test = self.root / paths[2]
        source = test.read_text()
        name = 'docx without a converted link is rejected before capability lookup'
        anchor = "test('" + name + "'"
        self.assertEqual(source.count(anchor), 1)
        for replacement in ("test('renamed contract'", "test.skip('" + name + "'", "test.todo('" + name + "'"):
            test.write_text(source.replace(anchor, replacement))
            self.assert_check(self.run_check(*check), False, "all named baseline contracts")
        for extra in ("test('" + name + "', () => {});", "test.skip('extra skip', () => {});",
                      "test.todo('extra todo');", 'console.log("skipped 0");', 'console.log("todo 0");'):
            test.write_text(source + "\n" + extra + "\n")
            self.assert_check(self.run_check(*check), False, "all named baseline contracts")
        test.write_text(source.replace(anchor + ", () => {", anchor + ", () => { throw new Error('readability failed');"))
        self.assert_check(self.run_check(*check), False, "readability failed")
        test.unlink()
        self.assert_check(self.run_check(*check), False, "all named baseline contracts")
        test.write_text(source)
        app = self.root / paths[0]
        app.write_text(app.read_text().replace('function isReadableRecord(', 'function renamedReadableRecord('))
        self.assert_check(self.run_check(*check), False, 'expected one original isReadableRecord definition')
        shutil.copyfile(ROOT / paths[0], app)
        fragment = self.root / 'readability-fragment.js'
        fragment.write_text('function isReadableRecord() { return true; }')
        result = subprocess.run(check, cwd=self.root, text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                env={**os.environ, 'READABILITY_BASELINE_FRAGMENT': str(fragment)})
        self.assert_check(result, False, 'all named baseline contracts')

    def test_search_folder_merge_baseline_gate_fails_closed(self):
        paths = ["static/app.js", "scripts/search/check_search_folder_merge_baseline.mjs",
                 "tests/search/baselines/test_search_folder_merge_baseline.mjs"]
        for path in [*paths, "scripts/check_tap_contracts.mjs"]:
            target = self.root / path
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / path, target)
        check = ["node", paths[1]]
        self.assert_tap_success(self.run_check(*check))
        test = self.root / paths[2]
        source = test.read_text()
        name = 'membership is captured before subtree filter access mutates the self array'
        anchor = "test('" + name + "'"
        self.assertEqual(source.count(anchor), 1)
        for replacement in ("test('renamed contract'", "test.skip('" + name + "'", "test.todo('" + name + "'"):
            test.write_text(source.replace(anchor, replacement))
            self.assert_check(self.run_check(*check), False, "all named baseline contracts")
        for extra in ("test('" + name + "', () => {});", "test.skip('extra skip', () => {});",
                      "test.todo('extra todo');"):
            test.write_text(source + "\n" + extra + "\n")
            self.assert_check(self.run_check(*check), False, "all named baseline contracts")
        for extra in ('console.log("skipped 0"); test.skip("extra skip", () => {});',
                      'console.log("todo 0"); test.todo("extra todo");',
                      'console.log("skipped 0");', 'console.log("todo 0");'):
            test.write_text(source + "\n" + extra + "\n")
            self.assert_check(self.run_check(*check), False, "all named baseline contracts")
        test.write_text(source.replace(anchor + ", () => {", anchor + ", () => { throw new Error('folder merge failed');"))
        self.assert_check(self.run_check(*check), False, "folder merge failed")
        test.unlink()
        self.assert_check(self.run_check(*check), False, "all named baseline contracts")
        test.write_text(source)
        app = self.root / paths[0]
        app.write_text(app.read_text().replace("function mergeFolderFilters(", "function renamedFolderFilters("))
        self.assert_check(self.run_check(*check), False, "original inline folder merge")

    def test_search_filter_equality_baseline_gate_fails_closed(self):
        paths = ["static/app.js", "scripts/search/check_search_filter_equality_baseline.mjs",
                 "tests/search/baselines/test_search_filter_equality_baseline.mjs"]
        for path in [*paths, "scripts/check_tap_contracts.mjs"]:
            target = self.root / path
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / path, target)
        check = ["node", paths[1]]
        self.assert_tap_success(self.run_check(*check))
        test = self.root / paths[2]
        source = test.read_text()
        name = 'the current length is re-read after indexed getters mutate it'
        anchor = "test('" + name + "'"
        self.assertEqual(source.count(anchor), 1)
        for replacement in ("test('renamed contract'", "test.skip('" + name + "'", "test.todo('" + name + "'"):
            test.write_text(source.replace(anchor, replacement))
            self.assert_check(self.run_check(*check), False, "all named baseline contracts")
        test.write_text(source + "\ntest('" + name + "', () => {});\n")
        self.assert_check(self.run_check(*check), False, "all named baseline contracts")
        test.write_text(source + "\ntest.skip('additional skip', () => {});\n")
        self.assert_check(self.run_check(*check), False, "all named baseline contracts")
        for extra in ('console.log("skipped 0"); test.skip("extra skip", () => {});',
                      'console.log("todo 0"); test.todo("extra todo");',
                      'console.log("skipped 0");', 'console.log("todo 0");'):
            test.write_text(source + "\n" + extra + "\n")
            self.assert_check(self.run_check(*check), False, "all named baseline contracts")
        test.write_text(source.replace(anchor + ", () => {", anchor + ", () => { throw new Error('filter baseline failed');"))
        self.assert_check(self.run_check(*check), False, "filter baseline failed")
        test.unlink()
        self.assert_check(self.run_check(*check), False, "all named baseline contracts")
        test.write_text(source)
        app = self.root / paths[0]
        app.write_text(app.read_text().replace("function sameSearchFilterValues(", "function renamedFilterValues("))
        self.assert_check(self.run_check(*check), False, "original inline filter comparison")

    def test_search_exact_gate_rejects_unchecked_indexes_and_undefined_optionals(self):
        original = load_type_config("jsconfig.search-exact.json")
        options = original["compilerOptions"]
        for flag in ("allowJs", "checkJs", "noEmit", "strict", "noUncheckedIndexedAccess", "exactOptionalPropertyTypes"):
            self.assertIs(options.get(flag), True, flag)
        required = {"static/search/execution/application/session.js", "static/search/reader-host/application/navigation.js", "static/search/downloads/application/controller.js", "static/search/results/domain/result-identity.js", "static/search/catalog/domain/record-path.js",
                    "static/search/sidebar/domain/folder-selection.js", "static/search/results/virtual/domain/height-index.js", "static/search/shared/domain/stable-stringify.js", "static/search/positions/domain/view-key.js", "static/search/results/domain/recovery.js", "static/search/results/window/domain/page.js", "static/search/sidebar/presentation/markup.js", "static/search/requests/domain/response-validation.js", "static/search/requests/infrastructure/response-cache.js", "static/search/catalog/domain/file-types.js",
                    "static/search/results/presentation/highlight.js", "static/search/results/presentation/size-format.js"}
        required.update({
            "static/search/input/domain/ownership.js",
            "static/search/input/application/controller.js",
            "static/search/results/domain/paging-policy.js",
            "static/search/results/application/paging-controller.js",
            "static/search/results/presentation/paging-status.js",
            "static/search/requests/infrastructure/shared-transport.js",
            "static/search/requests/application/prefetch-controller.js",
            "static/search/results/window/application/page-loader.js",
            "static/search/results/window/presentation/status.js",
            "static/search/sidebar/presentation/filter-list.js",
            "static/search/sidebar/presentation/folder-tree.js",
            "static/search/sidebar/application/filters.js",
            "static/search/sidebar/infrastructure/scroll.js",
            "static/search/sidebar/presentation/directory.js",
            "static/search/sidebar/application/directory.js",
        })
        required.update({
            "typings/reader-globals.d.ts",
            "typings/search-sidebar.d.ts",
            "typings/search-reader-host.d.ts",
            "typings/search-positions.d.ts",
            "typings/search-restoration.d.ts",
            "typings/search-results.d.ts",
            "typings/search-discovery.d.ts",
            "typings/search-bootstrap.d.ts",
            "typings/search-virtual.d.ts",
            "typings/search-reader-assets.d.ts",
            "typings/search-routing.d.ts",
            "typings/search-shell.d.ts",
            "typings/search-history-ambient.d.ts",
            "typings/search-corpus.d.ts",
            "typings/search-snapshots.d.ts",
            "typings/search-execution.d.ts",
            "typings/search-downloads.d.ts",
            "typings/search-response-store.d.ts",
            "typings/search-catalog.d.ts",
            "static/search/reader-assets/infrastructure/scheduling.js",
            "static/search/reader-assets/infrastructure/sidecar.js",
            "static/search/reader-assets/application/snapshot.js",
            "static/search/reader-assets/application/intent-warming.js",
            "static/search/results/virtual/domain/heights.js",
            "static/search/results/virtual/presentation/rows.js",
            "static/search/results/virtual/presentation/scrollbar.js",
            "static/search/results/virtual/application/controller.js",
            "static/search/bootstrap/domain/initial-payload.js",
            "static/search/bootstrap/application/controller.js",
            "static/search/routing/domain/route.js",
            "static/search/routing/application/router.js",
            "static/search/shell/presentation/view.js",
            "static/search/shell/application/controller.js",
            "static/search/corpus/application/client.js",
            "static/search/history/infrastructure/store.js",
            "static/search/history/application/controller.js",
            "static/search/ambient/application/quotation.js",
            "static/search/discovery/application/random.js",
            "static/search/results/presentation/row.js",
            "static/search/results/application/interactions.js",
            "static/search/results/snapshots/domain/copy-budget.js",
            "static/search/results/snapshots/application/store.js",
            "static/search/positions/domain/policy.js",
            "static/search/positions/infrastructure/indexed-db.js",
            "static/search/positions/application/persistence.js",
            "static/search/positions/application/restoration.js",
            "static/search/positions/presentation/controls.js",
            "static/search/reader-host/presentation/return-position.js",
            "static/search/reader-host/application/host.js",
            "static/search/execution/domain/policy.js",
            "static/search/execution/application/controller.js",
            "static/search/downloads/application/batch.js",
            "static/search/downloads/presentation/queue.js",
            "static/search/catalog/domain/sidebar-payload.js",
            "static/search/catalog/application/client.js",
            "static/search/requests/application/response-store.js",
        })
        self.assertEqual(set(original["files"]), required)
        self.assertIn("tsc --project config/types/jsconfig.search-exact.json", json.loads((ROOT / "package.json").read_text())["scripts"]["types"])
        source = self.root / "static/exact-usage.js"
        config = self.root / "jsconfig.json"
        check = ["node", ROOT / "node_modules/typescript/bin/tsc", "--project", config]
        def configure(settings):
            config.write_text(json.dumps({"compilerOptions": settings,
                "files": [*[str(ROOT / name) for name in original["files"]], str(source)]}))
        configure(options)
        source.write_text('/** @param {string[]} values @returns {string} */ function first(values) { return values[0] || ""; }\n')
        self.assert_check(self.run_check(*check), True, "")
        source.write_text('/** @param {string[]} values @returns {string} */ function first(values) { return values[0]; }\n')
        self.assert_check(self.run_check(*check), False, "TS2322")
        configure({**options, "noUncheckedIndexedAccess": False})
        self.assert_check(self.run_check(*check), True, "")
        configure(options)
        source.write_text('/** @type {{name?: string}} */ const item={name:undefined};\n')
        self.assert_check(self.run_check(*check), False, "TS2375")
        configure({**options, "exactOptionalPropertyTypes": False})
        self.assert_check(self.run_check(*check), True, "")
        local_config = self.root / "jsconfig.search-exact.json"
        local_config.write_text(json.dumps(original))
        for name in original["files"]:
            target = self.root / name
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / name, target)
        production_check = ["node", ROOT / "node_modules/typescript/bin/tsc", "--project", local_config]
        self.assert_check(self.run_check(*production_check), True, "")
        module = self.root / "static/search/results/domain/result-identity.js"
        module.write_text(module.read_text() + '\n/** @param {string[]} values @returns {string} */ function probe(values) { return values[0]; }\n')
        self.assert_check(self.run_check(*production_check), False, "TS2322")
        shutil.copyfile(ROOT / "static/search/results/domain/result-identity.js", module)
        module = self.root / "static/search/results/presentation/highlight.js"
        module.write_text(module.read_text() + '\n/** @param {string[]} values @returns {string} */ function probe(values) { return values[0]; }\n')
        self.assert_check(self.run_check(*production_check), False, "TS2322")
        shutil.copyfile(ROOT / "static/search/results/presentation/highlight.js", module)
        module = self.root / "static/search/results/presentation/size-format.js"
        module.write_text(module.read_text() + '\n/** @param {string[]} values @returns {string} */ function probe(values) { return values[0]; }\n')
        self.assert_check(self.run_check(*production_check), False, "TS2322")
        shutil.copyfile(ROOT / "static/search/results/presentation/size-format.js", module)
        module = self.root / "static/search/downloads/application/controller.js"
        module.write_text(module.read_text() + '\n/** @param {string[]} values @returns {string} */ function probe(values) { return values[0]; }\n')
        self.assert_check(self.run_check(*production_check), False, "TS2322")

    def test_size_exact_gate_preserves_original_lookups(self):
        config = self.root / "jsconfig.search-exact.json"
        original = load_type_config("jsconfig.search-exact.json")
        config.write_text(json.dumps(original))
        for name in original["files"]:
            target = self.root / name
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / name, target)
        check = ["node", ROOT / "node_modules/typescript/bin/tsc", "--project", config]
        self.assert_check(self.run_check(*check), True, "")
        module = self.root / "static/search/results/presentation/size-format.js"
        source = module.read_text()
        assertions = [('/** @type {string} */ (m[1])', 'm[1]', "TS2345"),
                      ('@returns {string | object | undefined}', '@returns {string | object}', "TS2322")]
        for assertion, original_lookup, diagnostic in assertions:
            self.assertEqual(source.count(assertion), 1)
            module.write_text(source.replace(assertion, original_lookup))
            self.assert_check(self.run_check(*check), False, diagnostic)

    def test_highlight_exact_gate_preserves_dynamic_escape_lookup(self):
        config = self.root / "jsconfig.search-exact.json"
        original = load_type_config("jsconfig.search-exact.json")
        config.write_text(json.dumps(original))
        for name in original["files"]:
            target = self.root / name
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / name, target)
        check = ["node", ROOT / "node_modules/typescript/bin/tsc", "--project", config]
        self.assert_check(self.run_check(*check), True, "")
        module = self.root / "static/search/results/presentation/highlight.js"
        source = module.read_text()
        assertion = '/** @type {string} */ (HTML_ESCAPE_MAP[ch])'
        self.assertEqual(source.count(assertion), 1)
        module.write_text(source.replace(assertion, 'HTML_ESCAPE_MAP[ch]'))
        self.assert_check(self.run_check(*check), False, "TS2769")

    def test_reader_chapter_exact_gate_checks_original_bounds_invariant(self):
        # Keep the frozen shard ID; probe the scheduler's record initialization instead.
        config = self.materialize_reader_exact_project(load_type_config("jsconfig.reader-exact.json"))
        check = ["node", ROOT / "node_modules/typescript/bin/tsc", "--project", config]
        self.assert_check(self.run_check(*check), True, "")
        module = self.root / "static/reader/formats/reader-chapter-repository.js"
        source = module.read_text()
        assertion = '/** @type {SchedulerRecord<T>} */ (/** @type {unknown} */ ('
        self.assertEqual(source.count(assertion), 1)
        module.write_text(source.replace(assertion, '(('))
        self.assert_check(self.run_check(*check), False, "TS2739")

    def test_reader_image_request_signal_shape_is_exact(self):
        config = self.root / "jsconfig.json"
        source = self.root / "static/image-signal-usage.mjs"
        module = (ROOT / "static/reader/formats/reader-image-loader.mjs").as_posix()
        config.write_text(json.dumps({"compilerOptions": {"allowJs": True, "checkJs": True, "noEmit": True,
            "strict": True, "noUncheckedIndexedAccess": True, "exactOptionalPropertyTypes": True,
            "target": "esnext", "module": "esnext", "moduleResolution": "bundler"},
            "files": [str(ROOT / "typings/reader-globals.d.ts"), module, str(source)]}))
        check = ["node", ROOT / "node_modules/typescript/bin/tsc", "--project", config]
        setup = f'''import {{createReaderImageLoader}} from "{module}";
const options = /** @type {{Parameters<typeof createReaderImageLoader>[0]}} */ (/** @type {{unknown}} */ ({{}}));
const request = options.request;
'''
        source.write_text(setup + 'request("https://example.test", 1, {signal:undefined, priority:"auto"});\n')
        self.assert_check(self.run_check(*check), True, "")
        source.write_text(setup + 'request("https://example.test", 1, {priority:"auto"});\n')
        self.assert_check(self.run_check(*check), False, "TS2741")
        source.write_text(setup + 'request("https://example.test", 1, {signal:null, priority:"auto"});\n')
        self.assert_check(self.run_check(*check), False, "TS2322")

    def test_pdf_first_page_worker_adapter_strict_signatures(self):
        module = (ROOT / "static/reader/pdf/pdf-first-page-worker-adapter.mjs").as_posix()
        source = self.root / "static/pdf-first-page-worker-usage.mjs"
        config = self.root / "jsconfig.json"
        options = load_type_config("jsconfig.reader-exact.json")["compilerOptions"]
        config.write_text(json.dumps({"compilerOptions": options,
            "files": [str(ROOT / "typings/reader-globals.d.ts"), module, str(source)]}))
        check = ["node", ROOT / "node_modules/typescript/bin/tsc", "--project", config]
        prefix = f'import {{makeFirstPageWorkerSource, installFirstPageWorker}} from "{module}";\n'
        valid = ('makeFirstPageWorkerSource("worker");\n'
                 'installFirstPageWorker(new URL("https://example.test/worker.mjs"), "digest", '
                 '{signal:undefined, response:undefined});\n')
        source.write_text(prefix + valid)
        self.assert_check(self.run_check(*check), True, "")
        for expression, diagnostic in [
            ('makeFirstPageWorkerSource(123);', "TS2345"),
            ('installFirstPageWorker(123, "digest");', "TS2345"),
            ('installFirstPageWorker("worker", 123);', "TS2345"),
            ('installFirstPageWorker("worker", "digest", {signal:null});', "TS2322"),
            ('installFirstPageWorker("worker", "digest", {response:Promise.resolve("not a response")});', "TS2322"),
        ]:
            with self.subTest(expression=expression):
                source.write_text(prefix + expression + "\n")
                self.assert_check(self.run_check(*check), False, diagnostic)

        # Removing any implementation parameter annotation must break strict
        # checking; otherwise a permissive signature could hide regressions.
        adapter = self.root / "static/reader/pdf/pdf-first-page-worker-adapter.mjs"
        adapter.parent.mkdir(parents=True, exist_ok=True)
        original = (ROOT / "static/reader/pdf/pdf-first-page-worker-adapter.mjs").read_text()
        local_config = self.materialize_reader_exact_project(load_type_config("jsconfig.reader-exact.json"))
        production_check = ["node", ROOT / "node_modules/typescript/bin/tsc", "--project", local_config]
        self.assert_check(self.run_check(*production_check), True, "")
        for annotation in [
            '/** @template T @param {PromiseLike<T> | T} promise @param {AbortSignal} signal @returns {Promise<T>} */',
            '/** @param {string} source @param {string} needle @param {string} replacement @param {string} label @returns {string} */',
            '/** @param {string} source */',
        ]:
            with self.subTest(missing=annotation):
                self.assertEqual(original.count(annotation), 1)
                adapter.write_text(original.replace(annotation, ""))
                self.assert_check(self.run_check(*production_check), False, "TS7006")
        adapter.write_text(original)

    def test_pdf_book_client_strict_signatures_and_annotations(self):
        module = (ROOT / 'static/reader/search/reader-pdf-book-search.mjs').as_posix()
        source = self.root / 'static/pdf-book-client-usage.mjs'
        config = self.root / 'jsconfig.json'
        options = load_type_config('jsconfig.reader-exact.json')['compilerOptions']
        config.write_text(json.dumps({'compilerOptions': options, 'files': [module, str(source)]}))
        check = ['node', ROOT / 'node_modules/typescript/bin/tsc', '--project', config]
        prefix = (f'import {{createPdfBookSearch}} from "{module}";\n'
                  'const client = createPdfBookSearch({url:"https://example.test",bytes:1,sha256:"a",pageCount:1});\n')
        source.write_text(prefix + '''
const result = await client.search('needle', progress => {
  progress.scanned.toFixed(); progress.pages.toFixed(); progress.results.forEach(hit => hit.boxes.forEach(box => box.box));
});
result.session.toFixed(); (await client.page(50)).total.toFixed();
const prefetched = await client.prefetch();
/** @type {true} */ const ready = prefetched.ready;
/** @type {number | null} */ const session = prefetched.session;
''')
        self.assert_check(self.run_check(*check), True, '')
        for expression, diagnostic in [
            ('createPdfBookSearch({});', 'TS2739'),
            ('createPdfBookSearch({url:"x",bytes:"1",sha256:"a",pageCount:1});', 'TS2322'),
            ('client.search(7);', 'TS2345'),
            ('client.page("1");', 'TS2345'),
            ('(await client.prefetch()).results;', 'TS2339'),
            ('(await client.search("x")).ready;', 'TS2339'),
            ('(await client.prefetch()).session.id;', 'TS2339'),
            ('client.search("x", progress => { progress.scanned.toUpperCase(); });', 'TS2339'),
        ]:
            with self.subTest(expression=expression):
                source.write_text(prefix + expression + '\n')
                self.assert_check(self.run_check(*check), False, diagnostic)
        local_config = self.materialize_reader_exact_project(load_type_config('jsconfig.reader-exact.json'))
        production_check = ['node', ROOT / 'node_modules/typescript/bin/tsc', '--project', local_config]
        self.assert_check(self.run_check(*production_check), True, '')
        local = self.root / 'static/reader/search/reader-pdf-book-search.mjs'
        original = local.read_text()
        for annotation in ('/** @param {PdfBookSearchConfiguration} configuration */',
                           '/** @param {"search" | "page" | "prefetch"} type @param {Record<string, unknown>} values\n'
                           '   * @param {(value: PdfBookSearchProgress) => void} [progress] @returns {Promise<PdfBookSearchResult | PdfBookPrefetchResult>} */',
                           '/** @param {string} query @param {(value: PdfBookSearchProgress) => void} [progress] */',
                           '/** @param {number} offset */'):
            with self.subTest(missing=annotation):
                self.assertEqual(original.count(annotation), 1)
                local.write_text(original.replace(annotation, ''))
                self.assert_check(self.run_check(*production_check), False, 'TS7006')
        local.write_text(original)

    def test_reader_text_strict_signatures_and_annotations(self):
        module = (ROOT / 'static/reader/formats/reader-text-format.mjs').as_posix()
        source = self.root / 'static/text-usage.mjs'
        config = self.root / 'jsconfig.json'
        options = load_type_config('jsconfig.reader-exact.json')['compilerOptions']
        config.write_text(json.dumps({'compilerOptions': options,
            'files': [str(ROOT / 'typings/reader-globals.d.ts'), module, str(source)]}))
        check = ['node', ROOT / 'node_modules/typescript/bin/tsc', '--project', config]
        prefix = (f'import {{createReaderTextFormat}} from "{module}";\n'
                  f'import {{createReaderHtmlFormat}} from "{(ROOT / "static/reader/formats/reader-html-format.mjs").as_posix()}";\n'
                  f'import {{createReaderDocumentLoader}} from "{(ROOT / "static/reader/core/reader-document-loader.mjs").as_posix()}";\n'
                  'const ctx = /** @type {Parameters<typeof createReaderTextFormat>[0]} */ (/** @type {unknown} */ ({}));\n'
                  'const htmlCtx = /** @type {Parameters<typeof createReaderHtmlFormat>[0]} */ (/** @type {unknown} */ ({}));\n'
                  'const html = createReaderHtmlFormat(htmlCtx);\n'
                  'const loaderCtx = /** @type {Parameters<typeof createReaderDocumentLoader>[0]} */ (/** @type {unknown} */ ({}));\n'
                  'const loader = createReaderDocumentLoader(loaderCtx);\n'
                  'const text = createReaderTextFormat(ctx);\n')
        source.write_text(prefix + '''
/** @type {string} */ const encoding = text.detectTextEncoding(new Uint8Array([65]), 'book');
/** @type {Promise<void>} */ const rendering = text.renderPlainText(new Response('synthetic'));
/** @type {Promise<void>} */ const renderingTxt = text.renderTextDocument({response: Promise.resolve(new Response('hello'))});
/** @type {Promise<void>} */ const renderingMd = html.renderMarkdownDocument({response: new Response('hello'), engines: Promise.resolve([])});
text.renderTextDocument(await loader.loadTextDocument());
html.renderMarkdownDocument(loader.loadMarkdownDocument());
''')
        self.assert_check(self.run_check(*check), True, '')
        for expression, diagnostic in [
            ('text.detectTextEncoding("bytes");', 'TS2345'),
            ('text.detectTextEncoding(new Uint8Array(), 123);', 'TS2345'),
            ('text.renderPlainText("not a response");', 'TS2345'),
            ('text.renderTextDocument({});', 'TS2741'),
            ('html.renderMarkdownDocument({response: new Response()});', 'TS2741'),
            ('html.renderMarkdownDocument({response: new Response(), engines: undefined});', 'TS2322'),
            ('text.renderMarkdownDocument(loader.loadMarkdownDocument());', 'TS2339'),
            ('html.renderText(false, {response: new Response()});', 'TS2339'),
            ('/** @type {number} */ const value = text.detectTextEncoding(new Uint8Array());', 'TS2322'),
            ('/** @type {Promise<string>} */ const value = text.renderPlainText(new Response());', 'TS2322'),
            ('createReaderTextFormat({});', 'TS2345'),
        ]:
            with self.subTest(expression=expression):
                source.write_text(prefix + expression + '\n')
                self.assert_check(self.run_check(*check), False, diagnostic)
        local_config = self.materialize_reader_exact_project(load_type_config('jsconfig.reader-exact.json'))
        production_check = ['node', ROOT / 'node_modules/typescript/bin/tsc', '--project', local_config]
        self.assert_check(self.run_check(*production_check), True, '')
        local = self.root / 'static/reader/formats/reader-text-format.mjs'
        original = local.read_text()
        for annotation in ('/** @param {ReaderTextContext} readerContext */', '/** @param {Response} response */',
                           '/** @param {string} value @param {string} [encoding] */',
                           '/** @param {Uint8Array} bytes @param {string} [hint] @param {boolean} [leading] */',
                           '/** @param {ReaderTextPrepared} prepared */'):
            with self.subTest(missing=annotation):
                self.assertEqual(original.count(annotation), 1)
                local.write_text(original.replace(annotation, ''))
                self.assert_check(self.run_check(*production_check), False, 'TS7006')
        local.write_text(original)

    def test_reader_media_strict_signatures_and_annotations(self):
        module = (ROOT / 'static/reader/formats/reader-media-format.mjs').as_posix()
        source = self.root / 'static/media-usage.mjs'
        config = self.root / 'jsconfig.json'
        options = load_type_config('jsconfig.reader-exact.json')['compilerOptions']
        config.write_text(json.dumps({'compilerOptions': options,
            'files': [str(ROOT / 'typings/reader-globals.d.ts'), module, str(source)]}))
        check = ['node', ROOT / 'node_modules/typescript/bin/tsc', '--project', config]
        prefix = (f'import {{createReaderMediaFormat}} from "{module}";\n'
                  'const ctx = /** @type {Parameters<typeof createReaderMediaFormat>[0]} */ (/** @type {unknown} */ ({}));\n'
                  'const media = createReaderMediaFormat(ctx);\n')
        source.write_text(prefix + '''
/** @type {string} */ const time = media.formatMediaTime(Symbol('dynamic'));
/** @type {Promise<void>} */ const audio = media.renderMedia('audio');
/** @type {Promise<void>} */ const video = media.renderMedia('video');
/** @type {Promise<Uint8Array>} */ const flash = media.loadSwfDocument();
media.renderImageDocument(document.createElement('div')); media.renderSwf({custom:true});
ctx.resolvedReaderData = {original_extension: null}; ctx.resolvedReaderData = {original_extension: undefined};
''')
        self.assert_check(self.run_check(*check), True, '')
        for expression, diagnostic in [
            ('media.renderImageDocument("not a Node");', 'TS2345'),
            ('media.renderMedia(42);', 'TS2345'),
            ('/** @type {number} */ const value = media.formatMediaTime(1);', 'TS2322'),
            ('/** @type {Promise<string>} */ const value = media.renderMedia("audio");', 'TS2322'),
            ('/** @type {Promise<string>} */ const value = media.loadSwfDocument();', 'TS2322'),
            ('createReaderMediaFormat({});', 'TS2740'),
            ('ctx.readerAbortController = 7;', 'TS2322'),
            ('ctx.READER_PROXY_TIMEOUT_MS = "slow";', 'TS2322'),
        ]:
            with self.subTest(expression=expression):
                source.write_text(prefix + expression + '\n')
                self.assert_check(self.run_check(*check), False, diagnostic)
        local_config = self.materialize_reader_exact_project(load_type_config('jsconfig.reader-exact.json'))
        production_check = ['node', ROOT / 'node_modules/typescript/bin/tsc', '--project', local_config]
        self.assert_check(self.run_check(*production_check), True, '')
        local = self.root / 'static/reader/formats/reader-media-format.mjs'
        original = local.read_text()
        for annotation in ('/** @param {ReaderMediaContext} readerContext */', '/** @param {unknown} seconds */',
                           '/** @param {Node} image */', '/** @param {string} mode */',
                           '/** @param {unknown} data */', '/** @param {string} message */'):
            with self.subTest(missing=annotation):
                self.assertEqual(original.count(annotation), 1)
                local.write_text(original.replace(annotation, ''))
                self.assert_check(self.run_check(*production_check), False, 'TS7006')
        local.write_text(original)

    def test_reader_lifecycle_strict_signatures_and_annotations(self):
        module = (ROOT / "static/reader/core/reader-lifecycle.mjs").as_posix()
        source = self.root / "static/lifecycle-usage.mjs"
        config = self.root / "jsconfig.json"
        options = load_type_config("jsconfig.reader-exact.json")["compilerOptions"]
        config.write_text(json.dumps({"compilerOptions": options,
            "files": [str(ROOT / "typings/reader-globals.d.ts"), module, str(source)]}))
        check = ["node", ROOT / "node_modules/typescript/bin/tsc", "--project", config]
        prefix = (f'import {{createReaderLifecycle}} from "{module}";\n'
                  'const context = /** @type {Parameters<typeof createReaderLifecycle>[0]} */ (/** @type {unknown} */ ({}));\n'
                  'const lifecycle = createReaderLifecycle(context);\n')
        source.write_text(prefix + '''
/** @type {Promise<number>} */ const number = lifecycle.awaitReader(Promise.resolve(42));
/** @type {Promise<string>} */ const text = lifecycle.awaitReader("ok", null);
/** @type {unknown} */ const code = lifecycle.classifyReaderError(null);
lifecycle.trackReaderResource(() => {}); lifecycle.isReaderGenerationCurrent("search", 1);
''')
        self.assert_check(self.run_check(*check), True, "")
        for expression, diagnostic in [
            ('/** @type {Promise<string>} */ const value = lifecycle.awaitReader(Promise.resolve(42));', 'TS2322'),
            ('lifecycle.awaitReader("ok", 42);', 'TS2345'),
            ('lifecycle.trackReaderResource(42);', 'TS2345'),
            ('lifecycle.isReaderGenerationCurrent("search", "1");', 'TS2345'),
            ('/** @type {string} */ const code = lifecycle.classifyReaderError(null);', 'TS2322'),
        ]:
            with self.subTest(expression=expression):
                source.write_text(prefix + expression + "\n")
                self.assert_check(self.run_check(*check), False, diagnostic)
        local_config = self.materialize_reader_exact_project(load_type_config("jsconfig.reader-exact.json"))
        production_check = ["node", ROOT / "node_modules/typescript/bin/tsc", "--project", local_config]
        self.assert_check(self.run_check(*production_check), True, "")
        lifecycle = self.root / "static/reader/core/reader-lifecycle.mjs"
        original = lifecycle.read_text()
        for annotation in ('/** @param {ReaderLifecycleContext} readerContext */',
                           '/** @param {() => unknown} cleanup */',
                           '/** @template T @param {T | PromiseLike<T>} promise @param {AbortSignal | null} [extraSignal] @returns {Promise<Awaited<T>>} */'):
            with self.subTest(missing=annotation):
                self.assertEqual(original.count(annotation), 1)
                lifecycle.write_text(original.replace(annotation, ""))
                self.assert_check(self.run_check(*production_check), False, "TS7006")
        lifecycle.write_text(original)

    def test_pdf_text_store_type_contract_rejects_invalid_usage(self):
        source = self.root / "static/pdf-text-store-usage.mjs"
        config = self.root / "jsconfig.json"
        options = load_type_config("jsconfig.reader-exact.json")["compilerOptions"]
        module = ROOT / "static/reader/pdf/reader-pdf-text-store.mjs"
        config.write_text(json.dumps({"compilerOptions": options, "files": [str(module), str(source)]}))
        check = ["node", ROOT / "node_modules/typescript/bin/tsc", "--project", config]
        valid = (f'import {{createPdfTextStore, pdfTextStoreKey}} from "{module.as_posix()}";\n'
                 'const identity = {source:"book", version:"v1", pageCount:12, engine:"pdfjs"};\n'
                 'pdfTextStoreKey(identity).then(key => { if (key) { const store=createPdfTextStore(key); '
                 'store.put(1,"text"); store.get(1); store.dispose(); } });\n')
        source.write_text(valid)
        self.assert_check(self.run_check(*check), True, "")
        for bad in ('pdfTextStoreKey({...identity, pageCount:"12"});',
                    'createPdfTextStore(42);',
                    'createPdfTextStore("a").put("1","text");',
                    'createPdfTextStore("a").put(1,123);',
                    'createPdfTextStore("a", {signal:undefined});'):
            with self.subTest(invalid=bad):
                source.write_text(valid + bad + "\n")
                self.assert_check(self.run_check(*check), False, "error TS")

    def test_reader_exact_gate_rejects_unchecked_indexes_and_undefined_optionals(self):
        original = load_type_config("jsconfig.reader-exact.json")
        options = original["compilerOptions"]
        for flag in ("allowJs", "checkJs", "noEmit", "strict", "noUncheckedIndexedAccess", "exactOptionalPropertyTypes"):
            self.assertIs(options.get(flag), True, flag)
        required = {"static/reader/core/reader-diagnostics.mjs", "static/reader/core/reader-document-loader.mjs",
                    "static/reader/core/reader-lifecycle.mjs", "static/reader/core/reader-runtime.js",
                    "static/reader/core/reader-request-manager.js", "static/reader/formats/reader-format-adapters.js",
                    "static/reader/formats/reader-image-loader.mjs", "static/reader/formats/reader-media-format.mjs", "static/reader/formats/reader-text-format.mjs", "static/reader/search/reader-pdf-book-search.mjs", "static/reader/search/reader-pdf-book-url.mjs", "static/reader/search/reader-pdf-search-stream.mjs", "static/reader/search/reader-pdf-search-decode.mjs", "static/reader/search/reader-pdf-partition-shape.mjs", "static/reader/search/reader-pdf-partition-config.mjs", "static/reader/search/reader-pdf-partition-policy.mjs", "static/reader/search/reader-pdf-partition-page.mjs", "static/reader/search/reader-pdf-partition-requests.mjs", "static/reader/search/reader-pdf-book-compact.mjs", "static/reader/search/reader-pdf-book-validate.mjs", "static/reader/formats/reader-chapter-repository.js",
                    "static/reader/ui/reader-document-styles.mjs", "static/reader/pdf/reader-engine-preload.js",
                    "static/reader/pdf/pdf-first-page-worker-adapter.mjs", "static/reader/pdf/reader-djvu-worker.mjs", "static/reader/pdf/reader-djvu-scheduler.mjs", "static/reader/pdf/reader-djvu-adapter.mjs", "static/reader/pdf/reader-djvu-identity.mjs", "static/reader/pdf/reader-djvu-range.mjs", "static/reader/pdf/reader-djvu-loader.mjs", "static/reader/search/reader-chapter-search-proxy-url.mjs", "static/reader/search/reader-chapter-search-index.mjs", "static/reader/pdf/reader-pdf-range-cache.mjs",
                    "static/reader/pdf/reader-pdf-range-hints.mjs", "static/reader/pdf/reader-pdf-network.mjs",
                    "static/reader/pdf/reader-pdf-text-store.mjs",
                    "static/reader/formats/reader-section-virtualizer.js", "static/reader/ui/reader-scroll-anchor.js"}
        fixture = {"typings/reader-globals.d.ts", "tests/reader/core/test_reader_runtime_types.ts"}
        self.assertEqual(set(original["files"]), required | fixture)
        self.assertTrue(required <= set(load_type_config("jsconfig.strict.json")["files"]))
        self.assertIn("tsc --project config/types/jsconfig.reader-exact.json", json.loads((ROOT / "package.json").read_text())["scripts"]["types"])
        source = self.root / "static/exact-usage.js"
        config = self.root / "jsconfig.json"
        check = ["node", ROOT / "node_modules/typescript/bin/tsc", "--project", config]
        def configure(settings):
            config.write_text(json.dumps({"compilerOptions": settings,
                "files": [*[str(ROOT / name) for name in original["files"]], str(source)]}))
        configure(options)
        source.write_text('/** @param {string[]} values @returns {string} */ function first(values) { return values[0] || ""; }\n')
        self.assert_check(self.run_check(*check), True, "")
        source.write_text('/** @param {string[]} values @returns {string} */ function first(values) { return values[0]; }\n')
        self.assert_check(self.run_check(*check), False, "TS2322")
        configure({**options, "noUncheckedIndexedAccess": False})
        self.assert_check(self.run_check(*check), True, "")
        configure(options)
        source.write_text('/** @type {{name?: string}} */ const item={name:undefined};\n')
        self.assert_check(self.run_check(*check), False, "TS2375")
        configure({**options, "exactOptionalPropertyTypes": False})
        self.assert_check(self.run_check(*check), True, "")
        local_config = self.materialize_reader_exact_project(original)
        production_check = ["node", ROOT / "node_modules/typescript/bin/tsc", "--project", local_config]
        self.assert_check(self.run_check(*production_check), True, "")
        # Block scope keeps the probes independent even in classic scripts.
        probe_lines = {}
        for name in sorted(required):
            source = self.root / name
            prefix = source.read_text() + '\n{\n    /** @param {string[]} values @returns {string} */\n'
            probe_lines[name] = prefix.count("\n") + 1
            source.write_text(prefix + '    const probe = (values) => { return values[0]; };\n}\n')
        result = self.run_check(*production_check, "--pretty", "false")
        self.assert_check(result, False, "")
        # A diagnostic from another file or from elsewhere in this file cannot satisfy a probe.
        for name, line in probe_lines.items():
            with self.subTest(source=name):
                self.assertRegex(result.stdout, rf"(?m)^{re.escape(name)}\({line},\d+\): error TS2322:")

    def test_djvu_worker_cyclomatic_complexity_cap(self):
        # Apply the cap to production source, then prove the command actually
        # rejects a newly added function above the limit.
        source = self.root / "static/reader/pdf/reader-djvu-worker.mjs"
        source.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(ROOT / "static/reader/pdf/reader-djvu-worker.mjs", source)
        check = ["node", ROOT / "node_modules/eslint/bin/eslint.js", "--config", ROOT / "eslint.config.mjs",
                 source, "--rule", "complexity: [error, 10]", "--max-warnings", "0"]
        self.assert_check(self.run_check(*check), True, "")
        choices = "".join(f"if (value === {n}) return {n}; " for n in range(11))
        source.write_text(source.read_text() + f"\nfunction overlyComplex(value) {{ {choices} return 0; }}\n")
        self.assert_check(self.run_check(*check), False, "complexity")

    def test_pdf_book_validate_coverage_gate_fails_closed(self):
        paths=['static/reader/search/reader-pdf-book-validate.mjs',
               'tests/reader/pdf-search/test_pdf_book_validate.mjs',
               'scripts/reader/check_pdf_book_validate_coverage.mjs','scripts/check_tap_contracts.mjs']
        for name in paths:
            target=self.root / name;target.parent.mkdir(parents=True,exist_ok=True);shutil.copyfile(ROOT / name,target)
        check=['node',paths[2]];message='PDF book validation requires named contracts and one coverage row'
        self.assert_check(self.run_check(*check),True,'reader-pdf-book-validate.mjs |')
        test=self.root / paths[1];original=test.read_text();marker='page and Unicode mapping bounds reject invalid records'
        anchor="test('"+marker+"'";self.assertEqual(original.count(anchor),1)
        for replacement in ("test('renamed contract'", "test.skip('"+marker+"'", "test.todo('"+marker+"'"):
            test.write_text(original.replace(anchor,replacement));self.assert_check(self.run_check(*check),False,message)
        test.write_text(original+"\nthrow new Error('injected book validation failure');\n")
        self.assert_check(self.run_check(*check),False,'injected book validation failure')
        test.unlink();self.assert_check(self.run_check(*check),False,message);test.write_text(original)
        test.write_text(original+'\nconsole.log("end of coverage report");\n')
        self.assert_check(self.run_check(*check),False,message);test.write_text(original)
        source=self.root / paths[0];body=source.read_text()
        guard='span.end <= length && validBox(span.box)';self.assertEqual(body.count(guard),1)
        source.write_text(body.replace(guard,'validBox(span.box)'))
        self.assert_check(self.run_check(*check),False,'Missing expected exception');source.write_text(body)
        gate=self.root / paths[2];gate_original=gate.read_text()
        for minimum in ('[100.01,100,100]','[100,100.01,100]','[100,100,100.01]'):
            self.assertEqual(gate_original.count('[100,100,100]'),1)
            gate.write_text(gate_original.replace('[100,100,100]',minimum))
            self.assert_check(self.run_check(*check),False,message)
        self.assertEqual(gate_original.count('reader-pdf-book-validate\\.mjs'),1)
        gate.write_text(gate_original.replace('reader-pdf-book-validate\\.mjs','missing-pdf-book-validate\\.mjs'))
        self.assert_check(self.run_check(*check),False,message)

    def test_pdf_book_validate_exact_signature_complexity_and_build(self):
        module=ROOT / 'static/reader/search/reader-pdf-book-validate.mjs'
        source=self.root / 'static/pdf-book-validate-usage.mjs';config=self.root / 'jsconfig.json'
        project=load_type_config('jsconfig.reader-exact.json')
        self.assertIn('static/reader/search/reader-pdf-book-validate.mjs',project['files'])
        self.assertIn('static/reader/search/reader-pdf-book-validate.mjs',load_type_config('jsconfig.strict.json')['files'])
        config.write_text(json.dumps({'compilerOptions':project['compilerOptions'],'files':[str(module),str(source)]}))
        check=['node',ROOT / 'node_modules/typescript/bin/tsc','--project',config]
        prefix=f'import {{validatePdfBookText}} from "{module.as_posix()}";\n'
        source.write_text(prefix+'validatePdfBookText({},1,"x").pages[0]?.text.toUpperCase();\n')
        self.assert_check(self.run_check(*check),True,'')
        for bad in ('validatePdfBookText({},"1");','validatePdfBookText({},1,42);',
                    'validatePdfBookText({},1).pages[0]?.notAField;'):
            with self.subTest(invalid=bad):
                source.write_text(prefix+bad+'\n');self.assert_check(self.run_check(*check),False,'error TS')
        local=self.root / 'static/reader/search/reader-pdf-book-validate.mjs';local.parent.mkdir(parents=True,exist_ok=True)
        body=module.read_text();local.write_text(body)
        config.write_text(json.dumps({'compilerOptions':project['compilerOptions'],'files':[str(local)]}))
        self.assert_check(self.run_check(*check),True,'')
        annotation='/** @param {string} text */'
        self.assertEqual(body.count(annotation),1);local.write_text(body.replace(annotation,''))
        self.assert_check(self.run_check(*check),False,'TS7006');local.write_text(body)
        lint=['node',ROOT / 'node_modules/eslint/bin/eslint.js','--config',ROOT / 'eslint.config.mjs',
              local,'--rule','complexity: [error, 10]','--max-warnings','0']
        self.assert_check(self.run_check(*lint),True,'')
        choices=''.join(f'if (value === {n}) return {n}; ' for n in range(11))
        local.write_text(body+f'\nfunction overlyComplex(value) {{ {choices} return 0; }}\n')
        self.assert_check(self.run_check(*lint),False,'complexity')
        listing=subprocess.check_output(['node','-e',
            'const r=require(process.argv[1]);console.log(JSON.stringify({files:r.buildFiles("github"),runtime:r.runtimePaths("/static/"),shell:r.shellAssets("/static/")}));',
            ROOT / 'static/reader-resources.js'],cwd=ROOT,text=True,timeout=30)
        paths=json.loads(listing);file='reader/search/reader-pdf-book-validate.mjs'
        self.assertEqual(paths['files'].count(file),1)
        self.assertLess(paths['files'].index(file),paths['files'].index('reader/search/reader-book-text.js'))
        self.assertIn('/static/'+file,paths['runtime']);self.assertIn('/static/'+file,paths['shell'])
        self.assertIn('/static/reader/search/reader-book-text.js',paths['shell'])
        # A valid SHA can still name an empty app. Exercise the production
        # release inventory assertion for both sites with synthetic hashes.
        script = self.root / 'check-release-shell.mjs'
        release_gate = (ROOT / 'scripts/build/check_reader_release.mjs').as_uri()
        resources = (ROOT / 'static/reader-resources.js').as_posix()
        script.write_text(f"""import {{createRequire}} from 'node:module';
process.chdir({json.dumps(str(ROOT))});
const {{assertReaderShellWarmed}} = await import('{release_gate}');
const r = createRequire(import.meta.url)('{resources}');
for (const [project, base] of [['github','/search/static/'], ['hf','/static/']]) {{
  const current = file => file.replace(/(\.[^.]+)$/, '.0123456789ab$1');
  const shell = r.shellAssets(base).map(url => base + current(url.slice(base.length)));
  const check = app => assertReaderShellWarmed(app, project, current);
  check(JSON.stringify(shell));
  for (const broken of ['', JSON.stringify(shell.filter(url => !url.includes('reader-pdf-book-validate.'))),
                        JSON.stringify(r.shellAssets(base))]) {{
    let rejected = false;
    try {{ check(broken); }} catch (error) {{ rejected = error.message.includes('warming inventory'); }}
    if (!rejected) throw Error('Invalid shell warming inventory was accepted');
  }}
}}
""")
        self.assert_check(self.run_check('node', script), True, '')

    def test_pdf_search_decode_coverage_gate_fails_closed(self):
        paths=['static/reader/search/reader-pdf-search-decode.mjs',
               'static/reader/search/reader-pdf-search-stream.mjs',
               'tests/reader/pdf-search/test_pdf_search_decode.mjs',
               'scripts/reader/check_pdf_search_decode_coverage.mjs','scripts/check_tap_contracts.mjs']
        for name in paths:
            target=self.root / name;target.parent.mkdir(parents=True,exist_ok=True);shutil.copyfile(ROOT / name,target)
        check=['node',paths[3]];message='PDF search decode requires named contracts and one coverage row'
        self.assert_check(self.run_check(*check),True,'reader-pdf-search-decode.mjs |')
        test=self.root / paths[2];original=test.read_text();marker='corrupt or unexpected digest rejects before decompression'
        anchor="test('"+marker+"'";self.assertEqual(original.count(anchor),1)
        for replacement in ("test('renamed contract'", "test.skip('"+marker+"'", "test.todo('"+marker+"'"):
            test.write_text(original.replace(anchor,replacement));self.assert_check(self.run_check(*check),False,message)
        test.write_text(original+"\nthrow new Error('injected decode failure');\n")
        self.assert_check(self.run_check(*check),False,'injected decode failure')
        test.unlink();self.assert_check(self.run_check(*check),False,message);test.write_text(original)
        test.write_text(original+'\nconsole.log("end of coverage report");\n')
        self.assert_check(self.run_check(*check),False,message);test.write_text(original)
        source=self.root / paths[0];body=source.read_text()
        guard='  if (digest !== expected) throw new Error("PDF_OCR_HASH_MISMATCH");'
        self.assertEqual(body.count(guard),1);source.write_text(body.replace(guard,''))
        self.assert_check(self.run_check(*check),False,'PDF_OCR_HASH_MISMATCH');source.write_text(body)
        gate=self.root / paths[3];gate_original=gate.read_text()
        for minimum in ('[100.01,100,100]','[100,100.01,100]','[100,100,100.01]'):
            self.assertEqual(gate_original.count('[100,100,100]'),1)
            gate.write_text(gate_original.replace('[100,100,100]',minimum))
            self.assert_check(self.run_check(*check),False,message)
        self.assertEqual(gate_original.count('reader-pdf-search-decode\\.mjs'),1)
        gate.write_text(gate_original.replace('reader-pdf-search-decode\\.mjs','missing-pdf-decode\\.mjs'))
        self.assert_check(self.run_check(*check),False,message)

    def test_pdf_search_decode_exact_signature_complexity_and_build(self):
        module=ROOT / 'static/reader/search/reader-pdf-search-decode.mjs'
        source=self.root / 'static/pdf-search-decode-usage.mjs';config=self.root / 'jsconfig.json'
        project=load_type_config('jsconfig.reader-exact.json')
        self.assertIn('static/reader/search/reader-pdf-search-decode.mjs',project['files'])
        self.assertIn('static/reader/search/reader-pdf-search-decode.mjs',load_type_config('jsconfig.strict.json')['files'])
        config.write_text(json.dumps({'compilerOptions':project['compilerOptions'],'files':[str(module),str(source)]}))
        check=['node',ROOT / 'node_modules/typescript/bin/tsc','--project',config]
        prefix=f'import {{readVerifiedPdfSearchText}} from "{module.as_posix()}";\n'
        source.write_text(prefix+'readVerifiedPdfSearchText(new Uint8Array(1),"hash",new AbortController().signal,10).then(x=>x.toUpperCase());\n')
        self.assert_check(self.run_check(*check),True,'')
        for bad in ('readVerifiedPdfSearchText("bad","hash",new AbortController().signal,10);',
                    'readVerifiedPdfSearchText(new Uint8Array(1),42,new AbortController().signal,10);',
                    'readVerifiedPdfSearchText(new Uint8Array(1),"hash",new AbortController().signal,"10");'):
            with self.subTest(invalid=bad):
                source.write_text(prefix+bad+'\n');self.assert_check(self.run_check(*check),False,'error TS')
        local=self.root / 'static/reader/search/reader-pdf-search-decode.mjs';local.parent.mkdir(parents=True,exist_ok=True)
        shutil.copyfile(ROOT / 'static/reader/search/reader-pdf-search-stream.mjs',local.parent / 'reader-pdf-search-stream.mjs')
        body=module.read_text();local.write_text(body)
        config.write_text(json.dumps({'compilerOptions':project['compilerOptions'],'files':[str(local)]}))
        self.assert_check(self.run_check(*check),True,'')
        annotation='/** @param {Uint8Array<ArrayBuffer>} packed @param {string} expected\n * @param {AbortSignal} signal @param {number} limit @returns {Promise<string>} */'
        self.assertEqual(body.count(annotation),1);local.write_text(body.replace(annotation,''))
        self.assert_check(self.run_check(*check),False,'TS7006');local.write_text(body)
        lint=['node',ROOT / 'node_modules/eslint/bin/eslint.js','--config',ROOT / 'eslint.config.mjs',
              local,'--rule','complexity: [error, 10]','--max-warnings','0']
        self.assert_check(self.run_check(*lint),True,'')
        choices=''.join(f'if (value === {n}) return {n}; ' for n in range(11))
        local.write_text(body+f'\nfunction overlyComplex(value) {{ {choices} return 0; }}\n')
        self.assert_check(self.run_check(*lint),False,'complexity')
        listing=subprocess.check_output(['node','-e',
            'const r=require(process.argv[1]);console.log(JSON.stringify({files:r.buildFiles("github"),runtime:r.runtimePaths("/static/"),shell:r.shellAssets("/static/")}));',
            ROOT / 'static/reader-resources.js'],cwd=ROOT,text=True,timeout=30)
        paths=json.loads(listing);file='reader/search/reader-pdf-search-decode.mjs'
        self.assertEqual(paths['files'].count(file),1)
        self.assertLess(paths['files'].index(file),paths['files'].index('reader/search/workers/reader-pdf-book-search-worker.mjs'))
        self.assertIn('/static/'+file,paths['runtime']);self.assertNotIn('/static/'+file,paths['shell'])

    def test_pdf_book_compact_coverage_gate_fails_closed(self):
        paths=['static/reader/search/reader-pdf-book-compact.mjs',
               'tests/reader/pdf-search/test_pdf_book_compact.mjs',
               'scripts/reader/check_pdf_book_compact_coverage.mjs','scripts/check_tap_contracts.mjs']
        for name in paths:
            target=self.root / name;target.parent.mkdir(parents=True,exist_ok=True);shutil.copyfile(ROOT / name,target)
        check=['node',paths[2]];message='PDF book compaction requires named contracts and one coverage row'
        self.assert_check(self.run_check(*check),True,'reader-pdf-book-compact.mjs |')
        test=self.root / paths[1];original=test.read_text();marker='legacy text and geometry survive without duplicate layout'
        anchor="test('"+marker+"'";self.assertEqual(original.count(anchor),1)
        for replacement in ("test('renamed contract'", "test.skip('"+marker+"'", "test.todo('"+marker+"'"):
            test.write_text(original.replace(anchor,replacement));self.assert_check(self.run_check(*check),False,message)
        test.write_text(original+"\nthrow new Error('injected compaction failure');\n")
        self.assert_check(self.run_check(*check),False,'injected compaction failure')
        test.unlink();self.assert_check(self.run_check(*check),False,message);test.write_text(original)
        test.write_text(original+'\nconsole.log("end of coverage report");\n')
        self.assert_check(self.run_check(*check),False,message);test.write_text(original)
        source=self.root / paths[0];body=source.read_text()
        guard='return {page:page.page, text:page.text,'
        self.assertEqual(body.count(guard),1);source.write_text(body.replace(guard,'return {page:page.page, text:"changed",'))
        self.assert_check(self.run_check(*check),False,'手机');source.write_text(body)
        gate=self.root / paths[2];gate_original=gate.read_text()
        for minimum in ('[100.01,100,100]','[100,100.01,100]','[100,100,100.01]'):
            self.assertEqual(gate_original.count('[100,100,100]'),1)
            gate.write_text(gate_original.replace('[100,100,100]',minimum))
            self.assert_check(self.run_check(*check),False,message)
        self.assertEqual(gate_original.count('reader-pdf-book-compact\\.mjs'),1)
        gate.write_text(gate_original.replace('reader-pdf-book-compact\\.mjs','missing-pdf-compact\\.mjs'))
        self.assert_check(self.run_check(*check),False,message)

    def test_pdf_book_compact_exact_signature_complexity_and_build(self):
        module=ROOT / 'static/reader/search/reader-pdf-book-compact.mjs'
        source=self.root / 'static/pdf-book-compact-usage.mjs';config=self.root / 'jsconfig.json'
        project=load_type_config('jsconfig.reader-exact.json')
        self.assertIn('static/reader/search/reader-pdf-book-compact.mjs',project['files'])
        self.assertIn('static/reader/search/reader-pdf-book-compact.mjs',load_type_config('jsconfig.strict.json')['files'])
        config.write_text(json.dumps({'compilerOptions':project['compilerOptions'],'files':[str(module),str(source)]}))
        check=['node',ROOT / 'node_modules/typescript/bin/tsc','--project',config]
        prefix=f'import {{compactPdfBookPage}} from "{module.as_posix()}";\n'
        source.write_text(prefix+'compactPdfBookPage({page:1,text:"x",text_spans:[]}).text.toUpperCase();\n')
        self.assert_check(self.run_check(*check),True,'')
        for bad in ('compactPdfBookPage({page:"1",text:"x",text_spans:[]});',
                    'compactPdfBookPage({page:1,text:42,text_spans:[]});',
                    'compactPdfBookPage({page:1,text:"x",text_spans:[]}).notAField;'):
            with self.subTest(invalid=bad):
                source.write_text(prefix+bad+'\n');self.assert_check(self.run_check(*check),False,'error TS')
        local=self.root / 'static/reader/search/reader-pdf-book-compact.mjs';local.parent.mkdir(parents=True,exist_ok=True)
        body=module.read_text();local.write_text(body)
        config.write_text(json.dumps({'compilerOptions':project['compilerOptions'],'files':[str(local)]}))
        self.assert_check(self.run_check(*check),True,'')
        annotation='/** @param {SearchPage} page @returns {SearchPage} */'
        self.assertEqual(body.count(annotation),1);local.write_text(body.replace(annotation,''))
        self.assert_check(self.run_check(*check),False,'TS7006');local.write_text(body)
        lint=['node',ROOT / 'node_modules/eslint/bin/eslint.js','--config',ROOT / 'eslint.config.mjs',
              local,'--rule','complexity: [error, 10]','--max-warnings','0']
        self.assert_check(self.run_check(*lint),True,'')
        choices=''.join(f'if (value === {n}) return {n}; ' for n in range(11))
        local.write_text(body+f'\nfunction overlyComplex(value) {{ {choices} return 0; }}\n')
        self.assert_check(self.run_check(*lint),False,'complexity')
        listing=subprocess.check_output(['node','-e',
            'const r=require(process.argv[1]);console.log(JSON.stringify({files:r.buildFiles("github"),runtime:r.runtimePaths("/static/"),shell:r.shellAssets("/static/")}));',
            ROOT / 'static/reader-resources.js'],cwd=ROOT,text=True,timeout=30)
        paths=json.loads(listing);file='reader/search/reader-pdf-book-compact.mjs'
        self.assertEqual(paths['files'].count(file),1)
        self.assertLess(paths['files'].index(file),paths['files'].index('reader/search/workers/reader-pdf-book-search-worker.mjs'))
        self.assertIn('/static/'+file,paths['runtime']);self.assertNotIn('/static/'+file,paths['shell'])

    def test_pdf_partition_requests_coverage_gate_fails_closed(self):
        paths=['static/reader/search/reader-pdf-partition-requests.mjs',
               'tests/reader/pdf-search/test_pdf_partition_requests.mjs',
               'scripts/reader/check_pdf_partition_requests_coverage.mjs','scripts/check_tap_contracts.mjs']
        for name in paths:
            target=self.root / name;target.parent.mkdir(parents=True,exist_ok=True);shutil.copyfile(ROOT / name,target)
        check=['node',paths[2]];message='PDF partition request ownership requires named contracts and one coverage row'
        self.assert_check(self.run_check(*check),True,'reader-pdf-partition-requests.mjs |')
        test=self.root / paths[1];original=test.read_text();marker='waiters drain only after all owned requests settle'
        anchor="test('"+marker+"'";self.assertEqual(original.count(anchor),1)
        for replacement in ("test('renamed contract'", "test.skip('"+marker+"'", "test.todo('"+marker+"'"):
            test.write_text(original.replace(anchor,replacement));self.assert_check(self.run_check(*check),False,message)
        test.write_text(original+"\nthrow new Error('injected ownership failure');\n")
        self.assert_check(self.run_check(*check),False,'injected ownership failure')
        test.unlink();self.assert_check(self.run_check(*check),False,message);test.write_text(original)
        test.write_text(original+'\nconsole.log("end of coverage report");\n')
        self.assert_check(self.run_check(*check),False,message);test.write_text(original)
        source=self.root / paths[0];body=source.read_text()
        guard='  function abort() { for (const request of requests) request.abort(); }'
        self.assertEqual(body.count(guard),1);source.write_text(body.replace(guard,'  function abort() {}'))
        self.assert_check(self.run_check(*check),False,'Expected values to be strictly equal');source.write_text(body)
        gate=self.root / paths[2];gate_original=gate.read_text()
        for minimum in ('[100.01,100,100]','[100,100.01,100]','[100,100,100.01]'):
            self.assertEqual(gate_original.count('[100,100,100]'),1)
            gate.write_text(gate_original.replace('[100,100,100]',minimum))
            self.assert_check(self.run_check(*check),False,message)
        self.assertEqual(gate_original.count('reader-pdf-partition-requests\\.mjs'),1)
        gate.write_text(gate_original.replace('reader-pdf-partition-requests\\.mjs','missing-pdf-requests\\.mjs'))
        self.assert_check(self.run_check(*check),False,message)

    def test_pdf_partition_requests_exact_signature_complexity_and_build(self):
        module=ROOT / 'static/reader/search/reader-pdf-partition-requests.mjs'
        source=self.root / 'static/pdf-partition-requests-usage.mjs';config=self.root / 'jsconfig.json'
        project=load_type_config('jsconfig.reader-exact.json')
        self.assertIn('static/reader/search/reader-pdf-partition-requests.mjs',project['files'])
        self.assertIn('static/reader/search/reader-pdf-partition-requests.mjs',load_type_config('jsconfig.strict.json')['files'])
        config.write_text(json.dumps({'compilerOptions':project['compilerOptions'],'files':[str(module),str(source)]}))
        check=['node',ROOT / 'node_modules/typescript/bin/tsc','--project',config]
        prefix=f'import {{createPdfPartitionRequests}} from "{module.as_posix()}";\nconst pool=createPdfPartitionRequests();\n'
        source.write_text(prefix+'pool.run(()=>true,null,async signal=>signal.aborted).then(value=>value.valueOf()); pool.wait(); pool.abort();\n')
        self.assert_check(self.run_check(*check),True,'')
        for bad in ('pool.run(true,null,async()=>1);','pool.run(()=>true,null,42);',
                    'pool.run(()=>true,null,async()=>1).then(value=>value.toUpperCase());'):
            with self.subTest(invalid=bad):
                source.write_text(prefix+bad+'\n');self.assert_check(self.run_check(*check),False,'error TS')
        local=self.root / 'static/reader/search/reader-pdf-partition-requests.mjs';local.parent.mkdir(parents=True,exist_ok=True)
        body=module.read_text();local.write_text(body)
        config.write_text(json.dumps({'compilerOptions':project['compilerOptions'],'files':[str(local)]}))
        self.assert_check(self.run_check(*check),True,'')
        annotation='/** @template T @param {() => boolean} current @param {RequestOwners | null} owners\n   * @param {(signal: AbortSignal) => Promise<T>} action @returns {Promise<T>} */'
        self.assertEqual(body.count(annotation),1);local.write_text(body.replace(annotation,''))
        self.assert_check(self.run_check(*check),False,'TS7006');local.write_text(body)
        lint=['node',ROOT / 'node_modules/eslint/bin/eslint.js','--config',ROOT / 'eslint.config.mjs',
              local,'--rule','complexity: [error, 10]','--max-warnings','0']
        self.assert_check(self.run_check(*lint),True,'')
        choices=''.join(f'if (value === {n}) return {n}; ' for n in range(11))
        local.write_text(body+f'\nfunction overlyComplex(value) {{ {choices} return 0; }}\n')
        self.assert_check(self.run_check(*lint),False,'complexity')
        listing=subprocess.check_output(['node','-e',
            'const r=require(process.argv[1]);console.log(JSON.stringify({files:r.buildFiles("github"),runtime:r.runtimePaths("/static/"),shell:r.shellAssets("/static/")}));',
            ROOT / 'static/reader-resources.js'],cwd=ROOT,text=True,timeout=30)
        paths=json.loads(listing);file='reader/search/reader-pdf-partition-requests.mjs'
        self.assertEqual(paths['files'].count(file),1)
        self.assertLess(paths['files'].index(file),paths['files'].index('reader/search/workers/reader-pdf-book-search-worker.mjs'))
        self.assertIn('/static/'+file,paths['runtime']);self.assertNotIn('/static/'+file,paths['shell'])

    def test_pdf_partition_page_coverage_gate_fails_closed(self):
        paths=['static/reader/search/reader-pdf-partition-page.mjs',
               'tests/reader/pdf-search/test_pdf_partition_page.mjs',
               'scripts/reader/check_pdf_partition_page_coverage.mjs','scripts/check_tap_contracts.mjs']
        for name in paths:
            target=self.root / name;target.parent.mkdir(parents=True,exist_ok=True);shutil.copyfile(ROOT / name,target)
        check=['node',paths[2]];message='PDF partition page requires named contracts and one coverage row'
        self.assert_check(self.run_check(*check),True,'reader-pdf-partition-page.mjs |')
        test=self.root / paths[1];original=test.read_text();marker='generation mapping preserves result fields and input identity'
        anchor="test('"+marker+"'";self.assertEqual(original.count(anchor),1)
        for replacement in ("test('renamed contract'", "test.skip('"+marker+"'", "test.todo('"+marker+"'"):
            test.write_text(original.replace(anchor,replacement));self.assert_check(self.run_check(*check),False,message)
        test.write_text(original+"\nthrow new Error('injected page failure');\n")
        self.assert_check(self.run_check(*check),False,'injected page failure')
        test.unlink();self.assert_check(self.run_check(*check),False,message);test.write_text(original)
        test.write_text(original+'\nconsole.log("end of coverage report");\n')
        self.assert_check(self.run_check(*check),False,message);test.write_text(original)
        source=self.root / paths[0];body=source.read_text()
        guard='return {...hit, textGeneration: page.text_generation};'
        self.assertEqual(body.count(guard),1);source.write_text(body.replace(guard,'return {...hit, textGeneration: "bad"};'))
        self.assert_check(self.run_check(*check),False,'Expected values to be strictly equal');source.write_text(body)
        gate=self.root / paths[2];gate_original=gate.read_text()
        for minimum in ('[100.01,100,100]','[100,100.01,100]','[100,100,100.01]'):
            self.assertEqual(gate_original.count('[100,100,100]'),1)
            gate.write_text(gate_original.replace('[100,100,100]',minimum))
            self.assert_check(self.run_check(*check),False,message)
        self.assertEqual(gate_original.count('reader-pdf-partition-page\\.mjs'),1)
        gate.write_text(gate_original.replace('reader-pdf-partition-page\\.mjs','missing-pdf-page\\.mjs'))
        self.assert_check(self.run_check(*check),False,message)

    def test_pdf_partition_page_exact_signature_complexity_and_build(self):
        module=ROOT / 'static/reader/search/reader-pdf-partition-page.mjs'
        source=self.root / 'static/pdf-partition-page-usage.mjs';config=self.root / 'jsconfig.json'
        project=load_type_config('jsconfig.reader-exact.json')
        self.assertIn('static/reader/search/reader-pdf-partition-page.mjs',project['files'])
        self.assertIn('static/reader/search/reader-pdf-partition-page.mjs',load_type_config('jsconfig.strict.json')['files'])
        config.write_text(json.dumps({'compilerOptions':project['compilerOptions'],'files':[str(module),str(source)]}))
        check=['node',ROOT / 'node_modules/typescript/bin/tsc','--project',config]
        prefix=f'import {{pdfPartitionPageOffset, decoratePdfPartitionHits}} from "{module.as_posix()}";\n'
        source.write_text(prefix+'pdfPartitionPageOffset(50,100); decoratePdfPartitionHits([{page:1}], [{page:1,text_generation:"x"}]);\n')
        self.assert_check(self.run_check(*check),True,'')
        for bad in ('pdfPartitionPageOffset(0,"100");','decoratePdfPartitionHits([{page:"1"}], []);',
                    '/** @type {string} */ const value=pdfPartitionPageOffset(0,100);'):
            with self.subTest(invalid=bad):
                source.write_text(prefix+bad+'\n');self.assert_check(self.run_check(*check),False,'error TS')
        local=self.root / 'static/reader/search/reader-pdf-partition-page.mjs';local.parent.mkdir(parents=True,exist_ok=True)
        body=module.read_text();local.write_text(body)
        config.write_text(json.dumps({'compilerOptions':project['compilerOptions'],'files':[str(local)]}))
        self.assert_check(self.run_check(*check),True,'')
        annotation='/** @param {unknown} requested @param {number} total */'
        self.assertEqual(body.count(annotation),1);local.write_text(body.replace(annotation,''))
        self.assert_check(self.run_check(*check),False,'TS7006');local.write_text(body)
        lint=['node',ROOT / 'node_modules/eslint/bin/eslint.js','--config',ROOT / 'eslint.config.mjs',
              local,'--rule','complexity: [error, 10]','--max-warnings','0']
        self.assert_check(self.run_check(*lint),True,'')
        choices=''.join(f'if (value === {n}) return {n}; ' for n in range(11))
        local.write_text(body+f'\nfunction overlyComplex(value) {{ {choices} return 0; }}\n')
        self.assert_check(self.run_check(*lint),False,'complexity')
        listing=subprocess.check_output(['node','-e',
            'const r=require(process.argv[1]);console.log(JSON.stringify({files:r.buildFiles("github"),runtime:r.runtimePaths("/static/"),shell:r.shellAssets("/static/")}));',
            ROOT / 'static/reader-resources.js'],cwd=ROOT,text=True,timeout=30)
        paths=json.loads(listing);file='reader/search/reader-pdf-partition-page.mjs'
        self.assertEqual(paths['files'].count(file),1)
        self.assertLess(paths['files'].index(file),paths['files'].index('reader/search/workers/reader-pdf-book-search-worker.mjs'))
        self.assertIn('/static/'+file,paths['runtime']);self.assertNotIn('/static/'+file,paths['shell'])

    def test_pdf_partition_policy_coverage_gate_fails_closed(self):
        paths=['static/reader/search/reader-pdf-partition-policy.mjs',
               'tests/reader/pdf-search/test_pdf_partition_policy.mjs',
               'scripts/reader/check_pdf_partition_policy_coverage.mjs','scripts/check_tap_contracts.mjs']
        for name in paths:
            target=self.root / name;target.parent.mkdir(parents=True,exist_ok=True);shutil.copyfile(ROOT / name,target)
        check=['node',paths[2]];message='PDF partition policy requires named contracts and one coverage row'
        self.assert_check(self.run_check(*check),True,'reader-pdf-partition-policy.mjs |')
        test=self.root / paths[1];original=test.read_text();marker='network lookahead respects data-saver, speed and compressed byte cap'
        anchor="test('"+marker+"'";self.assertEqual(original.count(anchor),1)
        for replacement in ("test('renamed contract'", "test.skip('"+marker+"'", "test.todo('"+marker+"'"):
            test.write_text(original.replace(anchor,replacement));self.assert_check(self.run_check(*check),False,message)
        test.write_text(original+"\nthrow new Error('injected policy failure');\n")
        self.assert_check(self.run_check(*check),False,'injected policy failure')
        test.unlink();self.assert_check(self.run_check(*check),False,message);test.write_text(original)
        test.write_text(original+'\nconsole.log("end of coverage report");\n')
        self.assert_check(self.run_check(*check),False,message);test.write_text(original)
        source=self.root / paths[0];body=source.read_text()
        guard='bytes <= MAX_BYTES';self.assertEqual(body.count(guard),1);source.write_text(body.replace(guard,'true'))
        self.assert_check(self.run_check(*check),False,'false');source.write_text(body)
        gate=self.root / paths[2];gate_original=gate.read_text()
        for minimum in ('[100.01,100,100]','[100,100.01,100]','[100,100,100.01]'):
            self.assertEqual(gate_original.count('[100,100,100]'),1)
            gate.write_text(gate_original.replace('[100,100,100]',minimum))
            self.assert_check(self.run_check(*check),False,message)
        self.assertEqual(gate_original.count('reader-pdf-partition-policy\\.mjs'),1)
        gate.write_text(gate_original.replace('reader-pdf-partition-policy\\.mjs','missing-pdf-policy\\.mjs'))
        self.assert_check(self.run_check(*check),False,message)

    def test_pdf_partition_policy_exact_signature_complexity_and_build(self):
        module=ROOT / 'static/reader/search/reader-pdf-partition-policy.mjs'
        source=self.root / 'static/pdf-partition-policy-usage.mjs';config=self.root / 'jsconfig.json'
        project=load_type_config('jsconfig.reader-exact.json')
        self.assertIn('static/reader/search/reader-pdf-partition-policy.mjs',project['files'])
        self.assertIn('static/reader/search/reader-pdf-partition-policy.mjs',load_type_config('jsconfig.strict.json')['files'])
        config.write_text(json.dumps({'compilerOptions':project['compilerOptions'],'files':[str(module),str(source)]}))
        check=['node',ROOT / 'node_modules/typescript/bin/tsc','--project',config]
        prefix=f'import {{canPrefetchPdfPartition, canRetainPdfPartition}} from "{module.as_posix()}";\n'
        source.write_text(prefix+'canPrefetchPdfPartition({saveData:true},10); canRetainPdfPartition({pages:[{text:"x"}]});\n')
        self.assert_check(self.run_check(*check),True,'')
        for bad in ('canPrefetchPdfPartition({},"10");','canRetainPdfPartition({pages:[{text:42}]});',
                    '/** @type {string} */ const value=canRetainPdfPartition({pages:[]});'):
            with self.subTest(invalid=bad):
                source.write_text(prefix+bad+'\n');self.assert_check(self.run_check(*check),False,'error TS')
        local=self.root / 'static/reader/search/reader-pdf-partition-policy.mjs';local.parent.mkdir(parents=True,exist_ok=True)
        body=module.read_text();local.write_text(body)
        config.write_text(json.dumps({'compilerOptions':project['compilerOptions'],'files':[str(local)]}))
        self.assert_check(self.run_check(*check),True,'')
        annotation='/** @param {{pages: {text: string}[]}} part */'
        self.assertEqual(body.count(annotation),1);local.write_text(body.replace(annotation,''))
        self.assert_check(self.run_check(*check),False,'TS7006');local.write_text(body)
        lint=['node',ROOT / 'node_modules/eslint/bin/eslint.js','--config',ROOT / 'eslint.config.mjs',
              local,'--rule','complexity: [error, 10]','--max-warnings','0']
        self.assert_check(self.run_check(*lint),True,'')
        choices=''.join(f'if (value === {n}) return {n}; ' for n in range(11))
        local.write_text(body+f'\nfunction overlyComplex(value) {{ {choices} return 0; }}\n')
        self.assert_check(self.run_check(*lint),False,'complexity')
        listing=subprocess.check_output(['node','-e',
            'const r=require(process.argv[1]);console.log(JSON.stringify({files:r.buildFiles("github"),runtime:r.runtimePaths("/static/"),shell:r.shellAssets("/static/")}));',
            ROOT / 'static/reader-resources.js'],cwd=ROOT,text=True,timeout=30)
        paths=json.loads(listing);file='reader/search/reader-pdf-partition-policy.mjs'
        self.assertEqual(paths['files'].count(file),1)
        self.assertLess(paths['files'].index(file),paths['files'].index('reader/search/workers/reader-pdf-book-search-worker.mjs'))
        self.assertIn('/static/'+file,paths['runtime']);self.assertNotIn('/static/'+file,paths['shell'])

    def test_pdf_partition_config_coverage_gate_fails_closed(self):
        paths=['static/reader/search/reader-pdf-partition-config.mjs',
               'static/reader/search/reader-pdf-book-url.mjs',
               'tests/reader/pdf-search/test_pdf_partition_config.mjs',
               'scripts/reader/check_pdf_partition_config_coverage.mjs','scripts/check_tap_contracts.mjs']
        for name in paths:
            target=self.root / name;target.parent.mkdir(parents=True,exist_ok=True);shutil.copyfile(ROOT / name,target)
        check=['node',paths[3]];message='PDF partition configuration requires named contracts and one coverage row'
        self.assert_check(self.run_check(*check),True,'reader-pdf-partition-config.mjs |')
        test=self.root / paths[2];original=test.read_text();marker='partition ordering, bounds, identity and bytes are required'
        anchor="test('"+marker+"'";self.assertEqual(original.count(anchor),1)
        for replacement in ("test('renamed contract'", "test.skip('"+marker+"'", "test.todo('"+marker+"'"):
            test.write_text(original.replace(anchor,replacement));self.assert_check(self.run_check(*check),False,message)
        test.write_text(original+"\nthrow new Error('injected config failure');\n")
        self.assert_check(self.run_check(*check),False,'injected config failure')
        test.unlink();self.assert_check(self.run_check(*check),False,message);test.write_text(original)
        test.write_text(original+'\nconsole.log("end of coverage report");\n')
        self.assert_check(self.run_check(*check),False,message);test.write_text(original)
        source=self.root / paths[0];body=source.read_text()
        guard='part.end >= part.start && part.end <= total && part.end - part.start < 32'
        self.assertEqual(body.count(guard),1);source.write_text(body.replace(guard,'part.end >= part.start && part.end <= total'))
        self.assert_check(self.run_check(*check),False,'Missing expected exception');source.write_text(body)
        gate=self.root / paths[3];gate_original=gate.read_text()
        for minimum in ('[100.01,100,100]','[100,100.01,100]','[100,100,100.01]'):
            self.assertEqual(gate_original.count('[100,100,100]'),1)
            gate.write_text(gate_original.replace('[100,100,100]',minimum))
            self.assert_check(self.run_check(*check),False,message)
        self.assertEqual(gate_original.count('reader-pdf-partition-config\\.mjs'),1)
        gate.write_text(gate_original.replace('reader-pdf-partition-config\\.mjs','missing-pdf-config\\.mjs'))
        self.assert_check(self.run_check(*check),False,message)

    def test_pdf_partition_config_exact_signature_complexity_and_build(self):
        module=ROOT / 'static/reader/search/reader-pdf-partition-config.mjs'
        source=self.root / 'static/pdf-partition-config-usage.mjs';config=self.root / 'jsconfig.json'
        project=load_type_config('jsconfig.reader-exact.json')
        self.assertIn('static/reader/search/reader-pdf-partition-config.mjs',project['files'])
        self.assertIn('static/reader/search/reader-pdf-partition-config.mjs',load_type_config('jsconfig.strict.json')['files'])
        config.write_text(json.dumps({'compilerOptions':project['compilerOptions'],'files':[str(module),str(source)]}))
        check=['node',ROOT / 'node_modules/typescript/bin/tsc','--project',config]
        prefix=f'import {{validatePdfPartitionConfiguration}} from "{module.as_posix()}";\n'
        source.write_text(prefix+'validatePdfPartitionConfiguration({},"https://example.test/",1024);\n')
        self.assert_check(self.run_check(*check),True,'')
        for bad in ('validatePdfPartitionConfiguration({},42,1024);','validatePdfPartitionConfiguration({},"https://example.test/","1024");',
                    '/** @type {number} */ const value=validatePdfPartitionConfiguration({},"https://example.test/",1024);'):
            with self.subTest(invalid=bad):
                source.write_text(prefix+bad+'\n');self.assert_check(self.run_check(*check),False,'error TS')
        local=self.root / 'static/reader/search/reader-pdf-partition-config.mjs';local.parent.mkdir(parents=True,exist_ok=True)
        local_url=self.root / 'static/reader/search/reader-pdf-book-url.mjs';shutil.copyfile(ROOT / 'static/reader/search/reader-pdf-book-url.mjs',local_url)
        body=module.read_text();local.write_text(body)
        config.write_text(json.dumps({'compilerOptions':project['compilerOptions'],'files':[str(local)]}))
        self.assert_check(self.run_check(*check),True,'')
        annotation='/** @param {PartitionReference} part @param {number} limit */'
        self.assertEqual(body.count(annotation),1);local.write_text(body.replace(annotation,''))
        self.assert_check(self.run_check(*check),False,'TS7006');local.write_text(body)
        lint=['node',ROOT / 'node_modules/eslint/bin/eslint.js','--config',ROOT / 'eslint.config.mjs',
              local,'--rule','complexity: [error, 10]','--max-warnings','0']
        self.assert_check(self.run_check(*lint),True,'')
        choices=''.join(f'if (value === {n}) return {n}; ' for n in range(11))
        local.write_text(body+f'\nfunction overlyComplex(value) {{ {choices} return 0; }}\n')
        self.assert_check(self.run_check(*lint),False,'complexity')
        listing=subprocess.check_output(['node','-e',
            'const r=require(process.argv[1]);console.log(JSON.stringify({files:r.buildFiles("github"),runtime:r.runtimePaths("/static/"),shell:r.shellAssets("/static/")}));',
            ROOT / 'static/reader-resources.js'],cwd=ROOT,text=True,timeout=30)
        paths=json.loads(listing);file='reader/search/reader-pdf-partition-config.mjs'
        self.assertEqual(paths['files'].count(file),1)
        self.assertLess(paths['files'].index(file),paths['files'].index('reader/search/workers/reader-pdf-book-search-worker.mjs'))
        self.assertIn('/static/'+file,paths['runtime']);self.assertNotIn('/static/'+file,paths['shell'])

    def test_pdf_partition_shape_coverage_gate_fails_closed(self):
        paths=['static/reader/search/reader-pdf-partition-shape.mjs',
               'tests/reader/pdf-search/test_pdf_partition_shape.mjs',
               'scripts/reader/check_pdf_partition_shape_coverage.mjs','scripts/check_tap_contracts.mjs']
        for name in paths:
            target=self.root / name;target.parent.mkdir(parents=True,exist_ok=True);shutil.copyfile(ROOT / name,target)
        check=['node',paths[2]];message='PDF partition validation requires its named contracts and one coverage row'
        self.assert_check(self.run_check(*check),True,'reader-pdf-partition-shape.mjs |')
        test=self.root / paths[1];original=test.read_text();marker='reject malformed page records and untrusted fields'
        anchor="test('"+marker+"'";self.assertEqual(original.count(anchor),1)
        for replacement in ("test('renamed contract'", "test.skip('"+marker+"'", "test.todo('"+marker+"'"):
            test.write_text(original.replace(anchor,replacement));self.assert_check(self.run_check(*check),False,message)
        test.write_text(original+"\nthrow new Error('injected partition failure');\n")
        self.assert_check(self.run_check(*check),False,'injected partition failure')
        test.unlink();self.assert_check(self.run_check(*check),False,message);test.write_text(original)
        test.write_text(original+'\nconsole.log("end of coverage report");\n')
        self.assert_check(self.run_check(*check),False,message);test.write_text(original)
        source=self.root / paths[0];body=source.read_text()
        guard='    value.source_sha256 === configuration.sourceSha && value.generation === configuration.generation &&\n'
        self.assertEqual(body.count(guard),1);source.write_text(body.replace(guard,''))
        self.assert_check(self.run_check(*check),False,'Missing expected exception')
        source.write_text(body)
        gate=self.root / paths[2];gate_original=gate.read_text()
        for minimum in ('[100.01,100,100]','[100,100.01,100]','[100,100,100.01]'):
            self.assertEqual(gate_original.count('[100,100,100]'),1)
            gate.write_text(gate_original.replace('[100,100,100]',minimum))
            self.assert_check(self.run_check(*check),False,message)
        self.assertEqual(gate_original.count('reader-pdf-partition-shape\\.mjs'),1)
        gate.write_text(gate_original.replace('reader-pdf-partition-shape\\.mjs','missing-pdf-partition\\.mjs'))
        self.assert_check(self.run_check(*check),False,message)

    def test_pdf_partition_shape_exact_signature_complexity_and_build(self):
        module=ROOT / 'static/reader/search/reader-pdf-partition-shape.mjs'
        source=self.root / 'static/pdf-partition-usage.mjs';config=self.root / 'jsconfig.json'
        project=load_type_config('jsconfig.reader-exact.json')
        self.assertIn('static/reader/search/reader-pdf-partition-shape.mjs',project['files'])
        self.assertIn('static/reader/search/reader-pdf-partition-shape.mjs',load_type_config('jsconfig.strict.json')['files'])
        config.write_text(json.dumps({'compilerOptions':project['compilerOptions'],'files':[str(module),str(source)]}))
        check=['node',ROOT / 'node_modules/typescript/bin/tsc','--project',config]
        prefix=(f'import {{validatePdfSearchPartition}} from "{module.as_posix()}";\n'
                'const part={start:1,end:2}, config={sourceSha:"x",generation:"y"};\n')
        source.write_text(prefix+'validatePdfSearchPartition({},part,config).pages[0]?.text.toUpperCase();\n')
        self.assert_check(self.run_check(*check),True,'')
        for bad in ('validatePdfSearchPartition({},42,config);','validatePdfSearchPartition({},part,{sourceSha:1,generation:"x"});',
                    'validatePdfSearchPartition({},part,config).pages[0]?.notAField;'):
            with self.subTest(invalid=bad):
                source.write_text(prefix+bad+'\n');self.assert_check(self.run_check(*check),False,'error TS')
        local=self.root / 'static/reader/search/reader-pdf-partition-shape.mjs';local.parent.mkdir(parents=True,exist_ok=True)
        body=module.read_text();local.write_text(body)
        config.write_text(json.dumps({'compilerOptions':project['compilerOptions'],'files':[str(local)]}))
        self.assert_check(self.run_check(*check),True,'')
        annotation='/** @param {unknown} page @param {number} expected @returns {page is PartitionPage} */'
        self.assertEqual(body.count(annotation),1);local.write_text(body.replace(annotation,''))
        self.assert_check(self.run_check(*check),False,'TS7006');local.write_text(body)
        lint=['node',ROOT / 'node_modules/eslint/bin/eslint.js','--config',ROOT / 'eslint.config.mjs',
              local,'--rule','complexity: [error, 10]','--max-warnings','0']
        self.assert_check(self.run_check(*lint),True,'')
        choices=''.join(f'if (value === {n}) return {n}; ' for n in range(11))
        local.write_text(body+f'\nfunction overlyComplex(value) {{ {choices} return 0; }}\n')
        self.assert_check(self.run_check(*lint),False,'complexity')
        listing=subprocess.check_output(['node','-e',
            'const r=require(process.argv[1]);console.log(JSON.stringify({files:r.buildFiles("github"),runtime:r.runtimePaths("/static/"),shell:r.shellAssets("/static/")}));',
            ROOT / 'static/reader-resources.js'],cwd=ROOT,text=True,timeout=30)
        paths=json.loads(listing);file='reader/search/reader-pdf-partition-shape.mjs'
        self.assertEqual(paths['files'].count(file),1)
        self.assertLess(paths['files'].index(file),paths['files'].index('reader/search/workers/reader-pdf-book-search-worker.mjs'))
        self.assertIn('/static/'+file,paths['runtime']);self.assertNotIn('/static/'+file,paths['shell'])

    def test_pdf_search_stream_coverage_gate_fails_closed(self):
        paths=['static/reader/search/reader-pdf-search-stream.mjs',
               'tests/reader/pdf-search/test_pdf_search_stream.mjs',
               'scripts/reader/check_pdf_search_stream_coverage.mjs','scripts/check_tap_contracts.mjs']
        for name in paths:
            target=self.root / name;target.parent.mkdir(parents=True,exist_ok=True);shutil.copyfile(ROOT / name,target)
        check=['node',paths[2]];message='PDF search stream requires its named passing contracts and one coverage row'
        self.assert_check(self.run_check(*check),True,'reader-pdf-search-stream.mjs |')
        test=self.root / paths[1];original=test.read_text()
        marker='abort pending read cancels the source and releases the reader'
        anchor="test('"+marker+"'";self.assertEqual(original.count(anchor),1)
        for replacement in ("test('renamed contract'", "test.skip('"+marker+"'", "test.todo('"+marker+"'"):
            test.write_text(original.replace(anchor,replacement));self.assert_check(self.run_check(*check),False,message)
        test.write_text(original+"\nthrow new Error('injected stream failure');\n")
        self.assert_check(self.run_check(*check),False,'injected stream failure')
        test.unlink();self.assert_check(self.run_check(*check),False,message);test.write_text(original)
        test.write_text(original+'\nconsole.log("end of coverage report");\n')
        self.assert_check(self.run_check(*check),False,message);test.write_text(original)
        source=self.root / paths[0];body=source.read_text()
        size_guard='      if (size > limit) throw new Error("READER_RESOURCE_LIMIT");'
        self.assertEqual(body.count(size_guard),1);source.write_text(body.replace(size_guard,''))
        self.assert_check(self.run_check(*check),False,'READER_RESOURCE_LIMIT')
        source.write_text(body)
        gate=self.root / paths[2];gate_original=gate.read_text()
        for minimum in ('[100.01,96,100]','[100,101,100]','[100,96,100.01]'):
            self.assertEqual(gate_original.count('[100,96,100]'),1)
            gate.write_text(gate_original.replace('[100,96,100]',minimum))
            self.assert_check(self.run_check(*check),False,message)
        self.assertEqual(gate_original.count('reader-pdf-search-stream\\.mjs'),1)
        gate.write_text(gate_original.replace('reader-pdf-search-stream\\.mjs','missing-pdf-stream\\.mjs'))
        self.assert_check(self.run_check(*check),False,message)

    def test_pdf_search_stream_exact_signature_complexity_and_build(self):
        module=ROOT / 'static/reader/search/reader-pdf-search-stream.mjs'
        source=self.root / 'static/pdf-stream-usage.mjs';config=self.root / 'jsconfig.json'
        project=load_type_config('jsconfig.reader-exact.json')
        self.assertIn('static/reader/search/reader-pdf-search-stream.mjs',project['files'])
        self.assertIn('static/reader/search/reader-pdf-search-stream.mjs',load_type_config('jsconfig.strict.json')['files'])
        config.write_text(json.dumps({'compilerOptions':project['compilerOptions'],'files':[str(module),str(source)]}))
        check=['node',ROOT / 'node_modules/typescript/bin/tsc','--project',config]
        prefix=(f'import {{readPdfSearchBytes, readPdfSearchText}} from "{module.as_posix()}";\n'
                'const body = new ReadableStream({start(c){c.enqueue(new Uint8Array(1)); c.close();}});\n'
                'const signal = new AbortController().signal;\n')
        source.write_text(prefix+'readPdfSearchBytes(body,signal,1,10).then(bytes=>bytes.byteLength);\n'
                                 'readPdfSearchText(body,signal,10).then(value=>value.toUpperCase());\n')
        self.assert_check(self.run_check(*check),True,'')
        for bad in ('readPdfSearchBytes(body,signal,"1",10);','readPdfSearchBytes(body,signal,1,"10");',
                    'readPdfSearchText(body,signal,undefined);','readPdfSearchText(body,signal,10).then(x=>x.byteLength);'):
            with self.subTest(invalid=bad):
                source.write_text(prefix+bad+'\n');self.assert_check(self.run_check(*check),False,'error TS')
        local=self.root / 'static/reader/search/reader-pdf-search-stream.mjs';local.parent.mkdir(parents=True,exist_ok=True)
        body=module.read_text();local.write_text(body)
        config.write_text(json.dumps({'compilerOptions':project['compilerOptions'],'files':[str(local)]}))
        self.assert_check(self.run_check(*check),True,'')
        annotation='/** @param {number} expected @returns {Sink<Uint8Array<ArrayBuffer>>} */'
        self.assertEqual(body.count(annotation),1);local.write_text(body.replace(annotation,''))
        self.assert_check(self.run_check(*check),False,'TS7006');local.write_text(body)
        lint=['node',ROOT / 'node_modules/eslint/bin/eslint.js','--config',ROOT / 'eslint.config.mjs',
              local,'--rule','complexity: [error, 10]','--max-warnings','0']
        self.assert_check(self.run_check(*lint),True,'')
        choices=''.join(f'if (value === {n}) return {n}; ' for n in range(11))
        local.write_text(body+f'\nfunction overlyComplex(value) {{ {choices} return 0; }}\n')
        self.assert_check(self.run_check(*lint),False,'complexity')
        listing=subprocess.check_output(['node','-e',
            'const r=require(process.argv[1]);console.log(JSON.stringify({files:r.buildFiles("github"),runtime:r.runtimePaths("/static/"),shell:r.shellAssets("/static/")}));',
            ROOT / 'static/reader-resources.js'],cwd=ROOT,text=True,timeout=30)
        paths=json.loads(listing);file='reader/search/reader-pdf-search-stream.mjs'
        self.assertEqual(paths['files'].count(file),1)
        self.assertLess(paths['files'].index(file),paths['files'].index('reader/search/workers/reader-pdf-book-search-worker.mjs'))
        self.assertIn('/static/'+file,paths['runtime']);self.assertNotIn('/static/'+file,paths['shell'])

    def test_pdf_book_url_coverage_gate_fails_closed(self):
        paths=['static/reader/search/reader-pdf-book-url.mjs',
               'tests/reader/pdf-search/test_pdf_book_url.mjs',
               'scripts/reader/check_pdf_book_url_coverage.mjs','scripts/check_tap_contracts.mjs']
        for name in paths:
            target=self.root / name;target.parent.mkdir(parents=True,exist_ok=True);shutil.copyfile(ROOT / name,target)
        check=['node',paths[2]];message='PDF book URL requires its named passing contract and one coverage row'
        self.assert_check(self.run_check(*check),True,'reader-pdf-book-url.mjs |')
        test=self.root / paths[1];original=test.read_text()
        marker='immutable origins, scopes and credentials are constrained'
        self.assertEqual(original.count(marker),1)
        test.write_text(original.replace(marker,'renamed contract'))
        self.assert_check(self.run_check(*check),False,message)
        test.write_text(original.replace("test('"+marker+"'", "test.skip('"+marker+"'"))
        self.assert_check(self.run_check(*check),False,message)
        test.write_text(original+"\nthrow new Error('injected PDF URL failure');\n")
        self.assert_check(self.run_check(*check),False,'injected PDF URL failure')
        test.unlink();self.assert_check(self.run_check(*check),False,message);test.write_text(original)
        test.write_text(original+'\nconsole.log("end of coverage report");\n')
        self.assert_check(self.run_check(*check),False,message);test.write_text(original)
        gate=self.root / paths[2];gate_original=gate.read_text()
        for minimum in ('[100.01,100,100]','[100,100.01,100]','[100,100,100.01]'):
            self.assertEqual(gate_original.count('[100,100,100]'),1)
            gate.write_text(gate_original.replace('[100,100,100]',minimum))
            self.assert_check(self.run_check(*check),False,message)
        self.assertEqual(gate_original.count('reader-pdf-book-url\\.mjs'),1)
        gate.write_text(gate_original.replace('reader-pdf-book-url\\.mjs','missing-pdf-book-url\\.mjs'))
        self.assert_check(self.run_check(*check),False,message)

    def test_pdf_book_url_exact_signature_complexity_and_build(self):
        module=ROOT / 'static/reader/search/reader-pdf-book-url.mjs'
        source=self.root / 'static/pdf-book-url-usage.mjs';config=self.root / 'jsconfig.json'
        project=load_type_config('jsconfig.reader-exact.json')
        self.assertIn('static/reader/search/reader-pdf-book-url.mjs',project['files'])
        self.assertIn('static/reader/search/reader-pdf-book-url.mjs',load_type_config('jsconfig.strict.json')['files'])
        config.write_text(json.dumps({'compilerOptions':project['compilerOptions'],'files':[str(module),str(source)]}))
        check=['node',ROOT / 'node_modules/typescript/bin/tsc','--project',config]
        prefix=f'import {{validPdfBookUrl, searchPath}} from "{module.as_posix()}";\n'
        source.write_text(prefix+'/** @type {boolean} */ const allowed=validPdfBookUrl("/book","https://example.test/",searchPath);\n')
        self.assert_check(self.run_check(*check),True,'')
        for bad in ('validPdfBookUrl(42,"https://example.test/");',
                    'validPdfBookUrl("/book",null);','validPdfBookUrl("/book","https://example.test/",42);',
                    '/** @type {string} */ const wrong=validPdfBookUrl("/book","https://example.test/");'):
            with self.subTest(invalid=bad):
                source.write_text(prefix+bad+'\n');self.assert_check(self.run_check(*check),False,'error TS')
        local=self.root / 'static/reader/search/reader-pdf-book-url.mjs';local.parent.mkdir(parents=True,exist_ok=True)
        original=module.read_text();local.write_text(original)
        config.write_text(json.dumps({'compilerOptions':project['compilerOptions'],'files':[str(local)]}))
        self.assert_check(self.run_check(*check),True,'')
        annotation='/** @param {string} raw @param {string} href @param {RegExp} [pathPattern] */'
        self.assertEqual(original.count(annotation),1);local.write_text(original.replace(annotation,''))
        self.assert_check(self.run_check(*check),False,'TS7006');local.write_text(original)
        lint=['node',ROOT / 'node_modules/eslint/bin/eslint.js','--config',ROOT / 'eslint.config.mjs',
              local,'--rule','complexity: [error, 10]','--max-warnings','0']
        self.assert_check(self.run_check(*lint),True,'')
        choices=''.join(f'if (value === {n}) return {n}; ' for n in range(11))
        local.write_text(original+f'\nfunction overlyComplex(value) {{ {choices} return 0; }}\n')
        self.assert_check(self.run_check(*lint),False,'complexity')
        listing=subprocess.check_output(['node','-e',
            'const r=require(process.argv[1]);console.log(JSON.stringify({files:r.buildFiles("github"),runtime:r.runtimePaths("/static/"),shell:r.shellAssets("/static/")}));',
            ROOT / 'static/reader-resources.js'],cwd=ROOT,text=True,timeout=30)
        paths=json.loads(listing);file='reader/search/reader-pdf-book-url.mjs'
        self.assertEqual(paths['files'].count(file),1)
        self.assertLess(paths['files'].index(file),paths['files'].index('reader/search/workers/reader-pdf-book-search-worker.mjs'))
        self.assertIn('/static/'+file,paths['runtime']);self.assertNotIn('/static/'+file,paths['shell'])

    def test_chapter_search_worker_coverage_gate_fails_closed(self):
        paths = ['static/reader/search/reader-chapter-search-core.mjs',
                 'static/reader/search/reader-chapter-search-proxy-url.mjs',
                 'static/reader/search/reader-chapter-search-index.mjs',
                 'static/reader/search/workers/reader-chapter-search-worker.mjs',
                 'tests/reader/chapter-search/test_reader_chapter_worker.mjs',
                 'scripts/reader/check_chapter_search_worker_coverage.mjs', 'scripts/check_tap_contracts.mjs']
        for name in paths:
            target=self.root / name;target.parent.mkdir(parents=True,exist_ok=True);shutil.copyfile(ROOT / name,target)
        check=['node',paths[5]]
        message='Chapter search Worker requires its passing contract and exactly one source row'
        self.assert_check(self.run_check(*check),True,'reader-chapter-search-worker.mjs |')
        test=self.root / paths[4];original=test.read_text()
        marker='chapter Worker: transport, integrity, cancellation, retry and paging passed'
        self.assertEqual(original.count(marker),1);test.write_text(original.replace(marker,'renamed completion marker'))
        self.assert_check(self.run_check(*check),False,message)
        test.write_text(original+"\nthrow new Error('injected chapter Worker failure');\n")
        self.assert_check(self.run_check(*check),False,'injected chapter Worker failure')
        test.unlink();self.assert_check(self.run_check(*check),False,message);test.write_text(original)
        test.write_text(original+'\nconsole.log("end of coverage report");\n')
        self.assert_check(self.run_check(*check),False,message);test.write_text(original)
        gate=self.root / paths[5];gate_original=gate.read_text()
        for minimum in ('[100.01, 92, 100]', '[100, 101, 100]', '[100, 92, 100.01]'):
            self.assertEqual(gate_original.count('[100, 92, 100]'),1)
            gate.write_text(gate_original.replace('[100, 92, 100]',minimum))
            self.assert_check(self.run_check(*check),False,message)
        self.assertEqual(gate_original.count('reader-chapter-search-worker\\.mjs'),1)
        gate.write_text(gate_original.replace('reader-chapter-search-worker\\.mjs','missing-chapter-worker\\.mjs'))
        self.assert_check(self.run_check(*check),False,message)

    def test_chapter_search_worker_strict_complexity_and_network_contract(self):
        paths=['static/reader/search/reader-chapter-search-core.mjs',
               'static/reader/search/reader-chapter-search-proxy-url.mjs',
               'static/reader/search/reader-chapter-search-index.mjs',
               'static/reader/search/workers/reader-chapter-search-worker.mjs']
        shutil.copytree(ROOT / 'static/reader/search', self.root / 'static/reader/search', dirs_exist_ok=True)
        (self.root / 'static/reader/core').mkdir(parents=True, exist_ok=True)
        shutil.copyfile(ROOT / 'static/reader/core/reader-security.js', self.root / 'static/reader/core/reader-security.js')
        shutil.copytree(ROOT / 'typings', self.root / 'typings', dirs_exist_ok=True)
        project=load_type_config('jsconfig.chapter-worker-strict.json')
        self.assertTrue(project['compilerOptions']['strict'])
        self.assertEqual(project['compilerOptions']['lib'],['esnext','webworker'])
        self.assertIn(paths[3],project['files'])
        self.assertIn('tsc --project config/types/jsconfig.chapter-worker-strict.json',
                      json.loads((ROOT / 'package.json').read_text())['scripts']['types'])
        for name in paths:
            target=self.root / name;target.parent.mkdir(parents=True,exist_ok=True);shutil.copyfile(ROOT / name,target)
        config=self.root / 'jsconfig.json';config.write_text(json.dumps(project))
        check=['node',ROOT / 'node_modules/typescript/bin/tsc','--project',config]
        self.assert_check(self.run_check(*check),True,'')
        local=self.root / paths[3];original=local.read_text()
        annotation='/** @param {IndexReference} index @param {URL} url */'
        self.assertEqual(original.count(annotation),1);local.write_text(original.replace(annotation,''))
        self.assert_check(self.run_check(*check),False,'TS7006');local.write_text(original)
        lint=['node',ROOT / 'node_modules/eslint/bin/eslint.js','--config',ROOT / 'eslint.config.mjs',
              local,'--rule','complexity: [error, 10]','--max-warnings','0']
        self.assert_check(self.run_check(*lint),True,'')
        choices=''.join(f'if (value === {n}) return {n}; ' for n in range(11))
        local.write_text(original+f'\nfunction overlyComplex(value) {{ {choices} return 0; }}\n')
        self.assert_check(self.run_check(*lint),False,'complexity')
        if (ROOT / 'pyrightconfig.json').exists():
            self.assertIn('isSearchIndexProxyURL(url, self.location.origin)',original)
            self.assertIn('credentials: "same-origin"',original)
            self.assertNotIn('credentials: "omit"',original)
        else:
            self.assertIn('isSearchIndexProxyURL(url, "https://voiceofml-search.hf.space")',original)
            self.assertIn('credentials: "omit"',original)
            self.assertNotIn('credentials: "same-origin"',original)

    def test_chapter_search_index_coverage_gate_fails_closed(self):
        paths=['static/reader/search/reader-chapter-search-core.mjs',
               'static/reader/search/reader-chapter-search-proxy-url.mjs',
               'static/reader/search/reader-chapter-search-index.mjs',
               'tests/reader/chapter-search/test_reader_chapter_search.mjs',
               'scripts/reader/check_chapter_search_index_coverage.mjs','scripts/check_tap_contracts.mjs']
        for name in paths:
            target=self.root / name;target.parent.mkdir(parents=True,exist_ok=True);shutil.copyfile(ROOT / name,target)
        check=['node',paths[4]]
        message='Chapter search index requires its passing contract and exactly one source row'
        self.assert_check(self.run_check(*check),True,'reader-chapter-search-index.mjs |')
        test=self.root / paths[3];original=test.read_text()
        marker='chapter search: complete counts, paging, literal matches, Unicode boundaries, cancellation and index identity passed'
        self.assertEqual(original.count(marker),1);test.write_text(original.replace(marker,'renamed marker'))
        self.assert_check(self.run_check(*check),False,message)
        test.write_text(original+"\nthrow new Error('injected index failure');\n")
        self.assert_check(self.run_check(*check),False,'injected index failure')
        test.unlink();self.assert_check(self.run_check(*check),False,message);test.write_text(original)
        test.write_text(original+'\nconsole.log("end of coverage report");\n')
        self.assert_check(self.run_check(*check),False,message);test.write_text(original)
        gate=self.root / paths[4];gate_original=gate.read_text()
        for minimum in ('[100.01, 95, 100]','[100, 101, 100]','[100, 95, 100.01]'):
            self.assertEqual(gate_original.count('[100, 95, 100]'),1)
            gate.write_text(gate_original.replace('[100, 95, 100]',minimum))
            self.assert_check(self.run_check(*check),False,message)
        self.assertEqual(gate_original.count('reader-chapter-search-index\\.mjs'),1)
        gate.write_text(gate_original.replace('reader-chapter-search-index\\.mjs','missing-chapter-index\\.mjs'))
        self.assert_check(self.run_check(*check),False,message)

    def test_chapter_search_index_exact_signature_and_complexity(self):
        module=ROOT / 'static/reader/search/reader-chapter-search-index.mjs'
        source=self.root / 'static/chapter-index-usage.mjs';config=self.root / 'jsconfig.json'
        project=load_type_config('jsconfig.reader-exact.json')
        self.assertIn('static/reader/search/reader-chapter-search-index.mjs',project['files'])
        self.assertIn('static/reader/search/reader-chapter-search-index.mjs',load_type_config('jsconfig.strict.json')['files'])
        config.write_text(json.dumps({'compilerOptions':project['compilerOptions'],'files':[str(module),str(source)]}))
        check=['node',ROOT / 'node_modules/typescript/bin/tsc','--project',config]
        prefix=f'import {{validateIndex}} from "{module.as_posix()}";\n'
        source.write_text(prefix+'const chapters=[{index:1,path:"one"}];\n'
                          'const rows=validateIndex({},chapters); rows[0]?.text.toUpperCase();\n')
        self.assert_check(self.run_check(*check),True,'')
        for bad in ('validateIndex({},42);','validateIndex({},[{index:"1",path:"x"}]);',
                    'validateIndex({},[],42);','validateIndex({},[])[0]?.notAField;'):
            with self.subTest(invalid=bad):
                source.write_text(prefix+bad+'\n');self.assert_check(self.run_check(*check),False,'error TS')
        local=self.root / 'static/reader/search/reader-chapter-search-index.mjs'
        local.parent.mkdir(parents=True,exist_ok=True);original=module.read_text();local.write_text(original)
        config.write_text(json.dumps({'compilerOptions':project['compilerOptions'],'files':[str(local)]}))
        self.assert_check(self.run_check(*check),True,'')
        annotation='/** @param {string} encoded @returns {Uint8Array} */'
        self.assertEqual(original.count(annotation),1);local.write_text(original.replace(annotation,''))
        self.assert_check(self.run_check(*check),False,'TS7006');local.write_text(original)
        lint=['node',ROOT / 'node_modules/eslint/bin/eslint.js','--config',ROOT / 'eslint.config.mjs',
              local,'--rule','complexity: [error, 10]','--max-warnings','0']
        self.assert_check(self.run_check(*lint),True,'')
        choices=''.join(f'if (value === {n}) return {n}; ' for n in range(11))
        local.write_text(original+f'\nfunction overlyComplex(value) {{ {choices} return 0; }}\n')
        self.assert_check(self.run_check(*lint),False,'complexity')
        listing=subprocess.check_output(['node','-e',
            'const r=require(process.argv[1]);console.log(JSON.stringify({files:r.buildFiles("github"),runtime:r.runtimePaths("/static/"),shell:r.shellAssets("/static/")}));',
            ROOT / 'static/reader-resources.js'],cwd=ROOT,text=True,timeout=30)
        paths=json.loads(listing);file='reader/search/reader-chapter-search-index.mjs'
        self.assertEqual(paths['files'].count(file),1)
        self.assertLess(paths['files'].index(file),paths['files'].index('reader/search/workers/reader-chapter-search-worker.mjs'))
        self.assertIn('/static/'+file,paths['runtime']);self.assertNotIn('/static/'+file,paths['shell'])

    def test_chapter_search_proxy_coverage_gate_fails_closed(self):
        paths=['static/reader/search/reader-chapter-search-core.mjs',
               'static/reader/search/reader-chapter-search-proxy-url.mjs',
               'static/reader/search/reader-chapter-search-index.mjs',
               'static/reader/search/workers/reader-chapter-search-worker.mjs',
               'scripts/reader/check_chapter_search_proxy_coverage.mjs','scripts/check_tap_contracts.mjs',
               'tests/reader/chapter-search/test_reader_chapter_search.mjs']
        for name in paths:
            target=self.root / name;target.parent.mkdir(parents=True,exist_ok=True);shutil.copyfile(ROOT / name,target)
        check=['node',paths[4]]
        message='Chapter search proxy requires its passing contract and exactly one source row'
        self.assert_check(self.run_check(*check),True,'reader-chapter-search-proxy-url.mjs |')
        test=self.root / paths[-1];original=test.read_text()
        marker='chapter search: complete counts, paging, literal matches, Unicode boundaries, cancellation and index identity passed'
        self.assertEqual(original.count(marker),1)
        test.write_text(original.replace(marker,'renamed completion marker'))
        self.assert_check(self.run_check(*check),False,message)
        test.write_text(original + "\nthrow new Error('injected chapter proxy failure');\n")
        self.assert_check(self.run_check(*check),False,'injected chapter proxy failure')
        test.unlink();self.assert_check(self.run_check(*check),False,message);test.write_text(original)
        test.write_text(original + '\nconsole.log("end of coverage report");\n')
        self.assert_check(self.run_check(*check),False,message);test.write_text(original)
        gate=self.root / paths[4];gate_original=gate.read_text()
        for minimum in ('[100.01, 100, 100]', '[100, 100.01, 100]', '[100, 100, 100.01]'):
            self.assertEqual(gate_original.count('[100, 100, 100]'),1)
            gate.write_text(gate_original.replace('[100, 100, 100]',minimum))
            self.assert_check(self.run_check(*check),False,message)
        self.assertEqual(gate_original.count('reader-chapter-search-proxy-url\\.mjs'),1)
        gate.write_text(gate_original.replace('reader-chapter-search-proxy-url\\.mjs','missing-chapter-search-proxy\\.mjs'))
        self.assert_check(self.run_check(*check),False,message)

    def test_chapter_search_proxy_exact_signature_and_complexity(self):
        module=ROOT / 'static/reader/search/reader-chapter-search-proxy-url.mjs'
        source=self.root / 'static/chapter-proxy-usage.mjs';config=self.root / 'jsconfig.json'
        project=load_type_config('jsconfig.reader-exact.json')
        self.assertIn('static/reader/search/reader-chapter-search-proxy-url.mjs',project['files'])
        self.assertIn('static/reader/search/reader-chapter-search-proxy-url.mjs',load_type_config('jsconfig.strict.json')['files'])
        config.write_text(json.dumps({'compilerOptions':project['compilerOptions'],'files':[str(module),str(source)]}))
        check=['node',ROOT / 'node_modules/typescript/bin/tsc','--project',config]
        prefix=f'import {{isSearchIndexProxyURL}} from "{module.as_posix()}";\n'
        source.write_text(prefix+'/** @type {boolean} */ const ok=isSearchIndexProxyURL(new URL("https://example.test/"),"https://example.test");\n')
        self.assert_check(self.run_check(*check),True,'')
        for bad in ('isSearchIndexProxyURL("url","origin");','isSearchIndexProxyURL(new URL("https://example.test"),42);',
                    '/** @type {string} */ const value=isSearchIndexProxyURL(new URL("https://example.test"),"origin");'):
            with self.subTest(invalid=bad):
                source.write_text(prefix+bad+'\n');self.assert_check(self.run_check(*check),False,'error TS')
        local=self.root / 'static/reader/search/reader-chapter-search-proxy-url.mjs'
        local.parent.mkdir(parents=True,exist_ok=True);original=module.read_text();local.write_text(original)
        config.write_text(json.dumps({'compilerOptions':project['compilerOptions'],'files':[str(local)]}))
        self.assert_check(self.run_check(*check),True,'')
        annotation='/** @param {URL} url @param {string} origin @returns {boolean} */'
        self.assertEqual(original.count(annotation),1);local.write_text(original.replace(annotation,''))
        self.assert_check(self.run_check(*check),False,'TS7006');local.write_text(original)
        lint=['node',ROOT / 'node_modules/eslint/bin/eslint.js','--config',ROOT / 'eslint.config.mjs',
              local,'--rule','complexity: [error, 10]','--max-warnings','0']
        self.assert_check(self.run_check(*lint),True,'')
        choices=''.join(f'if (value === {n}) return {n}; ' for n in range(11))
        local.write_text(original + f'\nfunction overlyComplex(value) {{ {choices} return 0; }}\n')
        self.assert_check(self.run_check(*lint),False,'complexity')
        listing=subprocess.check_output(['node','-e',
            'const r=require(process.argv[1]);console.log(JSON.stringify({files:r.buildFiles("github"),runtime:r.runtimePaths("/static/"),shell:r.shellAssets("/static/")}));',
            ROOT / 'static/reader-resources.js'],cwd=ROOT,text=True,timeout=30)
        paths=json.loads(listing);file='reader/search/reader-chapter-search-proxy-url.mjs'
        self.assertEqual(paths['files'].count(file),1)
        self.assertLess(paths['files'].index(file),paths['files'].index('reader/search/workers/reader-chapter-search-worker.mjs'))
        self.assertIn('/static/'+file,paths['runtime']);self.assertNotIn('/static/'+file,paths['shell'])

    def test_chapter_search_core_coverage_gate_fails_closed(self):
        paths = ['static/reader/search/reader-chapter-search-core.mjs',
                 'static/reader/search/reader-chapter-search-proxy-url.mjs',
               'static/reader/search/reader-chapter-search-index.mjs',
                 'static/reader/search/workers/reader-chapter-search-worker.mjs',
                 'scripts/reader/check_chapter_search_core_coverage.mjs', 'scripts/check_tap_contracts.mjs',
                 'tests/reader/chapter-search/test_reader_chapter_search.mjs']
        for name in paths:
            target=self.root / name
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / name,target)
        check=['node',paths[4]]
        message='Chapter search core requires its passing contract and exactly one source row'
        self.assert_check(self.run_check(*check),True,'reader-chapter-search-core.mjs |')
        test=self.root / paths[-1];original=test.read_text()
        marker='chapter search: complete counts, paging, literal matches, Unicode boundaries, cancellation and index identity passed'
        self.assertEqual(original.count(marker),1)
        test.write_text(original.replace(marker,'renamed completion marker'))
        self.assert_check(self.run_check(*check),False,message)
        test.write_text(original + "\nthrow new Error('injected chapter core failure');\n")
        self.assert_check(self.run_check(*check),False,'injected chapter core failure')
        test.unlink();self.assert_check(self.run_check(*check),False,message);test.write_text(original)
        test.write_text(original + '\nconsole.log("end of coverage report");\n')
        self.assert_check(self.run_check(*check),False,message);test.write_text(original)
        gate=self.root / paths[4];gate_original=gate.read_text()
        for minimum in ('[100.01, 96, 100]', '[100, 101, 100]', '[100, 96, 100.01]'):
            self.assertEqual(gate_original.count('[100, 96, 100]'),1)
            gate.write_text(gate_original.replace('[100, 96, 100]',minimum))
            self.assert_check(self.run_check(*check),False,message)
        self.assertEqual(gate_original.count('reader-chapter-search-core\\.mjs'),1)
        gate.write_text(gate_original.replace('reader-chapter-search-core\\.mjs','missing-chapter-search-core\\.mjs'))
        self.assert_check(self.run_check(*check),False,message)

    def test_chapter_search_core_strict_signature_complexity_and_build(self):
        module=ROOT / 'static/reader/search/reader-chapter-search-core.mjs'
        source=self.root / 'static/chapter-core-usage.mjs'
        config=self.root / 'jsconfig.json'
        project=load_type_config('jsconfig.strict.json')
        self.assertIn('static/reader/search/reader-chapter-search-core.mjs',project['files'])
        self.assertIn('static/reader/search/reader-chapter-search-core.mjs',load_type_config('jsconfig.check.json')['files'])
        config.write_text(json.dumps({'compilerOptions':project['compilerOptions'],'files':[str(module),str(source)]}))
        check=['node',ROOT / 'node_modules/typescript/bin/tsc','--project',config]
        prefix=(f'import {{countMatches, resultPage, scanText, queryBigramFilters}} from "{module.as_posix()}";\n'
                'const chapters=[{index:1,title:"t",path:"1",text:"hello"}];\n')
        valid = ('countMatches(chapters,"a",()=>true).then(value=>value.total);\n'
                 'resultPage(chapters,"a",[1],0,()=>true).then(rows=>rows[0]?.snippet.text);\n'
                 'scanText("a","a",(offset,length)=>offset+length);\n'
                 'queryBigramFilters("章节");\n')
        source.write_text(prefix + valid)
        self.assert_check(self.run_check(*check),True,'')
        for bad in ('countMatches(chapters,42,()=>true);','resultPage(chapters,"a",[1],"0",()=>true);',
                    'scanText("a","a",42);','queryBigramFilters(null);',
                    'resultPage(chapters,"a",[1],0,()=>true).then(rows=>rows[0].snippet.text);',
                    'countMatches(chapters,"a",()=>true).then(value=>value.notAField);'):
            with self.subTest(invalid=bad):
                source.write_text(prefix + valid + bad + '\n')
                result = self.run_check(*check)
                self.assert_check(result, False, 'error TS')
                self.assertNotIn('TS6133', result.stdout)
        local=self.root / 'static/reader/search/reader-chapter-search-core.mjs'
        local.parent.mkdir(parents=True,exist_ok=True)
        original=module.read_text();local.write_text(original)
        config.write_text(json.dumps({'compilerOptions':project['compilerOptions'],'files':[str(local)]}))
        self.assert_check(self.run_check(*check),True,'')
        annotation='/** @param {string} gram */'
        self.assertEqual(original.count(annotation),1);local.write_text(original.replace(annotation,''))
        self.assert_check(self.run_check(*check),False,'TS7006')
        local.write_text(original)
        lint=['node',ROOT / 'node_modules/eslint/bin/eslint.js','--config',ROOT / 'eslint.config.mjs',
              local,'--rule','complexity: [error, 10]','--max-warnings','0']
        self.assert_check(self.run_check(*lint),True,'')
        choices=''.join(f'if (value === {n}) return {n}; ' for n in range(11))
        local.write_text(original + f'\nfunction overlyComplex(value) {{ {choices} return 0; }}\n')
        self.assert_check(self.run_check(*lint),False,'complexity')
        listing=subprocess.check_output(['node','-e',
            'const r=require(process.argv[1]);console.log(JSON.stringify({files:r.buildFiles("github"),runtime:r.runtimePaths("/static/"),shell:r.shellAssets("/static/")}));',
            ROOT / 'static/reader-resources.js'],cwd=ROOT,text=True,timeout=30)
        paths=json.loads(listing);file='reader/search/reader-chapter-search-core.mjs'
        self.assertEqual(paths['files'].count(file),1)
        self.assertLess(paths['files'].index(file),paths['files'].index('reader/search/workers/reader-chapter-search-worker.mjs'))
        self.assertIn('/static/'+file,paths['runtime']);self.assertNotIn('/static/'+file,paths['shell'])

    def test_djvu_loader_strict_signature_and_complexity(self):
        module=ROOT / 'static/reader/pdf/reader-djvu-loader.mjs'
        source=self.root / 'static/djvu-loader-usage.mjs'
        config=self.root / 'jsconfig.json'
        options=load_type_config('jsconfig.strict.json')['compilerOptions']
        self.assertIn('static/reader/pdf/reader-djvu-loader.mjs',load_type_config('jsconfig.strict.json')['files'])
        config.write_text(json.dumps({'compilerOptions':options,
            'files':[str(ROOT / 'typings/reader-globals.d.ts'),str(module),str(source)]}))
        check=['node',ROOT / 'node_modules/typescript/bin/tsc','--project',config]
        prefix=(f'import {{openNativeDjvu,openDirectDjvu}} from "{module.as_posix()}";\n'
                'const context=/** @type {Parameters<typeof openNativeDjvu>[0]} */ (/** @type {unknown} */ ({}));\n'
                'const manifest={primary:{resource:{bytes:16,sha256:"a"}}};\n')
        valid=('openNativeDjvu(context).then(doc => doc.getPage(1));\n'
               'openDirectDjvu(context,manifest,Promise.resolve(null)).then(doc => doc.numPages);\n')
        source.write_text(prefix+valid)
        self.assert_check(self.run_check(*check),True,'')
        for invalid in ('openNativeDjvu(42);','openDirectDjvu(context,{primary:{resource:{bytes:"16",sha256:"a"}}},Promise.resolve(null));',
                        'openDirectDjvu(context,manifest,{});','openNativeDjvu(context).then(doc=>doc.getPage("1"));',
                        'openNativeDjvu(context).then(doc=>doc.notAProperty);'):
            with self.subTest(invalid=invalid):
                source.write_text(prefix+invalid+'\n')
                self.assert_check(self.run_check(*check),False,'error TS')
        root=self.root / 'static/reader/pdf';root.mkdir(parents=True,exist_ok=True)
        for name in ('reader-djvu-loader.mjs','reader-djvu-identity.mjs','reader-djvu-range.mjs',
                     'reader-djvu-adapter.mjs','reader-djvu-scheduler.mjs','reader-djvu-worker.mjs'):
            shutil.copyfile(ROOT / 'static/reader/pdf' / name,root / name)
        local=root / 'reader-djvu-loader.mjs';original=local.read_text()
        config.write_text(json.dumps({'compilerOptions':options,
            'files':[str(ROOT / 'typings/reader-globals.d.ts'),str(local)]}))
        self.assert_check(self.run_check(*check),True,'')
        marker='/** @param {NativeDjvuContext} context */'
        self.assertEqual(original.count(marker),1)
        local.write_text(original.replace(marker,''))
        self.assert_check(self.run_check(*check),False,'TS7006')
        local.write_text(original)
        lint=['node',ROOT / 'node_modules/eslint/bin/eslint.js','--config',ROOT / 'eslint.config.mjs',
              local,'--rule','complexity: [error, 10]','--max-warnings','0']
        self.assert_check(self.run_check(*lint),True,'')
        choices=''.join(f'if (value === {n}) return {n}; ' for n in range(11))
        local.write_text(original + f'\nfunction overlyComplex(value) {{ {choices} return 0; }}\n')
        self.assert_check(self.run_check(*lint),False,'complexity')

    def test_djvu_source_identity_strict_complexity_and_build(self):
        module = ROOT / 'static/reader/pdf/reader-djvu-identity.mjs'
        source = self.root / 'static/djvu-identity-usage.mjs'
        config = self.root / 'jsconfig.json'
        options = load_type_config('jsconfig.reader-exact.json')['compilerOptions']
        config.write_text(json.dumps({'compilerOptions': options,
            'files': [str(ROOT / 'typings/reader-globals.d.ts'), str(module), str(source)]}))
        check = ['node', ROOT / 'node_modules/typescript/bin/tsc', '--project', config]
        prefix = (f'import {{resolveDjvuSource}} from "{module.as_posix()}";\n'
                  'const context=/** @type {Parameters<typeof resolveDjvuSource>[0]} */ (/** @type {unknown} */ ({}));\n'
                  'const signal=new AbortController().signal;\n')
        source.write_text(prefix + '/** @type {Promise<URL>} */ const value=resolveDjvuSource(context,"https://example.test/book.djvu",signal);\n')
        self.assert_check(self.run_check(*check), True, '')
        for bad in ('resolveDjvuSource(context,42,signal);', 'resolveDjvuSource(context,"url",42);',
                    '/** @type {Promise<string>} */ const value=resolveDjvuSource(context,"url",signal);',
                    'resolveDjvuSource({},"url",signal);'):
            with self.subTest(invalid=bad):
                source.write_text(prefix + bad + '\n')
                self.assert_check(self.run_check(*check), False, 'error TS')
        local = self.root / 'static/reader/pdf/reader-djvu-identity.mjs'
        local.parent.mkdir(parents=True, exist_ok=True)
        original = module.read_text();local.write_text(original)
        config.write_text(json.dumps({'compilerOptions': options,
            'files': [str(ROOT / 'typings/reader-globals.d.ts'), str(local)]}))
        self.assert_check(self.run_check(*check), True, '')
        annotation='/** @param {unknown} value @returns {value is DjvuSourceIdentity} */'
        self.assertEqual(original.count(annotation), 1)
        local.write_text(original.replace(annotation,''))
        self.assert_check(self.run_check(*check), False, 'TS7006')
        local.write_text(original)
        lint=['node', ROOT / 'node_modules/eslint/bin/eslint.js', '--config', ROOT / 'eslint.config.mjs',
              local, '--rule', 'complexity: [error, 10]', '--max-warnings', '0']
        self.assert_check(self.run_check(*lint), True, '')
        choices=''.join(f'if (value === {n}) return {n}; ' for n in range(11))
        local.write_text(original + f'\nfunction overlyComplex(value) {{ {choices} return 0; }}\n')
        self.assert_check(self.run_check(*lint), False, 'complexity')
        resource = ROOT / 'static/reader-resources.js'
        listing = subprocess.check_output(['node', '-e',
            'const r=require(process.argv[1]);const f="reader/pdf/reader-djvu-identity.mjs";'
            'console.log(JSON.stringify({files:r.buildFiles("github"),runtime:r.runtimePaths("/static/"),shell:r.shellAssets("/static/")}));',
            resource], cwd=ROOT, text=True, timeout=30)
        paths=json.loads(listing)
        file='reader/pdf/reader-djvu-identity.mjs'
        self.assertEqual(paths['files'].count(file),1)
        self.assertLess(paths['files'].index(file),paths['files'].index('reader/pdf/reader-djvu-loader.mjs'))
        self.assertIn('/static/'+file,paths['runtime'])
        self.assertNotIn('/static/'+file,paths['shell'])

    def test_djvu_document_adapter_strict_and_complexity(self):
        module = ROOT / 'static/reader/pdf/reader-djvu-adapter.mjs'
        source = self.root / 'static/djvu-document-usage.mjs'
        config = self.root / 'jsconfig.json'
        options = load_type_config('jsconfig.reader-exact.json')['compilerOptions']
        config.write_text(json.dumps({'compilerOptions': options, 'files': [str(module), str(source)]}))
        check = ['node', ROOT / 'node_modules/typescript/bin/tsc', '--project', config]
        prefix = (f'import {{openDjvuDocument}} from "{module.as_posix()}";\n'
                  'const pending=openDjvuDocument({workerUrl:"/worker",bytes:new ArrayBuffer(4)});\n')
        valid = ('pending.then(async doc => { const page=await doc.getPage(1); '
                 'const view=page.getViewport({scale:1}); view.convertToViewportPoint(1,2); '
                 'page.getTextContent().then(content=>content.items.length); '
                 'page.render({canvasContext:/** @type {CanvasRenderingContext2D} */ (/** @type {unknown} */ ({}))}).promise; '
                 'doc.getOutline().then(outline=>outline[0]?.title); await doc.getPageIndex(1); doc.destroy(); });\n')
        source.write_text(prefix + valid)
        self.assert_check(self.run_check(*check), True, '')
        for invalid in ('openDjvuDocument({workerUrl:42});', 'openDjvuDocument({workerUrl:"/worker",bytes:"bytes"});',
                        'pending.then(doc => doc.getPage("1"));',
                        'pending.then(doc => doc.getPage(1)).then(page => page.getViewport({scale:"2"}));',
                        'pending.then(doc => doc.getPage(1)).then(page => page.render({canvasContext:42}));',
                        'pending.then(doc => doc.getOutline()).then(outline => outline[0]?.nonsense);',
                        'openDjvuDocument({workerUrl:"/worker",rangeReader:{total:10}});'):
            with self.subTest(invalid=invalid):
                source.write_text(prefix + invalid + '\n')
                self.assert_check(self.run_check(*check), False, 'error TS')
        target = self.root / 'static/reader/pdf/reader-djvu-adapter.mjs'
        target.parent.mkdir(parents=True, exist_ok=True)
        original = module.read_text()
        target.write_text(original)
        for name in ('reader-djvu-worker.mjs','reader-djvu-scheduler.mjs'):
            shutil.copyfile(ROOT / 'static/reader/pdf' / name, target.parent / name)
        config.write_text(json.dumps({'compilerOptions': options, 'files': [str(target)]}))
        self.assert_check(self.run_check(*check), True, '')
        annotation='/** @param {DjvuMapPage} page @returns {[number, number]} */'
        self.assertEqual(original.count(annotation),1)
        target.write_text(original.replace(annotation,''))
        self.assert_check(self.run_check(*check), False, 'TS7006')
        target.write_text(original)
        lint = ['node', ROOT / 'node_modules/eslint/bin/eslint.js', '--config', ROOT / 'eslint.config.mjs',
                target, '--rule', 'complexity: [error, 10]', '--max-warnings', '0']
        self.assert_check(self.run_check(*lint), True, '')
        choices=''.join(f'if (value === {n}) return {n}; ' for n in range(11))
        target.write_text(original + f'\nfunction overlyComplex(value) {{ {choices} return 0; }}\n')
        self.assert_check(self.run_check(*lint), False, 'complexity')

    def test_djvu_scheduler_strict_signatures_and_complexity(self):
        module = ROOT / 'static/reader/pdf/reader-djvu-scheduler.mjs'
        source = self.root / 'static/djvu-scheduler-usage.mjs'
        config = self.root / 'jsconfig.json'
        options = load_type_config('jsconfig.reader-exact.json')['compilerOptions']
        config.write_text(json.dumps({'compilerOptions': options, 'files': [str(module), str(source)]}))
        check = ['node', ROOT / 'node_modules/typescript/bin/tsc', '--project', config]
        prefix = (f'import {{createDjvuScheduler}} from "{module.as_posix()}";\n'
                  'const decoder = /** @type {Parameters<typeof createDjvuScheduler>[0]} */ (/** @type {unknown} */ ({}));\n'
                  'const scheduler=createDjvuScheduler(decoder);\n')
        valid = ('scheduler.request(1).then(page => page.image.data.byteLength);\n'
                 'scheduler.requestOutline().then(outline => outline[0]?.title);\n'
                 'scheduler.requestMetadata("geometry",1).then(value => value.width);\n'
                 'scheduler.requestMetadata("text",1).then(value => value.text);\n')
        source.write_text(prefix + valid)
        self.assert_check(self.run_check(*check), True, '')
        for invalid in ('scheduler.request("1");', 'scheduler.request(1,0,{signal:undefined,extra:true});',
                        'scheduler.request(1).then(value => value.text);',
                        'scheduler.requestOutline().then(value => value.image);',
                        'scheduler.requestMetadata("text",1).then(value => value.width);',
                        'scheduler.requestMetadata("geometry",1).then(value => value.text);',
                        'scheduler.requestMetadata("wrong",1);',
                        'createDjvuScheduler({page:async()=>({}),close(){}});'):
            with self.subTest(invalid=invalid):
                source.write_text(prefix + invalid + '\n')
                self.assert_check(self.run_check(*check), False, 'error TS')
        local = self.root / 'static/reader/pdf/reader-djvu-scheduler.mjs'
        local.parent.mkdir(parents=True, exist_ok=True)
        original = module.read_text()
        local.write_text(original)
        shutil.copyfile(ROOT / 'static/reader/pdf/reader-djvu-worker.mjs', local.parent / 'reader-djvu-worker.mjs')
        config.write_text(json.dumps({'compilerOptions': options, 'files': [str(local)]}))
        self.assert_check(self.run_check(*check), True, '')
        annotation = '/** @param {number} page */'
        self.assertEqual(original.count(annotation), 3)
        local.write_text(original.replace(annotation, '', 1))
        self.assert_check(self.run_check(*check), False, 'TS7006')
        local.write_text(original + '\nfunction uncheckedSchedulerParameter(value) { return value; }\n')
        self.assert_check(self.run_check(*check), False, 'TS7006')
        local.write_text(original)
        lint = ['node', ROOT / 'node_modules/eslint/bin/eslint.js', '--config', ROOT / 'eslint.config.mjs',
                local, '--rule', 'complexity: [error, 10]', '--max-warnings', '0']
        self.assert_check(self.run_check(*lint), True, '')
        choices = ''.join(f'if (value === {n}) return {n}; ' for n in range(11))
        local.write_text(original + f'\nfunction overlyComplex(value) {{ {choices} return 0; }}\n')
        self.assert_check(self.run_check(*lint), False, 'complexity')

    def test_djvu_worker_strict_signatures_and_message_boundary(self):
        module = ROOT / "static/reader/pdf/reader-djvu-worker.mjs"
        source = self.root / "static/djvu-worker-usage.mjs"
        config = self.root / "jsconfig.json"
        options = load_type_config("jsconfig.reader-exact.json")["compilerOptions"]
        config.write_text(json.dumps({"compilerOptions": options, "files": [str(module), str(source)]}))
        check = ["node", ROOT / "node_modules/typescript/bin/tsc", "--project", config]
        prefix = (f'import {{createDjvuWorkerAdapter}} from "{module.as_posix()}";\n'
                  'const adapter=createDjvuWorkerAdapter("/worker");\n')
        valid = ('adapter.prepare(); adapter.open(new ArrayBuffer(4)); adapter.page(1); '
                 'adapter.geometry(1); adapter.text(1); adapter.outline(); adapter.stats();\n'
                 '/** @type {Promise<number>} */ const opened=adapter.open(new ArrayBuffer(4));\n')
        source.write_text(prefix + valid)
        self.assert_check(self.run_check(*check), True, "")
        for invalid in ('adapter.page("1");', 'adapter.open("bytes");',
                        'adapter.prepare(42);', 'adapter.stats().then(value => value.notAStatistic);',
                        '/** @type {Promise<string>} */ const count=adapter.open(new ArrayBuffer(4));',
                        'createDjvuWorkerAdapter("/worker", {rangeReader:{total:10}});'):
            with self.subTest(invalid=invalid):
                source.write_text(prefix + invalid + "\n")
                self.assert_check(self.run_check(*check), False, "error TS")
        local = self.root / "static/reader/pdf/reader-djvu-worker.mjs"
        local.parent.mkdir(parents=True, exist_ok=True)
        original = module.read_text()
        local.write_text(original)
        config.write_text(json.dumps({"compilerOptions": options, "files": [str(local)]}))
        self.assert_check(self.run_check(*check), True, "")
        annotation = '/** @param {unknown} value @returns {value is DjvuTextZone} */'
        self.assertEqual(original.count(annotation), 1)
        local.write_text(original.replace(annotation, ''))
        self.assert_check(self.run_check(*check), False, "TS7006")
        local.write_text(original + "\nfunction uncheckedDecoderMessage(value) { return value; }\n")
        self.assert_check(self.run_check(*check), False, "TS7006")

    def test_static_globals_match_their_runtime_implementations(self):
        # Compile the actual classic scripts with their public declarations so
        # that an incorrect hand-written interface cannot hide behind any.
        source = self.root / "static/global-contract.js"
        config = self.root / "jsconfig.json"
        config.write_text(json.dumps({"compilerOptions": {"allowJs": True, "checkJs": True, "noEmit": True,
            "strict": False, "skipLibCheck": True, "target": "esnext", "moduleDetection": "force"},
            "files": [str(ROOT / "typings/reader-globals.d.ts"),
                      str(ROOT / "static/search/execution/application/session.js"),
                      str(ROOT / "static/search/downloads/application/controller.js"),
                      str(ROOT / "static/search/reader-host/application/navigation.js"), "static/global-contract.js"]}))
        source.write_text("console.log('contracts loaded');\n")
        check = ["node", ROOT / "node_modules/typescript/bin/tsc", "--project", config]
        self.assert_check(self.run_check(*check), True, "")

    def test_every_first_party_browser_script_is_type_checked(self):
        compiler = ROOT / "node_modules/typescript/bin/tsc"
        checked = set()
        for config in ("jsconfig.check.json", "jsconfig.service-worker.json"):
            options = load_type_config(config)["compilerOptions"]
            self.assertTrue(options.get("allowJs"), config)
            self.assertTrue(options.get("checkJs"), config)
            self.assertTrue(options.get("noEmit"), config)
            self.assertFalse(options.get("noCheck", False), config)
            result = subprocess.run(["node", compiler, "--project", TYPE_CONFIGS / config, "--listFilesOnly"],
                                    cwd=ROOT, text=True, stdout=subprocess.PIPE,
                                    stderr=subprocess.STDOUT, timeout=30)
            self.assertEqual(result.returncode, 0, result.stdout)
            checked.update(Path(line).resolve() for line in result.stdout.splitlines())
        sources = {path.resolve() for path in (ROOT / "static").rglob("*")
                   if path.is_file() and path.suffix in (".js", ".mjs")
                   and "vendor" not in path.parts}
        self.assertFalse(sources - checked, f"browser scripts missing from type check: {sorted(sources - checked)}")
        for path in sources:
            self.assertNotRegex(path.read_text(), r"@ts-(?:nocheck|ignore|expect-error)\b", str(path))

    def test_entry_points_reject_type_errors_with_production_config(self):
        # Exercise the real project config in an isolated copy rather than
        # merely checking that the two entry paths appear in --listFilesOnly.
        for path in (ROOT / "static").rglob("*"):
            if (path.is_file() and path.suffix in (".js", ".mjs")
                    and "vendor" not in path.parts):
                target = self.root / path.relative_to(ROOT)
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(path, target)
        shutil.copytree(ROOT / "static/vendor/djvu-rs-reader", self.root / "static/vendor/djvu-rs-reader")
        shutil.copytree(ROOT / "typings", self.root / "typings", dirs_exist_ok=True)
        # Exercise both the actual relocated CI config and the root jsconfig.json
        # facade used by editors; neither may silently omit entry-point errors.
        (self.root / "config/types").mkdir(parents=True)
        shutil.copyfile(TYPE_CONFIGS / "jsconfig.check.json", self.root / "config/types/jsconfig.check.json")
        shutil.copyfile(ROOT / "jsconfig.json", self.root / "jsconfig.json")
        projects = ["config/types/jsconfig.check.json", "jsconfig.json"]
        compiler = ROOT / "node_modules/typescript/bin/tsc"
        resolved = []
        for project in projects:
            result = self.run_check("node", compiler, "--project", project, "--listFilesOnly")
            self.assert_check(result, True, "")
            resolved.append({str(Path(line).resolve().relative_to(self.root))
                             for line in result.stdout.splitlines()
                             if Path(line).is_absolute() and Path(line).resolve().is_relative_to(self.root)})
        self.assertEqual(resolved[0], resolved[1], "editor and CI projects must resolve the same local files")
        for relative in ("static/app.js", "static/reader.js"):
            self.assertIn(relative, resolved[0])
        for project in projects:
            check = ["node", compiler, "--project", project]
            self.assert_check(self.run_check(*check), True, "")
            for relative in ("static/app.js", "static/reader.js"):
                source = self.root / relative
                original = source.read_text()
                with self.subTest(project=project, entry=relative):
                    source.write_text(original + '\n/** @type {number} */ const __staticGateBadType = "wrong";\n')
                    self.assert_check(self.run_check(*check), False, "TS2322")
                    source.write_text(original)

    def test_worker_type_contract_rejects_invalid_responses(self):
        source = self.root / "static/worker.js"
        config = self.root / "jsconfig.json"
        config.write_text(json.dumps({"compilerOptions": {"allowJs": True, "checkJs": True, "noEmit": True,
            "strict": False, "skipLibCheck": True, "target": "esnext", "lib": ["esnext", "webworker"]},
            "files": ["static/worker.js"]}))
        check = ["node", ROOT / "node_modules/typescript/bin/tsc", "--project", config]
        source.write_text('const scope = /** @type {ServiceWorkerGlobalScope} */ (/** @type {unknown} */ (self));\n'
                          'scope.addEventListener("fetch", event => event.respondWith(Promise.resolve(new Response())));\n')
        self.assert_check(self.run_check(*check), True, "")
        source.write_text('const scope = /** @type {ServiceWorkerGlobalScope} */ (/** @type {unknown} */ (self));\n'
                          'scope.addEventListener("fetch", event => event.respondWith(Promise.resolve(42)));\n')
        self.assert_check(self.run_check(*check), False, "TS2345")

    def test_strict_service_worker_project_rejects_regressions(self):
        # Compile the real SW and its actual WebWorker declarations in isolation.
        config_path = TYPE_CONFIGS / "jsconfig.service-worker-strict.json"
        options = json.loads(config_path.read_text())["compilerOptions"]
        for flag in ("allowJs", "checkJs", "noEmit", "strict", "noUncheckedIndexedAccess", "exactOptionalPropertyTypes"):
            self.assertIs(options.get(flag), True, flag)
        self.assertEqual(set(options["lib"]), {"esnext", "webworker"})
        package = json.loads((ROOT / "package.json").read_text())
        self.assertIn("tsc --project config/types/jsconfig.service-worker-strict.json", package["scripts"]["types"])
        self.assertIn(str((ROOT / "static/sw.js").resolve()), subprocess.check_output(
            ["node", ROOT / "node_modules/typescript/bin/tsc", "--project", config_path, "--listFilesOnly"],
            cwd=ROOT, text=True, timeout=30).splitlines())
        (self.root / "config/types").mkdir(parents=True)
        shutil.copyfile(config_path, self.root / "config/types/jsconfig.service-worker-strict.json")
        shutil.copytree(ROOT / "typings", self.root / "typings", dirs_exist_ok=True)
        worker = self.root / "static/sw.js"
        original = (ROOT / "static/sw.js").read_text()
        worker.write_text(original)
        check = ["node", ROOT / "node_modules/typescript/bin/tsc", "--project", "config/types/jsconfig.service-worker-strict.json"]
        self.assert_check(self.run_check(*check), True, "")
        worker.write_text(original + "\nfunction serviceWorkerImplicitParameter(value) { return value; }\n")
        self.assert_check(self.run_check(*check), False, "TS7006")
        marker = '    if (!response) throw new TypeError("Network unavailable and no cached response");\n'
        self.assertEqual(original.count(marker), 1)
        worker.write_text(original.replace(marker, ""))
        self.assert_check(self.run_check(*check), False, "TS2345")

    def test_source_inventory_includes_production_trees(self):
        config = (ROOT / "eslint.config.mjs").read_text()
        package = json.loads((ROOT / "package.json").read_text())
        self.assertIn("eslint static scripts tests", package["scripts"]["lint"])
        self.assertIn('"static/**/*.{js,mjs}"', config)
        self.assertIn('"{scripts,tests}/**/*.{js,mjs}"', config)
        self.assertIn('"**/vendor/**"', config)
        self.assertNotIn('"**/foliate-reader/**"', config)
        self.assertIn('"no-undef"', config)
        self.assertIn('"tests/**/*.py" = ["F401", "F841"', (ROOT / "ruff.toml").read_text())
        paths = (self.root / "scripts/check_python_static.py").read_text()
        for expected in ('root / "app.py"', 'root / "backend"', 'root / "scripts"', 'root / "tests"'):
            self.assertIn(expected, paths)
        runner = ROOT / "scripts/ci/run_static_gate_shards.py"
        self.assertTrue(runner.is_file())
        self.assertFalse((ROOT / "run_static_gate_shards.py").exists())
        if (ROOT / "pyrightconfig.json").exists():
            self.assertTrue((ROOT / "backend/app.py").is_file())
            self.assertEqual(json.loads((ROOT / "pyrightconfig.json").read_text())["include"], ["app.py", "backend"])
            strict = json.loads((ROOT / "pyrightconfig.strict.json").read_text())
            self.assertEqual(strict["typeCheckingMode"], "strict")
            self.assertIn("backend/search_execution.py", strict["include"])

    @unittest.skipUnless((ROOT / "pyrightconfig.json").exists(), "HF backend-only type gate")
    def test_pyright_checks_selected_backend_modules(self):
        module = self.root / "backend/example.py"
        module.parent.mkdir()
        config = self.root / "pyrightconfig.json"
        config.write_text(json.dumps({"include": ["backend/example.py"], "pythonVersion": "3.11",
                                      "typeCheckingMode": "basic"}))
        module.write_text("def value() -> int:\n    return 1\n")
        check = ["node", ROOT / "node_modules/pyright/index.js", "--project", config]
        self.assert_check(self.run_check(*check), True, "0 errors")
        module.write_text("def value() -> int:\n    return 'wrong'\n")
        self.assert_check(self.run_check(*check), False, "reportReturnType")

    def test_pyright_strict_seo_gate_rejects_unknown_parameter(self):
        config = json.loads((ROOT / "pyrightconfig.strict.json").read_text())
        self.assertEqual(config["typeCheckingMode"], "strict")
        self.assertIn("scripts/build/seo.py", config["include"])
        source = self.root / "scripts/build/seo.py"
        source.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(ROOT / "scripts/build/seo.py", source)
        (self.root / "pyrightconfig.strict.json").write_text(json.dumps(config))
        check = ["node", ROOT / "node_modules/pyright/index.js", "--pythonpath", sys.executable,
                 "--project", "pyrightconfig.strict.json"]
        self.assert_check(self.run_check(*check), True, "0 errors")
        source.write_text(source.read_text() + "\ndef strict_probe(value):\n    return value\n")
        self.assert_check(self.run_check(*check), False, "reportUnknownParameterType")


if __name__ == "__main__":
    unittest.main()
