"""Fail when new production sources are outside existing strict type gates.

The JSON inventory is the explicit legacy debt, not a source exclusion from
basic checks. Removing an entry requires adding its file to a strict gate.
"""
from __future__ import annotations

import json
from pathlib import Path
import re
import shutil
import subprocess
import sys


ROOT = Path(__file__).resolve().parents[1]
DEBT_FILE = "quality/baselines/strict-inventory-debt.json"
STRICT_FRONTEND_PROJECTS = {
    # Treat bindings as file-local for checking only; these graphs never emit.
    "config/types/jsconfig.strict.json": "force",
    "config/types/jsconfig.service-worker-strict.json": "force",
    "config/types/jsconfig.chapter-worker-strict.json": "force",
    # importScripts shares globals. ESLint checks the top-level script bindings
    # that TypeScript's unused checks do not cover in these graphs.
    "config/types/jsconfig.search-worker-text-strict.json": "legacy",
    "config/types/jsconfig.search-index-worker-strict.json": "legacy",
}
REQUIRED_FRONTEND_FLAGS = (
    "noUncheckedIndexedAccess", "exactOptionalPropertyTypes", "noImplicitOverride",
    "noImplicitReturns", "noFallthroughCasesInSwitch", "noUnusedLocals", "noUnusedParameters",
)


def browser_sources(root: Path) -> set[str]:
    return {path.relative_to(root).as_posix() for path in (root / "static").rglob("*")
            if path.is_file() and path.suffix in (".js", ".mjs")
            and path.relative_to(root).parts[1] != "vendor"}


def backend_sources(root: Path) -> set[str]:
    # Search deploys static assets and the SEO builder; app/backend may be added later.
    paths = list((root / "backend").rglob("*.py")) + list((root / "scripts/build").rglob("*.py"))
    if (root / "app.py").is_file():
        paths.append(root / "app.py")
    return {path.relative_to(root).as_posix() for path in paths
            if "__pycache__" not in path.relative_to(root).parts}


def group_errors(name, sources, strict, baseline, previous_debt):
    errors = []
    if len(baseline) != len(set(baseline)):
        errors.append(f"duplicate {name} debt entries")
    if previous_debt is not None:
        for path in sorted(set(baseline) - set(previous_debt.get(name, []))):
            errors.append(f"strict debt cannot grow: {path}")
    missing = sources - strict
    errors.extend(f"new {name} source is not in a strict gate: {path}"
                  for path in sorted(missing - set(baseline)))
    errors.extend(f"stale {name} debt entry (remove it): {path}"
                  for path in sorted(set(baseline) - missing))
    return errors


def suppression_errors(root):
    errors = []
    for path in sorted(backend_sources(root)):
        if re.search(r"#\s*(?:type:\s*ignore|pyright:\s*(?:ignore|strict|basic|off))\b",
                     (root / path).read_text()):
            errors.append(f"inline Python type suppression or mode directive is forbidden: {path}")
    for path in sorted(browser_sources(root)):
        if re.search(r"@ts-(?:nocheck|ignore|expect-error)\b", (root / path).read_text()):
            errors.append(f"inline JavaScript type suppression is forbidden: {path}")
    return errors


def inventory_errors(root: Path, js_strict: set[str], js_basic: set[str],
                     py_strict: set[str], debt: dict[str, list[str]],
                     previous_debt: dict[str, list[str]] | None = None) -> list[str]:
    groups = {
        "browser_js": (browser_sources(root), js_strict),
        "backend_python": (backend_sources(root), py_strict),
    }
    errors: list[str] = []
    if set(debt) != set(groups):
        errors.append("debt inventory must contain browser_js and backend_python only")
    for name, (sources, strict) in groups.items():
        errors.extend(group_errors(name, sources, strict, debt.get(name, []), previous_debt))
    for path in sorted(browser_sources(root) - js_basic):
        errors.append(f"browser source is not in the basic gate: {path}")
    errors.extend(suppression_errors(root))
    return errors


