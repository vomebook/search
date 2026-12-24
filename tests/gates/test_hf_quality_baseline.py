"""The separate immutable baseline must fail closed on malformed or changed input."""
import hashlib
from pathlib import Path
import os
import re
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

from scripts import select_hf_history as bridge

from scripts.check_sidebar_payload_regressions import TEST_NAMES, passed
from scripts.verify_hf_quality_baseline import REQUIRED, validate_baselines


def shard_condition(shard):
    return "${{ !cancelled() && steps.setup-complete.outputs.ready == 'true' && matrix.shard == '" + shard + "' }}"


def assert_required_shard(test, job, step, shard):
    marker = ('      - name: Mark setup complete\n'
              '        id: setup-complete\n'
              '        run: echo \'ready=true\' >> "$GITHUB_OUTPUT"\n')
    test.assertEqual(job.count(marker), 1)
    test.assertLess(job.index(marker), job.index('      - name: ' + step + '\n'))
    block = job.split('      - name: ' + step + '\n', 1)[1].split('      - name:', 1)[0]
    test.assertEqual(re.findall(r'^        if: (.+)$', block, re.M), [shard_condition(shard)])
    test.assertNotIn('continue-on-error:', block)
    return block


class ReaderWorkflowParallelTests(unittest.TestCase):
    def test_hf_coverage_interpreter_and_native_are_scoped(self):
        workflow = (Path(__file__).resolve().parents[2] / '.github/workflows/reader-refactor.yml').read_text()
        hf = workflow.split('  huggingface-search:\n', 1)[1]
        setup = hf.split('      - name: Identify runner distribution', 1)[0]
        self.assertLess(setup.index('python-version: "3.12.16"'), setup.index('python-version: "3.15.3"'))
        self.assertIn('id: coverage-python', setup)
        self.assertIn('${{ steps.coverage-python.outputs.python-path }}', hf)
        self.assertIn('"$COVERAGE_PYTHON" -m venv "$RUNNER_TEMP/hf-coverage-venv"', hf)
        quality = hf.split('      - name: Check backend coverage and quality inventory\n', 1)[1].split('      - name:', 1)[0]
        self.assertIn('scripts/build/build_search_index_native.py --output-dir .', quality)
        self.assertIn('"$coverage_python" -B scripts/build/build_search_index_native.py --output-dir "$native_dir"', quality)
        self.assertIn("Path(native.__file__).resolve().parent == Path(os.environ['PYTHONPATH']).resolve()", quality)
        self.assertIn('indexes._native_decode_postings is native.decode_postings', quality)
        self.assertIn('sys.version_info[:3] == (3, 15, 3)', quality)
        self.assertIn('sys.version_info[:3] == (3, 12, 16)', quality)
        assert_required_shard(self, hf, 'Check backend coverage and quality inventory', 'static')
        self.assert_hf_backend_invocations(quality)

    def assert_hf_backend_invocations(self, quality):
        def backend_selection(text):
            matches = list(re.finditer(r'^[ \t]*backend_tests=\(\n(.*?)^[ \t]*\)[ \t]*\n', text, re.M | re.S))
            self.assertEqual(len(matches), 1, 'expected one backend test array')
            selection = matches[0]
            names = selection.group(1).replace('\\\n', '').split()
            self.assertTrue(names)
            self.assertTrue(all(re.fullmatch(r'tests(?:\.[a-zA-Z_][a-zA-Z_0-9]*)+', name) for name in names))
            self.assertEqual(len(names), len(set(names)))
            return selection, names

        selection, modules = backend_selection(quality)
        root = Path(__file__).resolve().parents[2]
        historical = (root / 'scripts/ci/reader_matrix_original_2a7436bf.yml').read_text(encoding='utf-8')
        _, historical_required = backend_selection(historical)
        retired = {
            'tests.reader.backend.test_reader_archive_contract',
            'tests.reader.backend.test_reader_archive_hardening',
            'tests.reader.backend.test_reader_archive_mutation_contract',
        }
        required = [module for module in historical_required if module not in retired]
        self.assertEqual(set(historical_required) - set(required), retired)
        self.assertFalse(set(modules) & retired)
        # The frozen workflow already has independent provenance validation.
        # Preserve the ordered required selection without hashing its layout
        # or forcing a second update when a legitimate module is added.
        self.assertEqual([module for module in modules if module in set(required)], required)
        self.assertIn('quality_python=$(command -v python)', quality)
        calls = ('          "$quality_python" -B -m unittest -q "${backend_tests[@]}"\n',
                 '          COVERAGE_FILE="$RUNNER_TEMP/backend-coverage" "$coverage_python" -B -m coverage run --branch --source=backend,app -m unittest -q "${backend_tests[@]}"\n',
                 '          COVERAGE_FILE="$RUNNER_TEMP/backend-coverage" "$coverage_python" -B -m coverage json -o "$RUNNER_TEMP/backend-coverage.json"\n')
        for call in calls:
            self.assertEqual(quality.count(call), 1)
        self.assertLessEqual(selection.end(), quality.index(calls[0]))
        self.assertLess(quality.index(calls[0]), quality.index('          (\n', selection.end()))
        scoped = quality.split('          (\n', 1)[1].split('          )\n', 1)[0]
        self.assertIn('export PATH="$RUNNER_TEMP/hf-coverage-venv/bin:$PATH" PYTHONPATH="$native_dir"', scoped)
        self.assertIn(calls[1], scoped)
        self.assertIn(calls[2], scoped)
        self.assertNotIn('run_hf_quality_with_verified_baseline.py', scoped)
        self.assertNotIn('check_search_words_mutation.py', scoped)

    def test_quality_shard_rejects_skips_and_setup_bypasses(self):
        workflow = (Path(__file__).resolve().parents[2] / '.github/workflows/reader-refactor.yml').read_text()
        hf = workflow.split('  huggingface-search:\n', 1)[1]
        name = 'Check backend coverage and quality inventory'
        assert_required_shard(self, hf, name, 'static')
        prefix = '      - name: ' + name + '\n        if: '
        condition = shard_condition('static')
        for changed in (
            hf.replace(prefix + condition, prefix + '${{ false }}', 1),
            hf.replace(prefix + condition, prefix + condition + ' && false', 1),
            hf.replace(prefix + condition, prefix + condition + '\n        continue-on-error: true', 1),
            hf.replace("run: echo 'ready=true'", "run: echo 'ready=false'", 1),
            hf.replace('        id: setup-complete\n', '        id: disabled-setup\n', 1),
        ):
            with self.subTest(changed=changed[:100]), self.assertRaises((AssertionError, ValueError)):
                self.assertNotEqual(changed, hf)
                assert_required_shard(self, changed, name, 'static')

    def test_hf_backend_contract_rejects_interpreter_and_selection_mutations(self):
        workflow = (Path(__file__).resolve().parents[2] / '.github/workflows/reader-refactor.yml').read_text()
        quality = workflow.split('      - name: Check backend coverage and quality inventory\n', 1)[1].split('      - name:', 1)[0]
        self.assert_hf_backend_invocations(quality)
        added = quality.replace('tests.backend.test_api_contract ', 'tests.backend.test_api_contract tests.backend.test_added ', 1)
        self.assertNotEqual(added, quality)
        self.assert_hf_backend_invocations(added)
        mutations = (
            ('tests.backend.test_api_contract ', ''),
            ('tests.backend.test_api_contract ', 'tests.backend.test_api_contract tests.backend.test_api_contract '),
            ('tests.backend.test_api_contract tests.search.backend.test_cache_and_malformed', 'tests.search.backend.test_cache_and_malformed tests.backend.test_api_contract'),
            ('"$coverage_python" -B -m coverage run', 'python -B -m coverage run'),
            ('"$coverage_python" -B -m coverage json', 'python -B -m coverage json'),
            ('"$quality_python" -B -m unittest -q "${backend_tests[@]}"', 'true'),
            ('"$quality_python" -B -m unittest -q "${backend_tests[@]}"', '"$quality_python" -B -m unittest -q "${backend_tests[@]:1}"'),
            ('-m coverage run --branch --source=backend,app -m unittest -q "${backend_tests[@]}"', '-m coverage run --branch --source=backend,app -m unittest -q "${backend_tests[@]:1}"'),
        )
        for old, new in mutations:
            with self.subTest(mutation=new), self.assertRaises(AssertionError):
                self.assertIn(old, quality)
                self.assert_hf_backend_invocations(quality.replace(old, new, 1))

    def test_firefox_job_is_independent_and_keeps_the_exact_gate(self):
        workflow = (Path(__file__).resolve().parents[2] / '.github/workflows/reader-refactor.yml').read_text()
        github = workflow.split('  github-search:\n', 1)[1].split('  firefox-staged-pdf:\n', 1)[0]
        firefox = workflow.split('  firefox-staged-pdf:\n', 1)[1].split('  huggingface-search:\n', 1)[0]
        gate = ('      - name: Check staged PDF opening in Firefox\n'
                '        env:\n          READER_TEST_BROWSER: firefox\n'
                '        run: python3 -B -m unittest -v tests.reader.browser.test_reader_pdf_first_page tests.reader.browser.test_reader_pdf_history_race\n')
        self.assertEqual(workflow.count(gate), 1)
        self.assertIn(gate, firefox)
        self.assertNotIn('needs:', firefox)
        self.assertNotIn('continue-on-error:', firefox)
        self.assertNotIn('if:', firefox)
        for job in (github, firefox):
            for command in ('python-version: "3.15.3"', 'playwright==1.66.0', 'pypdf==7.4.1',
                            'npm ci --ignore-scripts --no-audit --no-fund',
                            'curl git-lfs', 'qpdf --version',
                            'node scripts/build/copy_reader_vendor.mjs static/vendor'):
                self.assertIn(command, job)
            for cache in ('~/.cache/pip', '~/.npm', '${{ runner.os }}', '${{ runner.arch }}'):
                self.assertIn(cache, job)
            self.assertNotIn('path: node_modules', job)
        hf = workflow.split('  huggingface-search:\n', 1)[1]
        for command in ('python -m pip install -r requirements.txt -r config/dependencies/static-check.txt '
                        'playwright==1.66.0 Pillow==13.0.0 httpx==0.29.0',
                        'npm ci --ignore-scripts --no-audit --no-fund',
                        'curl git-lfs gcc libc6-dev', 'gcc --version',
                        'node scripts/build/copy_reader_vendor.mjs static/vendor',
                        "hashFiles('huggingface-search/requirements.txt', 'huggingface-search/config/dependencies/static-check.txt')",
                        "hashFiles('huggingface-search/package-lock.json')"):
            self.assertIn(command, hf)
        scopes = ((github, "matrix.shard == 'core' || matrix.shard == 'loading'",
                   "matrix.shard == 'navigation' || matrix.shard == 'search'"),
                  (firefox, None, None),
                  (hf, "matrix.shard != 'static' && matrix.shard != 'navigation'", "matrix.shard == 'navigation'"))
        for job, image_scope, host_scope in scopes:
            self.assertNotIn('fetch_foliate_reader.mjs', job)
            self.assertNotIn('--foliate-output', job)
            self.assertIn('runs-on: ubuntu-24.04', job)
            self.assertRegex(job, r'mcr\.microsoft\.com/playwright/python@sha256:[0-9a-f]{64}')
            if image_scope is None:
                self.assertIn('PLAYWRIGHT_BROWSERS_PATH: /ms-playwright', job)
                self.assertNotIn('playwright install', job)
            else:
                operand = f'({image_scope})' if '||' in image_scope else image_scope
                self.assertIn(f"PLAYWRIGHT_BROWSERS_PATH: ${{{{ {operand} && '/ms-playwright' || '' }}}}", job)
                self.assertIn('name: Install Playwright system dependencies\n        if: ${{ ' + host_scope + ' }}\n', job)
                self.assertIn('name: Install Playwright browsers\n        if: ${{ ' + host_scope + ' }}\n', job)
            self.assertLess(job.index('Install non-browser CI tools'), job.index('actions/checkout@v7'))
            self.assertLess(job.index('Install Python dependencies'), job.index('Verify pinned browser image'))
            scope = '        if: ${{ ' + image_scope + ' }}\n' if image_scope else ''
            self.assertIn('name: Verify pinned browser image\n' + scope + '        timeout-minutes: 2', job)
            self.assertIn('HOME="$home" python -B scripts/ci/verify_reader_browser_image.py', job)
        for job in (github, hf):
            self.assertNotIn('run_static_gate_shards.py', job)
            self.assertNotIn('tests.gates.test_static_shards_runner', job)
            self.assertNotIn('tests.gates.test_static_contract', job)
        self.assertNotIn('path: node_modules', hf)
        self.assertNotIn('continue-on-error:', hf)
        self.assertNotIn('\n    if:', hf.split('    steps:\n', 1)[0])
        self.assertIn("matrix:\n        shard: [static, core, loading, navigation, search]", hf)
        self.assertIn('fail-fast: false', hf)


