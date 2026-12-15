"""Executable contracts for the CI unittest runner."""
import io
import importlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from scripts.ci import run_parallel_commands as commands_runner
from scripts.ci import run_unittest_parallel as parallel_runner
from scripts.ci import run_unittest_suite as runner


class UnittestSuiteRunnerTests(unittest.TestCase):
    MODULE = 'ci_suite_runner_fixture'
    REQUIRED = MODULE + '.Cases.test_required'
    PASSING = 'import unittest\nclass Cases(unittest.TestCase):\n def test_required(self): pass\n'

    def fixture(self, source):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        path = Path(directory.name, self.MODULE + '.py')
        path.write_text(source, encoding='utf-8')
        sys.modules.pop(self.MODULE, None)
        self.addCleanup(sys.modules.pop, self.MODULE, None)
        importlib.invalidate_caches()
        return path.parent

    def execute(self, source, selections=None, required=None):
        root = self.fixture(source)
        with patch.object(sys, 'path', [str(root), *sys.path]):
            return runner.run(selections or [self.MODULE], [self.REQUIRED] if required is None else required, io.StringIO())

    def test_extra_case_is_discovered_and_runs(self):
        self.assertEqual(self.execute(self.PASSING), 1)
        self.assertEqual(self.execute(self.PASSING + ' def test_extra(self): pass\n'), 2)

    def test_missing_required_cannot_be_replaced_with_same_count(self):
        with self.assertRaisesRegex(runner.SuiteError, 'missing required'):
            self.execute(self.PASSING.replace('test_required', 'test_replacement'))

    def test_reject_empty_selection_groups_import_errors_and_duplicates(self):
        with self.assertRaisesRegex(runner.SuiteError, 'no tests discovered'):
            self.execute('import unittest\n', required=[])
        with self.assertRaisesRegex(runner.SuiteError, 'discovery failed'):
            self.execute('raise ImportError("fixture import failed")\n')
        with self.assertRaisesRegex(runner.SuiteError, 'duplicate discovered'):
            self.execute(self.PASSING, selections=[self.MODULE, self.REQUIRED])
        with self.assertRaisesRegex(runner.SuiteError, 'expected unique'):
            runner.run([], [], io.StringIO())

    def test_test_subtest_and_class_skips_are_rejected(self):
        fixtures = (
            self.PASSING.replace(' def test_required', ' @unittest.skip("no browser")\n def test_required'),
            self.PASSING.replace('class Cases', '@unittest.skip("no browser")\nclass Cases'),
            self.PASSING.replace(': pass', ':\n  with self.subTest(browser="fixture"): self.skipTest("no browser")'),
        )
        for source in fixtures:
            with self.subTest(source=source), self.assertRaisesRegex(runner.SuiteError, 'skip'):
                self.execute(source)

    def test_expected_failures_failures_and_faked_dispatch_are_rejected(self):
        for source in (self.PASSING.replace('pass', 'self.fail("injected")'),
                       self.PASSING.replace(' def test_required', ' @unittest.expectedFailure\n def test_required')):
            with self.subTest(source=source), self.assertRaisesRegex(runner.SuiteError, 'failure'):
                self.execute(source)
        with self.assertRaisesRegex(runner.SuiteError, 'dispatch hook'):
            self.execute(self.PASSING + ' def _callTestMethod(self, method): pass\n')

    def test_cli_uses_target_checkout_and_reports_completion(self):
        root = self.fixture(self.PASSING)
        check = [sys.executable, '-B', str(Path(runner.__file__).resolve()), '--require', self.REQUIRED, self.MODULE]
        result = subprocess.run(check, cwd=root, capture_output=True, text=True, timeout=10, check=False)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('1 discovered, passed and completed', result.stdout)
        (root / (self.MODULE + '.py')).write_text(self.PASSING.replace('test_required', 'test_other'), encoding='utf-8')
        result = subprocess.run(check, cwd=root, capture_output=True, text=True, timeout=10, check=False)
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertIn('missing required', result.stderr)