def compiler_output(root: Path, config: str, flag: str) -> str:
    if config not in (*STRICT_FRONTEND_PROJECTS, "config/types/jsconfig.check.json",
                      "config/types/jsconfig.service-worker.json"):
        raise ValueError("unknown TypeScript configuration")
    node = shutil.which("node")
    if node is None:
        raise RuntimeError("node is required to inspect the TypeScript graph")
    compiler = root / "node_modules/typescript/bin/tsc"
    # The executable is resolved from PATH and all remaining arguments are
    # fixed project paths selected from the allowlist above, never shell input.
    result = subprocess.run([node, str(compiler), "--project", config, flag],  # noqa: S603
                            cwd=root, text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=60)
    if result.returncode:
        raise RuntimeError(f"{config}: {result.stdout}")
    return result.stdout


def compiler_files(root: Path, config: str) -> set[str]:
    paths: set[str] = set()
    for line in compiler_output(root, config, "--listFilesOnly").splitlines():
        path = Path(line).resolve()
        if path.is_relative_to(root):
            paths.add(path.relative_to(root).as_posix())
    return paths


def frontend_debt_errors(browser, strict, debt):
    return [f"browser source must be checked with all seven frontend flags: {path}"
            for path in sorted((browser - strict) & set(debt.get("browser_js", [])))]


def type_command_errors(root, types):
    commands = {command.strip() for command in types.split("&&")}
    for project in STRICT_FRONTEND_PROJECTS:
        if f"tsc --project {project}" not in commands:
            raise RuntimeError(f"{project}: npm run types must compile this strict frontend project")


def strict_options_errors(config, module_detection, options):
    implied = ("strictNullChecks", "noImplicitAny", "strictFunctionTypes", "strictBindCallApply",
               "strictPropertyInitialization", "noImplicitThis", "useUnknownInCatchVariables",
               "alwaysStrict", "strictBuiltinIteratorReturn")
    if (not all(options.get(key) is True for key in ("strict", "allowJs", "checkJs", "noEmit"))
            or options.get("noCheck", False) is not False
            or any(options.get(key, True) is not True for key in implied)):
        raise RuntimeError(f"{config}: strict JavaScript checking must remain enabled")
    for flag in REQUIRED_FRONTEND_FLAGS:
        if options.get(flag) is not True:
            raise RuntimeError(f"{config}: effective {flag} must be enabled")
    if options.get("moduleDetection") != module_detection:
        raise RuntimeError(f"{config}: effective moduleDetection must be {module_detection}")


def validate_strict_configs(root):
    for config, module_detection in STRICT_FRONTEND_PROJECTS.items():
        options = json.loads(compiler_output(root, config, "--showConfig"))["compilerOptions"]
        strict_options_errors(config, module_detection, options)


def compiler_inventory(root):
    basic = (compiler_files(root, "config/types/jsconfig.check.json")
             | compiler_files(root, "config/types/jsconfig.service-worker.json"))
    strict = set().union(*(compiler_files(root, project) for project in STRICT_FRONTEND_PROJECTS))
    return basic, strict


def main() -> int:
    types = json.loads((ROOT / "package.json").read_text())["scripts"]["types"]
    type_command_errors(ROOT, types)
    validate_strict_configs(ROOT)
    basic, strict = compiler_inventory(ROOT)
    py_config = json.loads((ROOT / "pyrightconfig.strict.json").read_text())
    if py_config.get("typeCheckingMode") != "strict":
        raise RuntimeError("backend strict type gate must use strict mode")
    py_strict = set(py_config["include"])
    debt = json.loads((ROOT / DEBT_FILE).read_text())
    previous = json.loads(Path(sys.argv[1]).read_text()) if len(sys.argv) == 2 else None
    if len(sys.argv) > 2:
        raise RuntimeError("usage: python scripts/check_strict_inventory.py [BASELINE_DEBT_JSON]")
    browser = browser_sources(ROOT)
    errors = inventory_errors(ROOT, strict, basic, py_strict, debt, previous)
    errors.extend(frontend_debt_errors(browser, strict, debt))
    if errors:
        print("\n".join(errors), file=sys.stderr)
        return 1
    python_sources = backend_sources(ROOT)
    print(f"Strict inventory: JS {len(browser & strict)}/{len(browser)}; "
          f"production Python {len(python_sources & py_strict)}/{len(python_sources)}; "
          "no new ungated files; all seven frontend flags enforced "
          "(ESLint checks unused top-level bindings in the classic search worker)")
    return 0