class HfCheckoutCiTests(unittest.TestCase):
    def test_checkout_captures_main_and_checks_exact_commit_ancestor_and_lfs(self):
        workflow = (Path(__file__).resolve().parents[2] / '.github/workflows/reader-refactor.yml').read_text()
        hf = workflow.split('  huggingface-search:\n', 1)[1]
        step = hf.split('      - name: Checkout Hugging Face Search Space\n', 1)[1].split('      - name:', 1)[0]
        commands = (
            'set -euo pipefail',
            'revision="$CAPTURED_REVISION"',
            'python3 -I -B scripts/verify_hf_source_revision.py "$revision"',
            'GIT_LFS_SKIP_SMUDGE=1 git clone --single-branch --branch main --no-checkout "$url" huggingface-search',
            'GIT_LFS_SKIP_SMUDGE=1 git -C huggingface-search checkout --detach "$revision"',
            'test "$(git -C huggingface-search rev-parse HEAD)" = "$revision"',
            'python3 -B scripts/select_hf_history.py huggingface-search "$revision" >/dev/null',
            'git -C huggingface-search lfs pull',
            'git -C huggingface-search lfs fsck',
            'echo "revision=$revision" >> "$GITHUB_OUTPUT"',
        )
        for command in commands:
            self.assertEqual(step.count(command), 1, command)
            self.assertIn('\n          ' + command + '\n', step)
        positions = [step.index(command) for command in commands]
        self.assertEqual(positions, sorted(positions))
        admission = 'python3 -I -B scripts/verify_hf_source_revision.py "$revision"'
        for later in ('Install Python dependencies', 'Install npm dependencies',
                      'Check source and exercise static gates', 'Check backend coverage and quality inventory'):
            self.assertLess(hf.index(admission), hf.index(later))
        self.assertNotIn('if:', step)
        self.assertNotIn('|| true', step)
        capture = workflow.split('  hf-capture:\n', 1)[1].split('  huggingface-search:\n', 1)[0]
        self.assertIn('refs=$(git ls-remote --exit-code --heads "$url" refs/heads/main)', capture)
        self.assertIn('[[ "$refs" =~ ^([0-9a-f]{40})[[:space:]]+refs/heads/main$ ]]', capture)
        self.assertIn('revision=${BASH_REMATCH[1]}', capture)
        self.assertIn('python3 -I -B scripts/verify_hf_source_revision.py "$revision"', capture)
        self.assertIn('revision: ${{ steps.capture.outputs.revision }}', capture)
        self.assertIn('needs: hf-capture', hf)
        self.assertIn('CAPTURED_REVISION: ${{ needs.hf-capture.outputs.revision }}', step)
        self.assertNotIn('git ls-remote', step)
        self.assertLess(step.index('checkout --detach'), step.index('scripts/select_hf_history.py'))
        self.assertLess(step.index('scripts/select_hf_history.py'), step.index('lfs pull'))
        self.assertNotIn('continue-on-error:', step)
        self.assertNotIn('--depth', step)
        self.assertNotIn('--filter', step)


class HfHistoryBridgeTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.repo = Path(self.temp.name)
        self.git('init', '-q')
        self.git('config', 'user.name', 'test')
        self.git('config', 'user.email', 'test@example.invalid')
        self.git('commit', '--allow-empty', '-qm', 'base')
        self.base = self.git('rev-parse', 'HEAD')
        self.git('commit', '--allow-empty', '-qm', 'anchor')
        self.anchor = self.git('rev-parse', 'HEAD')
        self.git('commit', '--allow-empty', '-qm', 'head')
        self.head = self.git('rev-parse', 'HEAD')
        self.missing = 'f' * 40

    def git(self, *args):
        return subprocess.check_output(['git', '-C', str(self.repo), *args], text=True).strip()

    def test_unique_old_and_new_history_select_fixed_pair(self):
        for histories in ({self.anchor: self.base, self.missing: 'e' * 40},
                          {self.missing: 'e' * 40, self.anchor: self.base}):
            with self.subTest(histories=histories), patch.object(bridge, 'HISTORIES', histories):
                self.assertEqual(bridge.select(self.repo, self.head), self.base)

    def test_neither_both_and_baseline_not_in_history_fail(self):
        for histories in ({'f' * 40: 'e' * 40, 'd' * 40: 'c' * 40},
                          {self.anchor: self.base, self.base: self.base},
                          {self.anchor: 'e' * 40, self.missing: self.base}):
            with self.subTest(histories=histories), patch.object(bridge, 'HISTORIES', histories):
                with self.assertRaises(ValueError):
                    bridge.select(self.repo, self.head)

    def test_real_merge_of_two_histories_is_ambiguous(self):
        self.git('checkout', '-qb', 'side', self.base)
        self.git('commit', '--allow-empty', '-qm', 'other')
        other = self.git('rev-parse', 'HEAD')
        self.git('checkout', '-q', '-')
        self.git('merge', '--no-ff', '-qm', 'merge', 'side')
        merged = self.git('rev-parse', 'HEAD')
        with patch.object(bridge, 'HISTORIES', {self.anchor: self.base, other: self.base}):
            with self.assertRaisesRegex(ValueError, 'exactly one'):
                bridge.select(self.repo, merged)

    def test_bad_capture_shallow_graft_and_git_failure_fail_closed(self):
        for capture in ('main', '0' * 40, self.base):
            with self.subTest(capture=capture), self.assertRaises(ValueError):
                bridge.select(self.repo, capture)
        with patch.object(bridge.subprocess, 'run', side_effect=subprocess.CalledProcessError(2, 'git')):
            with self.assertRaises(subprocess.CalledProcessError):
                bridge.select(self.repo, self.head)

    def test_shallow_and_graft_guards_independently_reject_otherwise_valid_graph(self):
        histories = {self.anchor: self.base, self.missing: 'e' * 40}
        with patch.object(bridge, 'HISTORIES', histories):
            self.assertEqual(bridge.select(self.repo, self.head), self.base)
            # Boundary at the root changes no ancestry, but marks the repo shallow.
            shallow = self.repo / '.git/shallow'
            shallow.write_text(self.base + '\n')
            try:
                with self.assertRaisesRegex(ValueError, '^shallow history cannot establish ancestry$'):
                    bridge.select(self.repo, self.head)
            finally:
                shallow.unlink()
            self.assertEqual(bridge.select(self.repo, self.head), self.base)
            # An equivalent graft preserves the complete valid graph.
            graft = self.repo / '.git/info/grafts'
            graft.write_text(self.head + ' ' + self.anchor + '\n')
            try:
                with self.assertRaisesRegex(ValueError, '^grafted history is not accepted$'):
                    bridge.select(self.repo, self.head)
            finally:
                graft.unlink()
            self.assertEqual(bridge.select(self.repo, self.head), self.base)

    def test_shallow_and_graft_guard_deletion_mutations_are_killed(self):
        source = (Path(__file__).resolve().parents[2] / 'scripts/select_hf_history.py').read_text()
        mutations = (
            ('    if git("rev-parse", "--is-shallow-repository") != "false":\n'
             '        raise ValueError("shallow history cannot establish ancestry")\n', 'shallow'),
            ('    if grafts.exists() and grafts.stat().st_size:\n'
             '        raise ValueError("grafted history is not accepted")\n', 'graft'),
        )
        for guard, kind in mutations:
            with self.subTest(kind=kind):
                self.assertEqual(source.count(guard), 1)
                mutated = source.replace(guard, '')
                module = self.repo / ('mutated_' + kind + '.py')
                module.write_text(mutated)
                path = self.repo / ('.git/shallow' if kind == 'shallow' else '.git/info/grafts')
                path.write_text(self.base + '\n' if kind == 'shallow' else self.head + ' ' + self.anchor + '\n')
                try:
                    program = ('import importlib.util, pathlib, sys; '
                               's=importlib.util.spec_from_file_location("mutant", sys.argv[1]); '
                               'm=importlib.util.module_from_spec(s); s.loader.exec_module(m); '
                               'm.HISTORIES={sys.argv[3]:sys.argv[4],"f"*40:"e"*40}; '
                               'print(m.select(pathlib.Path(sys.argv[2]),sys.argv[5]))')
                    result = subprocess.run([sys.executable, '-B', '-c', program, str(module), str(self.repo),
                                             self.anchor, self.base, self.head], capture_output=True, text=True,
                                            env=dict(os.environ, PYTHONDONTWRITEBYTECODE='1'))
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertEqual(result.stdout.strip(), self.base)
                finally:
                    path.unlink()

    def test_baseline_must_precede_selected_anchor_and_unreadable_repo_fails(self):
        with patch.object(bridge, 'HISTORIES', {self.base: self.anchor, self.missing: self.base}):
            with self.assertRaises(subprocess.CalledProcessError):
                bridge.select(self.repo, self.head)
        with self.assertRaises(subprocess.CalledProcessError):
            bridge.select(self.repo / 'nonexistent', self.head)

    def test_workflow_binds_selection_to_capture_and_download(self):
        workflow = (Path(__file__).resolve().parents[2] / '.github/workflows/reader-refactor.yml').read_text()
        hf = workflow.split('  huggingface-search:\n', 1)[1]
        step = hf.split('      - name: Verify independent Hugging Face quality baseline\n', 1)[1].split('      - name:', 1)[0]
        for text in ('CAPTURED_HF_REVISION: ${{ steps.hf-checkout.outputs.revision }}',
                     'set -euo pipefail',
                     'baseline_revision=$(python3 -B scripts/select_hf_history.py huggingface-search "$CAPTURED_HF_REVISION")',
                     'curl --fail --location --silent --show-error',
                     '/resolve/$baseline_revision/$file',
                     'python3 -B scripts/verify_hf_quality_baseline.py "$RUNNER_TEMP/hf-quality-baseline" "$baseline_revision"'):
            self.assertIn(text, step)
        self.assertLess(step.index('select_hf_history.py'), step.index('curl --fail'))
        self.assertLess(step.index('curl --fail'), step.index('verify_hf_quality_baseline.py'))
        self.assertNotIn('continue-on-error:', step)
        self.assertNotIn('|| true', step)
        bridge_step = hf.split('      - name: Test Hugging Face history bridge\n', 1)[1].split('      - name:', 1)[0]
        self.assertEqual(re.findall(r'^        if: (.+)$', bridge_step, re.M), ["${{ matrix.shard == 'static' }}"])
        self.assertNotIn('continue-on-error:', bridge_step)
        self.assertIn('tests.gates.test_hf_quality_baseline tests.gates.test_hf_history_shell', bridge_step)
        self.assertLess(hf.index('Test Hugging Face history bridge'), hf.index('Checkout Hugging Face Search Space'))
        self.assertLess(hf.index('Verify independent Hugging Face quality baseline'), hf.index('Install Python dependencies'))
        self.assertLess(hf.index('Verify independent Hugging Face quality baseline'), hf.index('Install npm dependencies'))
        self.assertLess(hf.index('Verify independent Hugging Face quality baseline'), hf.index('Check source and exercise static gates'))
        before = hf.split('      - name: Verify independent Hugging Face quality baseline\n', 1)[0]
        allowed = {'Install non-browser CI tools', 'Test Hugging Face history bridge', 'Checkout Hugging Face Search Space'}
        self.assertEqual(set(re.findall(r'^      - name: (.+)$', before, re.M)), allowed)
        self.assertEqual(before.count('      - uses:'), 1)
        self.assertIn('      - uses: actions/checkout@v7\n', before)


class DependencyLayoutCiTests(unittest.TestCase):
    def test_static_and_audit_dependencies_keep_distinct_pinned_install_paths(self):
        root = Path(__file__).resolve().parents[2]
        self.assertEqual((root / "config/dependencies/static-check.txt").read_text().splitlines(), ["ruff==0.17.8", "PyYAML==6.0.5"])
        audit = (root / ".github/workflows/dependency-audit.yml").read_text()
        self.assertIn('"config/dependencies/**"', audit)
        self.assertIn('python -m pip install -r config/dependencies/audit.txt', audit)
        self.assertIn('python -m pip_audit -r requirements.txt --progress-spinner off', audit)
        workflow = (root / ".github/workflows/reader-refactor.yml").read_text()
        hf = workflow.split('  huggingface-search:\n', 1)[1]
        self.assertIn('working-directory: huggingface-search', hf)
        self.assertIn('-r requirements.txt -r config/dependencies/static-check.txt', hf)
        self.assertNotIn('requirements-static-check.txt', workflow)