class ParallelCiRunnerTests(unittest.TestCase):
    MODULE = 'ci_parallel_runner_fixture'

    def fixture(self, source):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        root = Path(directory.name)
        (root / (self.MODULE + '.py')).write_text(source, encoding='utf-8')
        return root

    def generated_module(self, count, body='pass', skip=False, expected=False, fail_index=None):
        methods = []
        for index in range(count):
            decorators = ''
            if skip and index == 0:
                decorators += ' @unittest.skip("fixture skip")\n'
            if expected and index == 0:
                decorators += ' @unittest.expectedFailure\n'
            method_body = 'self.fail("fixture failure")' if index == fail_index else body.replace('pass', 'self.assertTrue(True)')
            if expected and index == 0:
                method_body = 'self.fail("expected fixture failure")'
            methods.append(f'{decorators} def test_case_{index}(self):\n  {method_body}\n')
        return 'import unittest\nclass Cases(unittest.TestCase):\n' + ''.join(methods)

    def run_cli(self, script, args, root, stdin=None, timeout=20):
        return subprocess.run([sys.executable, '-B', str(Path(script).resolve()), *args],
                              cwd=root, input=stdin, capture_output=True, text=True, timeout=timeout, check=False)

    def test_parallel_unittest_runner_and_strict_skip_policy(self):
        root = self.fixture(self.generated_module(16))
        result = self.run_cli(parallel_runner.__file__, ['--workers', '2', self.MODULE], root)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn('16 discovered, passed and completed', result.stdout)
        self.assertEqual(result.stdout.count('=== worker '), 2)
        result = self.run_cli(parallel_runner.__file__, ['--workers', '2', '--require', self.MODULE + '.Cases.test_missing', self.MODULE], root)
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertIn('missing required', result.stderr)
        failed = self.fixture(self.generated_module(16, fail_index=7))
        result = self.run_cli(parallel_runner.__file__, ['--workers', '4', self.MODULE], failed)
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        skipped = self.fixture(self.generated_module(16, skip=True))
        result = self.run_cli(parallel_runner.__file__, ['--workers', '2', self.MODULE], skipped)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        result = self.run_cli(parallel_runner.__file__, ['--workers', '2', '--strict', self.MODULE], skipped)
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        expected = self.fixture(self.generated_module(16, expected=True))
        result = self.run_cli(parallel_runner.__file__, ['--workers', '2', '--strict', self.MODULE], expected)
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        manifest = root / 'groups.json'
        manifest.write_text(json.dumps({'groups': [
            [f'{self.MODULE}.Cases.test_case_{index}' for index in range(0, 16, 2)],
            [f'{self.MODULE}.Cases.test_case_{index}' for index in range(1, 16, 2)]]}))
        result = self.run_cli(parallel_runner.__file__, ['--workers', '2', '--strict', '--manifest', str(manifest)], root)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn('16 discovered, passed and completed', result.stdout)

    def test_parallel_commands_expands_multi_selector_unittest_and_suite_commands(self):
        root = self.fixture(self.generated_module(16))
        (root / (self.MODULE + '_extra.py')).write_text(self.generated_module(16), encoding='utf-8')
        for line, label in ((f'python3 -B -m unittest -v {self.MODULE} {self.MODULE}_extra\n', 'CI unittest parallel'),
                            (f'python3 -B ../scripts/ci/run_unittest_suite.py {self.MODULE}\n', 'CI unittest suite')):
            with self.subTest(line=line):
                result = self.run_cli(commands_runner.__file__, ['--workers', '2'], root, stdin=line)
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                self.assertIn(label, result.stdout)
                self.assertIn('discovered, passed and completed', result.stdout)
        single = self.run_cli(commands_runner.__file__, ['--workers', '2'], root,
                              stdin=f'python3 -B -m unittest -v {self.MODULE}\n')
        self.assertEqual(single.returncode, 0, single.stdout + single.stderr)
        self.assertIn('Ran 16 tests', single.stderr)
        self.assertNotIn('CI unittest parallel', single.stdout)
        failed = self.fixture(self.generated_module(16, fail_index=1))
        result = self.run_cli(commands_runner.__file__, ['--workers', '2'], failed,
                              stdin=f'python3 -B -m unittest -v {self.MODULE}\n')
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn('command 1 exited with', result.stderr)

    def test_parallel_commands_expands_hf_static_gate_runner(self):
        manifest = Path(__file__).resolve().parents[2] / 'tests/gates/static_gate_ids.hf.json'
        data = json.loads(manifest.read_text())
        self.assertTrue(data['groups'])
        tokens = ['python', '-B', 'scripts/ci/run_static_gate_shards.py', '--project', 'hf']
        expanded = commands_runner.parallel_command(tokens, 4)
        self.assertEqual(expanded, [sys.executable, '-B', str(commands_runner.SIBLING), '--workers', '4',
                                    '--strict', '--manifest', str(manifest)])
        github = ['python', '-B', 'scripts/ci/run_static_gate_shards.py', '--project', 'github']
        self.assertEqual(commands_runner.parallel_command(github, 4), github)

    def test_parallel_commands_runs_plain_argv_and_rejects_shell_syntax(self):
        root = self.fixture(self.generated_module(1))
        (root / 'probe.py').write_text('import os, pathlib, sys\n'
                                       'pathlib.Path(sys.argv[1]).write_text(os.environ["RUN_VALUE"])\n')
        lines = 'RUN_VALUE=one python3 -B probe.py first\nRUN_VALUE=two python3 -B probe.py second\n'
        result = self.run_cli(commands_runner.__file__, ['--workers', '1'], root, stdin=lines)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual((root / 'first').read_text(), 'one')
        self.assertEqual((root / 'second').read_text(), 'two')
        for invalid in ('true; false\n', 'true && false\n', 'echo text > out\n', 'true || :\n'):
            with self.subTest(invalid=invalid):
                result = self.run_cli(commands_runner.__file__, ['--workers', '1'], root, stdin=invalid)
                self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
                self.assertIn('unsupported command syntax', result.stderr)