if __name__ == "__main__":
    if sys.argv[1:] == ["--self-test"]:
        import tempfile
        import unittest

        class InventoryTests(unittest.TestCase):
            def test_inventory_and_ratchet(self):
                with tempfile.TemporaryDirectory() as directory:
                    root = Path(directory)
                    (root / "static").mkdir()
                    (root / "scripts/build").mkdir(parents=True)
                    (root / "static/old.js").write_text("const old = 1;\n")
                    (root / "scripts/build/seo.py").write_text("value = 1\n")
                    debt = {"browser_js": ["static/old.js"], "backend_python": []}
                    basic, strict_py = {"static/old.js"}, {"scripts/build/seo.py"}
                    check = lambda js, py, baseline, previous=None: inventory_errors(  # noqa: E731
                        root, js, basic, py, baseline, previous)
                    self.assertEqual(check(set(), strict_py, debt), [])
                    (root / "static/new.mjs").write_text("const fresh = 1;\n")
                    (root / "scripts/build/new.py").write_text("value = 1\n")
                    errors = "\n".join(check(set(), strict_py, debt))
                    self.assertIn("new browser_js source", errors)
                    self.assertIn("browser source is not in the basic gate", errors)
                    self.assertIn("new backend_python source", errors)
                    expanded = {"browser_js": ["static/old.js", "static/new.mjs"],
                                "backend_python": ["scripts/build/new.py"]}
                    self.assertIn("strict debt cannot grow: static/new.mjs",
                                  check(set(), strict_py, expanded, debt))
                    (root / "static/new.mjs").unlink()
                    (root / "scripts/build/new.py").unlink()
                    self.assertIn("stale browser_js debt entry (remove it): static/old.js",
                                  check({"static/old.js"}, strict_py, debt))
                    (root / "static/old.js").write_text("// @ts-nocheck\n")
                    (root / "scripts/build/seo.py").write_text("x = y  # type: ignore\n")
                    errors = "\n".join(check(set(), strict_py, debt))
                    self.assertIn("inline JavaScript type suppression", errors)
                    self.assertIn("inline Python type suppression", errors)

            def test_runtime_strict_options_and_nested_sources(self):
                with tempfile.TemporaryDirectory() as directory:
                    root = Path(directory)
                    (root / "scripts").mkdir()
                    shutil.copy(__file__, root / "scripts/check_strict_inventory.py")
                    (root / "node_modules").mkdir()
                    (root / "node_modules/typescript").symlink_to(ROOT / "node_modules/typescript", target_is_directory=True)
                    (root / "config/types").mkdir(parents=True)
                    (root / "quality/baselines").mkdir(parents=True)
                    (root / "static").mkdir()
                    (root / "static/main.js").write_text("const value = 1;\nconsole.log(value);\n")
                    (root / "pyrightconfig.strict.json").write_text(json.dumps({"typeCheckingMode": "strict", "include": []}))
                    (root / DEBT_FILE).write_text(json.dumps({"browser_js": [], "backend_python": []}))
                    options = {"strict": True, "allowJs": True, "checkJs": True, "noEmit": True}
                    options.update(dict.fromkeys(REQUIRED_FRONTEND_FLAGS, True))
                    module_options = {**options, "moduleDetection": "force"}
                    classic_options = {**options, "moduleDetection": "legacy"}
                    basic_config = "config/types/jsconfig.check.json"
                    index_config = "config/types/jsconfig.search-index-worker-strict.json"
                    all_configs = (*STRICT_FRONTEND_PROJECTS, basic_config, "config/types/jsconfig.service-worker.json")
                    package = root / "package.json"
                    commands = [f"tsc --project {config}" for config in STRICT_FRONTEND_PROJECTS]

                    def configure_types(commands):
                        package.write_text(json.dumps({"scripts": {"types": " && ".join(commands)}}))

                    configure_types(commands)
                    for config in all_configs:
                        mode = STRICT_FRONTEND_PROJECTS.get(config, "force")
                        (root / config).write_text(json.dumps({
                            "compilerOptions": {**options, "moduleDetection": mode},
                            "files": ["../../static/main.js"]}))

                    def run():
                        return subprocess.run([sys.executable, str(root / "scripts/check_strict_inventory.py")],
                                              cwd=root, text=True, capture_output=True, timeout=60)  # noqa: S603

                    result = run()
                    self.assertEqual(result.returncode, 0, result.stderr)
                    configure_types(commands[:-1])
                    result = run()
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn("npm run types must compile this strict frontend project", result.stderr)
                    configure_types(commands)
                    for config in STRICT_FRONTEND_PROJECTS:
                        path = root / config
                        original_config = path.read_text()
                        current_options = json.loads(original_config)["compilerOptions"]
                        for option in ("strictNullChecks", "noImplicitAny", "strictFunctionTypes", "strictBindCallApply",
                                       "strictPropertyInitialization", "noImplicitThis", "useUnknownInCatchVariables",
                                       "alwaysStrict", "strictBuiltinIteratorReturn"):
                            # Exercise inherited overrides as well as the real CLI entry point.
                            (root / "config/types/base.json").write_text(json.dumps({
                                "compilerOptions": {**current_options, option: False}}))
                            path.write_text(json.dumps({"extends": "./base.json", "files": ["../../static/main.js"]}))
                            result = run()
                            self.assertNotEqual(result.returncode, 0, (config, option))
                            self.assertIn("strict JavaScript checking must remain enabled", result.stderr)
                        path.write_text(original_config)
                    worker_config = root / "config/types/jsconfig.chapter-worker-strict.json"
                    base = root / "config/types/base.json"
                    fixture = {"extends": "./base.json", "files": ["../../static/main.js"]}
                    for flag in REQUIRED_FRONTEND_FLAGS:
                        without_flag = module_options.copy()
                        del without_flag[flag]
                        for base_options, overrides in ((module_options, {flag: False}), (without_flag, {})):
                            with self.subTest(flag=flag, overrides=overrides):
                                base.write_text(json.dumps({"compilerOptions": base_options}))
                                worker_config.write_text(json.dumps({**fixture, "compilerOptions": overrides}))
                                result = run()
                                self.assertNotEqual(result.returncode, 0)
                                self.assertIn(f"effective {flag} must be enabled", result.stderr)
                    base.write_text(json.dumps({"compilerOptions": module_options}))
                    for override, message in (({"moduleDetection": "legacy"}, "effective moduleDetection must be force"),
                                              ({"noCheck": True}, "strict JavaScript checking must remain enabled")):
                        worker_config.write_text(json.dumps({**fixture, "compilerOptions": override}))
                        result = run()
                        self.assertNotEqual(result.returncode, 0)
                        self.assertIn(message, result.stderr)
                    worker_config.write_text(json.dumps(fixture))
                    (root / "static/worker.js").write_text("console.log('worker');\n")
                    for config, config_options in ((basic_config, module_options), (index_config, classic_options)):
                        (root / config).write_text(json.dumps({"compilerOptions": config_options,
                            "files": ["../../static/main.js", "../../static/worker.js"]}))
                    self.assertIn("static/worker.js", compiler_files(root, index_config))
                    self.assertEqual(run().returncode, 0)
                    (root / index_config).write_text(json.dumps({"compilerOptions": module_options,
                        "files": ["../../static/main.js", "../../static/worker.js"]}))
                    result = run()
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn("effective moduleDetection must be legacy", result.stderr)
                    (root / index_config).write_text(json.dumps({"compilerOptions": classic_options,
                        "files": ["../../static/main.js"]}))
                    self.assertIn("new browser_js source is not in a strict gate: static/worker.js", run().stderr)
                    (root / DEBT_FILE).write_text(json.dumps({"browser_js": ["static/worker.js"], "backend_python": []}))
                    result = run()
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn("browser source must be checked with all seven frontend flags: static/worker.js",
                                  result.stderr)
                    (root / DEBT_FILE).write_text(json.dumps({"browser_js": [], "backend_python": []}))
                    (root / "static/worker.js").unlink()
                    (root / basic_config).write_text(json.dumps({"compilerOptions": module_options,
                        "files": ["../../static/main.js"]}))
                    (root / "static/vendor").mkdir()
                    (root / "static/vendor/ignored.js").write_text("const x = 1;\n")
                    (root / "static/reader/vendor").mkdir(parents=True)
                    (root / "static/reader/vendor/new.js").write_text("const x = 1;\n")
                    (root / "static/foliate-reader").mkdir()
                    (root / "static/foliate-reader/new.js").write_text("const x = 1;\n")
                    result = run()
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn("static/reader/vendor/new.js", result.stderr)
                    self.assertIn("static/foliate-reader/new.js", result.stderr)
                    self.assertNotIn("static/vendor/ignored.js", result.stderr)

        unittest.main(argv=[sys.argv[0]])
    else:
        raise SystemExit(main())