class CrossSiteSearchContractsCiTests(unittest.TestCase):
    def test_paging_and_snapshot_contracts_run_against_each_checkout(self):
        workflow = (Path(__file__).resolve().parents[2] / '.github/workflows/reader-refactor.yml').read_text()
        github = workflow.split('  github-search:\n', 1)[1].split('  firefox-staged-pdf:\n', 1)[0]
        hf = workflow.split('  huggingface-search:\n', 1)[1]
        commands = (
            'node tests/support/test_search_test_projects.js',
            'node tests/search/paging/test_page_generation.js',
            'node tests/search/ui/test_search_interaction_state.js',
            'node tests/search/ui/test_snapshot_clone_geometry.js',
            'node tests/performance/test_snapshot_budget.js',
            'node tests/performance/test_next_page_latency.js',
        )
        for job, name, root in ((github, 'github-Search', '${{ github.workspace }}'),
                                (hf, 'huggingface-Search', '${{ github.workspace }}/huggingface-search')):
            step = job.split('      - name: Check ' + ('GitHub' if job == github else 'Hugging Face')
                             + ' search paging and snapshot contracts\n', 1)[1].split('      - name:', 1)[0]
            self.assertIn('SEARCH_TEST_PROJECT: ' + name, step)
            self.assertIn('SEARCH_TEST_ROOT: ' + root + '\n', step)
            for command in commands:
                self.assertEqual(step.count(command), 1)
            self.assertNotIn('continue-on-error:', step)
            self.assertNotIn('working-directory:', step)
        integration = hf.split('      - name: Run real backend and browser integration\n', 1)[1].split('      - name:', 1)[0]
        for required in ('working-directory: huggingface-search',
                         'python3 -B ../scripts/ci/run_unittest_suite.py',
                         '            tests.backend.test_real_integration\n',
                         'test_21_browser_query_posts_to_real_api_and_dom_matches_response',
                         'test_99_graceful_shutdown_has_no_resource_leak_warnings'):
            self.assertIn(required, integration)
        self.assertNotIn('continue-on-error:', integration)


class TestInventoryCiTests(unittest.TestCase):
    def test_inventory_checks_are_required_in_both_sites_and_pages(self):
        root = Path(__file__).resolve().parents[2]
        workflow = (root / '.github/workflows/reader-refactor.yml').read_text()
        pages = (root / '.github/workflows/static.yml').read_text()
        github = workflow.split('  github-search:\n', 1)[1].split('  firefox-staged-pdf:\n', 1)[0]
        hf = workflow.split('  huggingface-search:\n', 1)[1]
        pages_source = pages.split('  prepare:\n', 1)[1].split('  deploy:\n', 1)[0]
        self.assertIn('        run: bash scripts/ci/check_pages_source.sh\n', pages_source)
        self.assertNotIn('continue-on-error:', pages_source)
        preflight = (root / 'scripts/ci/check_pages_source.sh').read_text()
        for job, project, extra in ((github, 'github', ''),
                                    (hf, 'hf', ' --reader-workflow ../.github/workflows/reader-refactor.yml'),
                                    (preflight, 'github', '')):
            self.assertIn('tests.gates.test_package_resolution tests.gates.test_test_inventory', job)
            self.assertIn(f'python -B scripts/check_test_inventory.py --project {project}{extra}\n', job)
            self.assertNotIn('continue-on-error:', job)


class PagesSearchBenchmarkCiTests(unittest.TestCase):
    def test_offline_search_benchmark_is_a_required_pages_gate(self):
        root = Path(__file__).resolve().parents[2]
        workflow = (root / '.github/workflows/reader-refactor.yml').read_text()
        github = workflow.split('  github-search:\n', 1)[1].split('  firefox-staged-pdf:\n', 1)[0]
        step = ('      - name: Test offline Pages search benchmark\n'
                '        if: ' + shard_condition('search') + '\n'
                '        run: node --test tests/performance/test_benchmark_local_search.mjs\n')
        self.assertEqual(workflow.count(step), 1)
        self.assertIn(step, github)
        job_header = github.split('    steps:\n', 1)[0]
        benchmark_step = github.split('      - name: Test offline Pages search benchmark\n', 1)[1].split('      - name:', 1)[0]
        self.assertEqual(benchmark_step, '        if: ' + shard_condition('search') + '\n        run: node --test tests/performance/test_benchmark_local_search.mjs\n')
        assert_required_shard(self, github, 'Test offline Pages search benchmark', 'search')
        for option in ('if:', 'continue-on-error:'):
            self.assertNotIn(option, job_header)
        self.assertRegex(job_header, r'(?m)^    defaults:\n      run:\n        shell: bash\n    timeout-minutes:')


class AdditionalSuitesCiTests(unittest.TestCase):
    def test_previously_unrun_contracts_are_required(self):
        workflow = (Path(__file__).resolve().parents[2] / '.github/workflows/reader-refactor.yml').read_text()
        github = workflow.split('  github-search:\n', 1)[1].split('  firefox-staged-pdf:\n', 1)[0]
        hf = workflow.split('  huggingface-search:\n', 1)[1]
        timeout = github.split('      - name: Check Reader request timeout in Chromium\n', 1)[1].split('      - name:', 1)[0]
        for required in ('python3 -B scripts/ci/run_unittest_suite.py',
                         '            tests.reader.browser.test_reader_timeout\n',
                         'test_txt_timeout_before_headers_shows_failure', 'test_txt_timeout_after_headers_shows_failure',
                         'test_id_resolution_timeout_shows_failure'):
            self.assertIn(required, timeout)
        self.assertEqual(timeout.count('--require '), 3)
        worker = github.split('      - name: Check warmed Reader shell reuse\n', 1)[1].split('      - name:', 1)[0]
        offline = 'tests.service_worker.test_service_worker_integration.ServiceWorkerIntegrationTest.test_offline_cache_misses_reject_as_network_errors_and_cached_data_survives'
        self.assertEqual(worker.count(offline), 1)
        self.assertNotIn('continue-on-error:', worker)
        for command in ('node tests/reader/core/test_reader_store_channel.js',
                        'node tests/reader/transport/test_reader_preload.js',
                        'node tests/service_worker/test_service_worker.js'):
            self.assertEqual(hf.count(command + '\n'), 1)
        additional = hf.split('      - name: Run additional Hugging Face search and Reader regressions\n', 1)[1].split('      - name:', 1)[0]
        for required in ('working-directory: huggingface-search',
                         'tests.performance.test_folder_projection_performance',
                         'tests.performance.test_random_reader_performance',
                         'tests.reader.browser.test_reader_accessibility',
                         'tests.reader.browser.test_reader_ebook_flow',
                         'tests.reader.browser.test_reader_store_preservation',
                         'tests.search.browser.test_prefetch_pipeline',
                         'tests.search.browser.test_search_positions',
                         'tests.search.backend.test_wildcard_index_oracle',
                         'READER_STORE_TEST_BROWSER=firefox python3 -B ../scripts/ci/run_unittest_suite.py',
                         'test_chapter_xhtml_packaged_css_cascade',
                         'test_incompatible_upgrade_rolls_back_all_new_indexes_and_bookmark_store'):
            self.assertIn(required, additional)
        self.assertEqual(additional.count('python3 -B ../scripts/ci/run_unittest_suite.py'), 2)
        self.assertNotIn('result.testsRun', additional)
        self.assertNotIn('continue-on-error:', timeout)
        self.assertNotIn('continue-on-error:', additional)


class HfSearchProjectionCiTests(unittest.TestCase):
    def test_full_projection_contract_and_mutations_are_required(self):
        workflow = (Path(__file__).resolve().parents[2] / '.github/workflows/reader-refactor.yml').read_text()
        self.assertIn('tests.search.backend.test_search_projection_contract', workflow)
        self.assertIn('tests.search.backend.test_search_projection_mutation_contract', workflow)
        self.assertEqual(workflow.count('scripts/check_search_words_mutation.py --module search_projection'), 1)
        self.assertIn('python3 -B scripts/select_hf_history.py huggingface-search "$revision" >/dev/null', workflow)

    def test_retired_reader_archive_boundaries_are_removed_from_backend_coverage_gate(self):
        workflow = (Path(__file__).resolve().parents[2] / '.github/workflows/reader-refactor.yml').read_text()
        self.assertEqual(workflow.count('tests.reader.backend.test_reader_archive_hardening'), 0)
        self.assertIn('tests.reader.backend.test_reader_backend tests.reader.backend.test_reader_compression_safety', workflow)

    def test_reader_compression_safety_is_in_backend_coverage_gate(self):
        workflow = (Path(__file__).resolve().parents[2] / '.github/workflows/reader-refactor.yml').read_text()
        self.assertEqual(workflow.count('tests.reader.backend.test_reader_compression_safety'), 1)
        selection = re.search(r'backend_tests=\(\n(.*?)\n\s+\)', workflow, re.S)
        self.assertIsNotNone(selection)
        self.assertIn('tests.reader.backend.test_reader_compression_safety', selection.group(1))

    def test_mutation_gate_hardening_runs_with_quality_inventory(self):
        workflow = (Path(__file__).resolve().parents[2] / '.github/workflows/reader-refactor.yml').read_text()
        self.assertEqual(workflow.count('tests.gates.test_quality_inventory tests.gates.test_mutation_gate_hardening tests.gates.test_mutation_gate_main'), 1)

    def test_full_candidates_contract_and_mutations_are_required(self):
        workflow = (Path(__file__).resolve().parents[2] / '.github/workflows/reader-refactor.yml').read_text()
        self.assertEqual(workflow.count('tests.search.backend.test_search_candidates_contract'), 1)
        self.assertEqual(workflow.count('tests.search.backend.test_search_candidates_mutation_contract'), 1)
        self.assertEqual(workflow.count('scripts/check_search_words_mutation.py --module search_candidates'), 1)

    def test_reader_archive_contract_and_mutations_are_retired(self):
        workflow = (Path(__file__).resolve().parents[2] / '.github/workflows/reader-refactor.yml').read_text()
        start = workflow.index('backend_tests=(')
        end = workflow.index('coverage json', start)
        modules = workflow[start:end].replace(chr(92), ' ').split()
        for module in ('tests.reader.backend.test_reader_archive_contract',
                       'tests.reader.backend.test_reader_archive_mutation_contract'):
            self.assertEqual(modules.count(module), 0)
            self.assertEqual(workflow.count(module), 0)
        self.assertEqual(workflow.count('scripts/check_search_words_mutation.py --module reader_archive'), 0)

    def test_browse_mutation_gate_runs_once_without_optional_failure(self):
        workflow = (Path(__file__).resolve().parents[2] / '.github/workflows/reader-refactor.yml').read_text()
        job = workflow.split('  huggingface-search:\n', 1)[1]
        job = re.split(r'\n  [A-Za-z0-9_-]+:\s*\n', job, maxsplit=1)[0]
        quality = job.split('      - name: Check backend coverage and quality inventory\n', 1)[1]
        quality = quality.split('      - name:', 1)[0]
        command = '          python -B scripts/check_search_words_mutation.py --module search_browse'
        self.assertEqual(quality.splitlines().count(command), 1)
        self.assertEqual(workflow.splitlines().count(command), 1)
        self.assertNotIn('continue-on-error:', quality)
        self.assertNotIn(command + ' || true', quality)

    def test_full_bootstrap_contract_and_mutations_are_required(self):
        workflow = (Path(__file__).resolve().parents[2] / '.github/workflows/reader-refactor.yml').read_text()
        self.assertEqual(workflow.count('tests.search.backend.test_search_bootstrap_contract'), 1)
        self.assertEqual(workflow.count('tests.search.backend.test_search_bootstrap_mutation_contract'), 1)
        self.assertEqual(workflow.count('scripts/check_search_words_mutation.py --module search_bootstrap'), 1)

    def test_grouped_search_filters_contract_and_mutation_gate_are_required(self):
        workflow = (Path(__file__).resolve().parents[2] / '.github/workflows/reader-refactor.yml').read_text()
        self.assertEqual(workflow.count('tests.search.backend.test_search_filters_contract'), 1)
        self.assertEqual(workflow.count('scripts/check_search_words_mutation.py --module search_filters'), 1)

    def test_grouped_search_order_cache_runs_in_backend_coverage(self):
        workflow = (Path(__file__).resolve().parents[2] / '.github/workflows/reader-refactor.yml').read_text()
        selection = re.search(r'backend_tests=\(\n(.*?)\n\s+\)', workflow, re.S)
        self.assertIsNotNone(selection)
        self.assertEqual(selection.group(1).split().count('tests.search.backend.test_search_order_cache'), 1)
        self.assertNotIn('tests.test_search_order_cache', selection.group(1).split())

    def test_grouped_folder_tree_contracts_and_mutation_gate_are_required(self):
        workflow = (Path(__file__).resolve().parents[2] / '.github/workflows/reader-refactor.yml').read_text()
        selection = re.search(r'backend_tests=\(\n(.*?)\n\s+\)', workflow, re.S)
        self.assertIsNotNone(selection)
        for module in ('tests.search.backend.test_folder_tree_contract',
                       'tests.search.backend.test_folder_tree_mutation_contract'):
            self.assertEqual(selection.group(1).split().count(module), 1)
        self.assertEqual(workflow.count('scripts/check_search_words_mutation.py --module folder_tree'), 1)

    def test_grouped_search_behaviors_are_in_backend_coverage(self):
        workflow = (Path(__file__).resolve().parents[2] / '.github/workflows/reader-refactor.yml').read_text()
        selection = re.search(r'backend_tests=\(\n(.*?)\n\s+\)', workflow, re.S)
        self.assertIsNotNone(selection)
        modules = selection.group(1).split()
        for module in ('tests.search.backend.test_search_behavior', 'tests.search.backend.test_search'):
            self.assertEqual(modules.count(module), 1)
        for old in ('tests.test_search_behavior', 'tests.test_search'):
            self.assertNotIn(old, modules)

    def test_grouped_search_execution_runs_in_coverage_and_responsiveness(self):
        workflow = (Path(__file__).resolve().parents[2] / '.github/workflows/reader-refactor.yml').read_text()
        selection = re.search(r'backend_tests=\(\n(.*?)\n\s+\)', workflow, re.S)
        self.assertIsNotNone(selection)
        module = 'tests.search.backend.test_search_execution'
        self.assertEqual(selection.group(1).split().count(module), 1)
        responsiveness = [line for line in workflow.splitlines() if line.strip().startswith('run: timeout 120s ')]
        self.assertEqual(len(responsiveness), 1)
        self.assertEqual(responsiveness[0].split().count(module), 1)
        self.assertEqual(workflow.count('scripts/check_search_words_mutation.py --module search_execution'), 1)
        self.assertNotIn('tests.test_search_execution', workflow)

    def test_grouped_search_words_and_matching_gates_are_required(self):
        workflow = (Path(__file__).resolve().parents[2] / '.github/workflows/reader-refactor.yml').read_text()
        selection = re.search(r'backend_tests=\(\n(.*?)\n\s+\)', workflow, re.S)
        self.assertIsNotNone(selection)
        self.assertEqual(selection.group(1).split().count('tests.search.backend.test_search_words_contract'), 1)
        self.assertNotIn('tests.test_search_words_contract', selection.group(1).split())
        self.assertEqual(workflow.splitlines().count('          python -B scripts/check_search_words_mutation.py'), 1)
        self.assertEqual(workflow.count('scripts/check_search_words_mutation.py --module search_matching'), 1)

    def test_grouped_backend_cache_contracts_and_mutation_gate_are_required(self):
        workflow = (Path(__file__).resolve().parents[2] / '.github/workflows/reader-refactor.yml').read_text()
        selection = re.search(r'backend_tests=\(\n(.*?)\n\s+\)', workflow, re.S)
        self.assertIsNotNone(selection)
        for module in ('tests.search.backend.test_cache_and_malformed',
                       'tests.search.backend.test_cache_core_contract'):
            self.assertEqual(selection.group(1).split().count(module), 1)
        self.assertEqual(workflow.count('scripts/check_search_words_mutation.py --module cache_core'), 1)

    def test_grouped_record_metadata_contract_and_mutation_gate_are_required(self):
        workflow = (Path(__file__).resolve().parents[2] / '.github/workflows/reader-refactor.yml').read_text()
        selection = re.search(r'backend_tests=\(\n(.*?)\n\s+\)', workflow, re.S)
        self.assertIsNotNone(selection)
        self.assertEqual(selection.group(1).split().count('tests.search.backend.test_record_metadata_contract'), 1)
        self.assertEqual(workflow.count('scripts/check_search_words_mutation.py --module record_metadata'), 1)

    def test_grouped_native_index_contract_and_mutation_gate_are_required(self):
        workflow = (Path(__file__).resolve().parents[2] / '.github/workflows/reader-refactor.yml').read_text()
        selection = re.search(r'backend_tests=\(\n(.*?)\n\s+\)', workflow, re.S)
        self.assertIsNotNone(selection)
        self.assertEqual(selection.group(1).split().count('tests.search.backend.test_native_search_indexes'), 1)
        self.assertEqual(selection.group(1).split().count('tests.performance.test_exact_search_performance'), 1)
        self.assertEqual(workflow.count('scripts/check_search_words_mutation.py --module search_indexes'), 1)

    def test_grouped_reader_index_contracts_retain_all_gates(self):
        workflow = (Path(__file__).resolve().parents[2] / '.github/workflows/reader-refactor.yml').read_text()
        selection = re.search(r'backend_tests=\(\n(.*?)\n\s+\)', workflow, re.S)
        self.assertIsNotNone(selection)
        for module in ('tests.reader.backend.test_reader_index_contract', 'tests.reader.backend.test_reader_index_warming'):
            self.assertEqual(selection.group(1).split().count(module), 1)
        responsiveness = [line for line in workflow.splitlines() if line.strip().startswith('run: timeout 120s ')]
        self.assertEqual(len(responsiveness), 1)
        self.assertEqual(responsiveness[0].split().count('tests.reader.backend.test_reader_index_warming'), 1)
        self.assertEqual(workflow.count('scripts/check_search_words_mutation.py --module reader_index'), 1)

    def test_grouped_reader_identity_contract_and_mutation_gate_are_required(self):
        workflow = (Path(__file__).resolve().parents[2] / '.github/workflows/reader-refactor.yml').read_text()
        selection = re.search(r'backend_tests=\(\n(.*?)\n\s+\)', workflow, re.S)
        self.assertIsNotNone(selection)
        self.assertEqual(selection.group(1).split().count('tests.reader.backend.test_reader_identity_contract'), 1)
        self.assertEqual(workflow.count('scripts/check_search_words_mutation.py --module reader_identity'), 1)

    def test_grouped_proxy_contracts_retain_all_gates(self):
        workflow = (Path(__file__).resolve().parents[2] / '.github/workflows/reader-refactor.yml').read_text()
        selection = re.search(r'backend_tests=\(\n(.*?)\n\s+\)', workflow, re.S)
        self.assertIsNotNone(selection)
        modules = ('tests.proxy.test_proxy_ownership', 'tests.proxy.test_proxy_streams_contract')
        responsiveness = [line for line in workflow.splitlines() if line.strip().startswith('run: timeout 120s ')]
        self.assertEqual(len(responsiveness), 1)
        for module in modules:
            self.assertEqual(selection.group(1).split().count(module), 1)
            self.assertEqual(responsiveness[0].split().count(module), 1)
        self.assertEqual(workflow.count('scripts/check_search_words_mutation.py --module proxy_streams'), 1)

    def test_grouped_data_format_contracts_and_mutation_gate_are_required(self):
        workflow = (Path(__file__).resolve().parents[2] / '.github/workflows/reader-refactor.yml').read_text()
        selection = re.search(r'backend_tests=\(\n(.*?)\n\s+\)', workflow, re.S)
        self.assertIsNotNone(selection)
        for module in ('tests.data.test_data_decoding', 'tests.data.test_data_formats_contract'):
            self.assertEqual(selection.group(1).split().count(module), 1)
        self.assertEqual(workflow.count('scripts/check_search_words_mutation.py --module data_formats'), 1)

    def test_both_sites_run_grouped_frontend_search_gates(self):
        workflow = (Path(__file__).resolve().parents[2] / '.github/workflows/reader-refactor.yml').read_text()
        for gate in ('check_search_file_types_coverage.mjs', 'check_search_response_cache_coverage.mjs',
                     'check_search_response_validation_coverage.mjs', 'check_search_result_identity_coverage.mjs',
                     'check_search_folder_selection_coverage.mjs', 'check_search_height_index_coverage.mjs',
                     'check_search_stable_stringify_coverage.mjs', 'check_search_view_key_coverage.mjs',
                     'check_search_recovery_coverage.mjs', 'check_search_window_page_coverage.mjs',
                     'check_sidebar_markup_coverage.mjs',
                     'check_search_filter_equality_baseline.mjs', 'check_search_folder_merge_baseline.mjs',
                     'check_search_readability_baseline.mjs'):
            self.assertEqual(workflow.count(f'node scripts/search/{gate}'), 2)
            self.assertNotIn(f'node scripts/{gate}', workflow)

    def test_both_sites_run_original_extension_behavior_contracts(self):
        workflow = (Path(__file__).resolve().parents[2] / '.github/workflows/reader-refactor.yml').read_text()
        gate = 'node --test tests/search/baselines/test_search_extension_inventory_baseline.mjs tests/search/baselines/test_search_extension_filter_baseline.mjs'
        self.assertEqual(workflow.count(gate), 2)
        self.assertEqual(workflow.count('node scripts/search/check_search_file_types_coverage.mjs'), 2)

    def test_pages_runs_search_position_and_prefetch_regressions(self):
        workflow = (Path(__file__).resolve().parents[2] / '.github/workflows/reader-refactor.yml').read_text()
        gate = 'python3 -B -m unittest -v tests.search.browser.test_prefetch_pipeline tests.search.browser.test_search_positions'
        self.assertEqual(workflow.count(gate), 1)

    def test_pages_runs_initial_payload_route_regressions_in_both_browsers(self):
        workflow = (Path(__file__).resolve().parents[2] / '.github/workflows/reader-refactor.yml').read_text()
        for browser in ('chromium', 'firefox'):
            self.assertEqual(workflow.count(f'SIDEBAR_PAYLOAD_TEST_BROWSER={browser} '
                                            'python3 -B scripts/check_sidebar_payload_regressions.py'), 1)

    def test_initial_payload_gate_rejects_failures_skips_and_incomplete_runs(self):
        self.assertEqual(len(TEST_NAMES), 21)
        self.assertEqual(len(set(TEST_NAMES)), 21)
        self.assertEqual(sum('.SidebarInitialPayloadRouteRaceTests.' in name for name in TEST_NAMES), 7)
        self.assertEqual(sum('.InitialIntentReaderRouteTests.' in name for name in TEST_NAMES), 14)
        for name in ('test_deferred_response_retains_acquisition_age',
                     'test_newer_response_eviction_does_not_resurrect_initial',
                     'test_initial_payload_cannot_overwrite_newer_response',
                     'test_initial_payload_fixed_ttl_boundary_and_request_counts'):
            self.assertTrue(any(test.endswith('.' + name) for test in TEST_NAMES))
        result = Mock(testsRun=len(TEST_NAMES), skipped=[], expectedFailures=[], unexpectedSuccesses=[])
        result.wasSuccessful.return_value = True
        self.assertTrue(passed(result))
        result.testsRun = 7
        self.assertFalse(passed(result))
        result.testsRun = len(TEST_NAMES) + 1
        self.assertFalse(passed(result))
        result.testsRun = len(TEST_NAMES)
        result.testsRun -= 1
        self.assertFalse(passed(result))
        result.testsRun += 1
        result.skipped = [(None, 'browser unavailable')]
        self.assertFalse(passed(result))
        result.skipped = []
        result.expectedFailures = [(None, 'expected failure')]
        self.assertFalse(passed(result))
        result.expectedFailures = []
        result.unexpectedSuccesses = [None]
        self.assertFalse(passed(result))
        result.unexpectedSuccesses = []
        result.wasSuccessful.return_value = False
        self.assertFalse(passed(result))

    def test_both_sites_run_search_response_validation_contract(self):
        workflow = (Path(__file__).resolve().parents[2] / '.github/workflows/reader-refactor.yml').read_text()
        self.assertEqual(workflow.count('node --test tests/search/baselines/test_search_response_validation_baseline.mjs'), 2)
        self.assertEqual(workflow.count('node scripts/search/check_search_response_validation_coverage.mjs'), 2)

    def test_both_sites_run_original_search_stable_id_contract(self):
        workflow = (Path(__file__).resolve().parents[2] / '.github/workflows/reader-refactor.yml').read_text()
        self.assertEqual(workflow.count('node --test tests/search/baselines/test_search_stable_id_baseline.mjs'), 2)
        self.assertEqual(workflow.count('node scripts/search/check_search_result_identity_coverage.mjs'), 2)

    def test_both_sites_run_original_folder_selection_contract(self):
        workflow = (Path(__file__).resolve().parents[2] / '.github/workflows/reader-refactor.yml').read_text()
        self.assertEqual(workflow.count('node --test tests/search/baselines/test_search_folder_selection_baseline.mjs'), 2)
        self.assertEqual(workflow.count('node scripts/search/check_search_folder_selection_coverage.mjs'), 2)

    def test_both_sites_run_original_filter_equality_contract(self):
        workflow = (Path(__file__).resolve().parents[2] / '.github/workflows/reader-refactor.yml').read_text()
        self.assertEqual(workflow.count('node scripts/search/check_search_filter_equality_baseline.mjs'), 2)

    def test_both_sites_run_original_folder_merge_contract(self):
        workflow = (Path(__file__).resolve().parents[2] / '.github/workflows/reader-refactor.yml').read_text()
        self.assertEqual(workflow.count('node scripts/search/check_search_folder_merge_baseline.mjs'), 2)

    def test_both_sites_run_original_readability_contract(self):
        workflow = (Path(__file__).resolve().parents[2] / '.github/workflows/reader-refactor.yml').read_text()
        self.assertEqual(workflow.count('node scripts/search/check_search_readability_baseline.mjs'), 2)

    def test_both_sites_run_grouped_adapter_coverage(self):
        workflow = (Path(__file__).resolve().parents[2] / '.github/workflows/reader-refactor.yml').read_text()
        self.assertEqual(workflow.count('node scripts/reader/check_adapter_coverage.mjs'), 2)
        self.assertNotIn('node scripts/check_adapter_coverage.mjs', workflow)

    def test_both_sites_run_reader_image_loader_coverage(self):
        workflow = (Path(__file__).resolve().parents[2] / '.github/workflows/reader-refactor.yml').read_text()
        self.assertEqual(workflow.count('node scripts/reader/check_reader_image_loader_coverage.mjs'), 2)
        self.assertEqual(workflow.count('node tests/reader/images/test_reader_image_loader.mjs'), 2)
        self.assertEqual(workflow.count('node tests/reader/images/test_reader_image_memory.mjs'), 2)
        self.assertNotIn('node scripts/check_reader_image_loader_coverage.mjs', workflow)

    def test_both_sites_run_reader_lifecycle_coverage(self):
        workflow = (Path(__file__).resolve().parents[2] / '.github/workflows/reader-refactor.yml').read_text()
        self.assertEqual(workflow.count('node scripts/reader/check_reader_lifecycle_coverage.mjs'), 2)

    def test_both_sites_run_reader_media_coverage(self):
        workflow = (Path(__file__).resolve().parents[2] / '.github/workflows/reader-refactor.yml').read_text()
        self.assertEqual(workflow.count('node scripts/reader/check_reader_media_coverage.mjs'), 2)

    def test_both_sites_run_reader_text_coverage(self):
        workflow = (Path(__file__).resolve().parents[2] / '.github/workflows/reader-refactor.yml').read_text()
        self.assertEqual(workflow.count('node scripts/reader/check_reader_text_coverage.mjs'), 2)

    def test_both_sites_run_grouped_reader_transport_gates(self):
        workflow = (Path(__file__).resolve().parents[2] / '.github/workflows/reader-refactor.yml').read_text()
        for gate in ('check_request_manager_coverage.mjs', 'check_document_loader_coverage.mjs'):
            self.assertEqual(workflow.count(f'node scripts/reader/{gate}'), 2)
            self.assertNotIn(f'node scripts/{gate}', workflow)

    def test_both_sites_run_grouped_pdf_network_gates(self):
        workflow = (Path(__file__).resolve().parents[2] / '.github/workflows/reader-refactor.yml').read_text()
        for gate in ('check_pdf_network_coverage.mjs', 'check_pdf_network_mutations.mjs'):
            self.assertEqual(workflow.count(f'node scripts/reader/{gate}'), 2)
            self.assertNotIn(f'node scripts/{gate}', workflow)
        self.assertEqual(workflow.count('node --test tests/reader/pdf-network/test_pdf_range_cache_release.mjs'), 2)

    def test_both_sites_run_grouped_chapter_search_and_css_contracts(self):
        workflow = (Path(__file__).resolve().parents[2] / '.github/workflows/reader-refactor.yml').read_text()
        for contract in ('chapter-search/test_reader_chapter_search.mjs', 'security/test_reader_css_sanitizer.mjs'):
            self.assertEqual(workflow.count(f'node tests/reader/{contract}'), 2)
        self.assertEqual(workflow.count('node scripts/reader/check_chapter_search_core_coverage.mjs'), 2)
        self.assertEqual(workflow.count('node scripts/reader/check_chapter_search_proxy_coverage.mjs'), 2)
        self.assertEqual(workflow.count('node scripts/reader/check_chapter_search_index_coverage.mjs'), 2)
        self.assertEqual(workflow.count('node scripts/reader/check_chapter_search_worker_coverage.mjs'), 2)
        self.assertNotIn('node tests/test_reader_chapter_search.mjs', workflow)
        self.assertNotIn('node tests/test_reader_css_sanitizer.mjs', workflow)

    def test_both_sites_run_grouped_reader_core_gate(self):
        workflow = (Path(__file__).resolve().parents[2] / '.github/workflows/reader-refactor.yml').read_text()
        self.assertEqual(workflow.count('node scripts/reader/check_reader_core_coverage.mjs'), 2)
        self.assertNotIn('node scripts/check_reader_core_coverage.mjs', workflow)

    def test_both_sites_run_reader_v3_gates(self):
        workflow = (Path(__file__).resolve().parents[2] / '.github/workflows/reader-refactor.yml').read_text()
        gates = ('          node scripts/reader/check_reader_v3_coverage.mjs\n'
                 '          node scripts/reader/check_reader_v3_mutations.mjs\n'
                 '          python3 -B tests/reader/pdf-v3/test_reader_v3_browser.py --browser chromium\n'
                 '          python3 -B tests/reader/pdf-v3/test_reader_v3_browser.py --browser firefox\n')
        step = '      - name: Reader v3 gates\n        if: ' + shard_condition('core') + '\n{}        run: |\n' + gates

        def registered(text):
            self.assertNotIn('\n  defaults:', text)
            github = text.split('  github-search:\n', 1)[1].split('  firefox-staged-pdf:\n', 1)[0]
            hf = text.split('  huggingface-search:\n', 1)[1]
            self.assertEqual(text.count('      - name: Reader v3 gates\n'), 2)
            for job, directory in ((github, ''), (hf, '        working-directory: huggingface-search\n')):
                header = job.split('    steps:\n', 1)[0]
                self.assertRegex(header, r'(?m)^    defaults:\n      run:\n        shell: bash\n    timeout-minutes:')
                self.assertNotIn('\n    if:', header)
                self.assertNotIn('\n    continue-on-error:', job)
                assert_required_shard(self, job, 'Reader v3 gates', 'core')
                expected = step.replace('{}', directory)
                self.assertEqual(job.count(expected), 1)
                after = job.split(expected, 1)[1]
                self.assertTrue(after.startswith('      - name: '))
                for command in gates.strip().splitlines():
                    self.assertEqual(job.count(command.strip()), 1)

        registered(workflow)
        mutations = [
            workflow.replace('          node scripts/reader/check_reader_v3_coverage.mjs\n',
                             '          # node scripts/reader/check_reader_v3_coverage.mjs\n', 1),
            workflow.replace('          python3 -B tests/reader/pdf-v3/test_reader_v3_browser.py --browser firefox\n',
                             '          # python3 -B tests/reader/pdf-v3/test_reader_v3_browser.py --browser firefox\n', 1),
            workflow.replace('      - name: Reader v3 gates\n',
                             '      - name: Reader v3 gates\n        if: false\n', 1),
            workflow.replace('      - name: Reader v3 gates\n',
                             '      - name: Reader v3 gates\n        continue-on-error: true\n', 1),
            workflow.replace('      - name: Reader v3 gates\n        if: ' + shard_condition('core') + '\n        working-directory: huggingface-search\n',
                             '      - name: Reader v3 gates\n        if: ' + shard_condition('core') + '\n        working-directory: .\n', 1),
        ]
        for changed in mutations:
            with self.subTest(changed=changed[:100]):
                self.assertNotEqual(changed, workflow)
                with self.assertRaises((AssertionError, IndexError)):
                    registered(changed)

    def test_both_sites_run_pdf_book_client_coverage(self):
        workflow = (Path(__file__).resolve().parents[2] / '.github/workflows/reader-refactor.yml').read_text()
        self.assertEqual(workflow.count('node scripts/reader/check_pdf_book_client_coverage.mjs'), 2)
        self.assertEqual(workflow.count('node scripts/reader/check_pdf_book_url_coverage.mjs'), 2)
        self.assertEqual(workflow.count('node scripts/reader/check_pdf_search_stream_coverage.mjs'), 2)
        self.assertEqual(workflow.count('node scripts/reader/check_pdf_partition_shape_coverage.mjs'), 2)
        self.assertEqual(workflow.count('node scripts/reader/check_pdf_partition_config_coverage.mjs'), 2)
        self.assertEqual(workflow.count('node scripts/reader/check_pdf_partition_policy_coverage.mjs'), 2)
        self.assertEqual(workflow.count('node scripts/reader/check_pdf_partition_page_coverage.mjs'), 2)
        self.assertEqual(workflow.count('node scripts/reader/check_pdf_partition_requests_coverage.mjs'), 2)
        self.assertEqual(workflow.count('node scripts/reader/check_pdf_book_compact_coverage.mjs'), 2)
        self.assertEqual(workflow.count('node scripts/reader/check_pdf_search_decode_coverage.mjs'), 2)
        self.assertEqual(workflow.count('node scripts/reader/check_pdf_book_validate_coverage.mjs'), 2)
        self.assertEqual(workflow.count('tests.service_worker.test_service_worker_integration.ServiceWorkerIntegrationTest.test_warmed_reader_offline_loads_legacy_validation_dependency'), 1)
        github = workflow.split('  github-search:\n', 1)[1].split('  firefox-staged-pdf:\n', 1)[0]
        hf = workflow.split('  huggingface-search:\n', 1)[1]
        gate = '          node scripts/reader/check_pdf_prefetch_contracts.mjs'
        for job in (github, hf):
            self.assertEqual(job.splitlines().count(gate), 1)
            step = job[:job.index(gate)].rsplit('      - name:', 1)[1]
            self.assertEqual(re.findall(r'^        if: (.+)$', step, re.M), [shard_condition('core')])
            assert_required_shard(self, job, 'Run chapter-search unit tests', 'core')
            self.assertNotIn('continue-on-error:', step)
        self.assertNotIn('node scripts/check_pdf_book_client_coverage.mjs', workflow)
        for gate in ('check_pdf_text_store_coverage.mjs', 'check_pdf_text_store_mutations.mjs'):
            self.assertEqual(workflow.count(f'node scripts/reader/{gate}'), 2)
        store_browser = 'python3 -B tests/reader/pdf-search/test_pdf_text_store_browser.py'
        self.assertEqual(workflow.count('\n          ' + store_browser), 2)
        self.assertEqual(workflow.count('PDF_TEXT_STORE_TEST_BROWSER=firefox ' + store_browser), 2)
        for test in ('test_reader_ocr_transport.mjs', 'test_reader_book_text.mjs'):
            self.assertEqual(workflow.count(f'node tests/reader/pdf-search/{test}'), 2)
        self.assertEqual(workflow.count('node --test tests/reader/pdf-search/test_pdf_book_worker.mjs'), 2)
        browser_gate = 'python3 -B tests/reader/pdf-search/test_pdf_book_worker_browser.py'
        self.assertEqual(workflow.count('\n          ' + browser_gate), 2)
        self.assertEqual(workflow.count('PDF_WORKER_TEST_BROWSER=firefox ' + browser_gate), 2)
        self.assertNotIn('node tests/test_reader_ocr_transport.mjs', workflow)
        self.assertNotIn('node tests/test_reader_book_text.mjs', workflow)

    def test_both_sites_run_response_cache_gate_and_pages_legacy_test(self):
        workflow = (Path(__file__).resolve().parents[2] / '.github/workflows/reader-refactor.yml').read_text()
        self.assertEqual(workflow.count('node scripts/search/check_search_response_cache_coverage.mjs'), 2)
        self.assertEqual(workflow.count('node tests/search/response-cache/test_response_cache.js'), 1)
        self.assertNotIn('node tests/test_response_cache.js', workflow)

    def test_both_sites_run_grouped_search_presentation_gates(self):
        workflow = (Path(__file__).resolve().parents[2] / '.github/workflows/reader-refactor.yml').read_text()
        for gate in ('check_search_highlight_coverage.mjs', 'check_search_size_coverage.mjs'):
            self.assertEqual(workflow.count(f'node scripts/search/{gate}'), 2)
            self.assertNotIn(f'node scripts/{gate}', workflow)

    def test_both_sites_run_grouped_record_path_and_search_build_tests(self):
        workflow = (Path(__file__).resolve().parents[2] / '.github/workflows/reader-refactor.yml').read_text()
        self.assertEqual(workflow.count('node scripts/search/check_search_record_path_coverage.mjs'), 2)
        self.assertEqual(workflow.count('node tests/search/build/test_search_record_path_build.mjs'), 2)
        self.assertNotIn('node scripts/check_search_record_path_coverage.mjs', workflow)
        self.assertNotIn('node tests/test_search_record_path_build.mjs', workflow)

    def test_both_sites_run_dom_search_browser_contracts(self):
        workflow = (Path(__file__).resolve().parents[2] / '.github/workflows/reader-refactor.yml').read_text()
        self.assertEqual(workflow.count('python3 -B -m unittest -v tests.gates.test_reader_dom_search_gate'), 2)
        self.assertEqual(workflow.count('python3 -B scripts/reader/check_reader_dom_search_contracts.py'), 2)
        # Require the skip-rejecting runner on both sites, not merely an
        # invocation that can go green without launching a browser.
        for script in ('scripts/ci/run_unittest_suite.py', '../scripts/ci/run_unittest_suite.py'):
            self.assertEqual(workflow.count(f'          python3 -B {script} tests.reader.browser.test_reader_refactor\n'), 1)

    def test_both_sites_run_all_djvu_scripts_and_named_contract_gate(self):
        workflow = (Path(__file__).resolve().parents[2] / '.github/workflows/reader-refactor.yml').read_text()
        for name in ('only', 'png', 'range', 'range_fallback', 'scheduler', 'source_integrity', 'worker'):
            self.assertEqual(workflow.count(f'node tests/reader/djvu/test_reader_djvu_{name}.mjs'), 2, name)
        self.assertEqual(workflow.count('node scripts/reader/check_reader_djvu_contracts.mjs'), 2)

    def test_both_sites_run_reader_navigation_baseline_contracts(self):
        workflow = (Path(__file__).resolve().parents[2] / '.github/workflows/reader-refactor.yml').read_text()
        self.assertEqual(workflow.count('node scripts/search/check_reader_navigation_baseline.mjs'), 2)
        self.assertNotIn('node scripts/check_reader_navigation_baseline.mjs', workflow)

    def test_both_sites_test_shared_tap_contract_validator(self):
        workflow = (Path(__file__).resolve().parents[2] / '.github/workflows/reader-refactor.yml').read_text()
        self.assertEqual(workflow.count('node --test tests/gates/test_tap_contracts.mjs'), 2)

    def test_both_sites_run_download_controller_coverage(self):
        workflow = (Path(__file__).resolve().parents[2] / '.github/workflows/reader-refactor.yml').read_text()
        self.assertEqual(workflow.count('node scripts/search/check_download_controller_coverage.mjs'), 2)
        self.assertNotIn('node scripts/check_download_controller_coverage.mjs', workflow)


class HfQualityBaselineTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.lock = {"repository": "VoiceOfML/Search", "revision": "a" * 40, "files": {}}
        for name in REQUIRED:
            payload = (name + "\n").encode()
            (self.root / name).write_bytes(payload)
            self.lock["files"][name] = hashlib.sha256(payload).hexdigest()

    def test_exact_pinned_bytes_pass_and_changed_bytes_fail(self):
        self.assertEqual(validate_baselines(self.root, self.lock), [])
        (self.root / "backend-coverage-debt.json").write_text("different\n")
        self.assertIn("missing or altered baseline file: backend-coverage-debt.json",
                      validate_baselines(self.root, self.lock))

    def test_missing_file_and_invalid_lock_fail(self):
        (self.root / "strict-inventory-debt.json").unlink()
        self.assertIn("missing or altered baseline file: strict-inventory-debt.json",
                      validate_baselines(self.root, self.lock))
        self.lock["repository"] = "other"
        self.lock["revision"] = "main"
        self.lock["files"]["backend-coverage-debt.json"] = "abc"
        errors = validate_baselines(self.root, self.lock)
        self.assertIn("incorrect Hugging Face baseline repository", errors)
        self.assertIn("baseline revision must be a full commit SHA", errors)
        self.assertIn("invalid baseline SHA-256: backend-coverage-debt.json", errors)

    def test_incomplete_or_extra_file_inventory_fails(self):
        del self.lock["files"]["strict-inventory-debt.json"]
        self.assertIn("baseline must list exactly the coverage and strict inventories",
                      validate_baselines(self.root, self.lock))
        self.lock["files"]["extra.json"] = "b" * 64
        self.assertIn("baseline must list exactly the coverage and strict inventories",
                      validate_baselines(self.root, self.lock))


if __name__ == "__main__":
    unittest.main()
