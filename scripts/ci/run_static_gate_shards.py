#!/usr/bin/env python3
"""Optional fail-closed parallel runner for the static unittest gate."""
import argparse
import importlib
import json
import os
import pathlib
import signal
import subprocess
import sys
import tempfile
import time
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
MANIFEST_DIR = pathlib.Path('tests/gates')
TARGET = 'tests.gates.test_static_checks'

# Direct script execution puts scripts/ci, not the checkout root, first on
# sys.path. Keep the checked-out test package ahead of installed distributions.
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))


def frozen_ids(module_name, groups):
    if not isinstance(groups, list) or not (1 <= len(groups) <= 32) or any(not isinstance(g, list) or not g for g in groups):
        raise ValueError('expected nonempty ID lists')
    frozen = [x for group in groups for x in group]
    if any(not isinstance(x, str) or not x.startswith(module_name + '.') for x in frozen) or len(set(frozen)) != len(frozen):
        raise ValueError('invalid or duplicate IDs')
    return frozen


def suite_cases(item):
    if type(item) is unittest.TestSuite:
        for child in item:
            yield from suite_cases(child)
    else:
        yield item


def loaded_case_class(loader, module, frozen):
    suite = loader.loadTestsFromModule(module)
    if loader.errors:
        raise ValueError(str(loader.errors))
    ids, classes = [], set()
    for case in suite_cases(suite):
        if isinstance(case, unittest.TestSuite) or not isinstance(case, unittest.TestCase):
            raise ValueError('unsupported suite or case')
        classes.add(type(case))
        ids.append(case.id())
    if len(classes) != 1 or len(ids) != len(set(ids)) or set(ids) != set(frozen):
        raise ValueError('case class or ID mismatch')
    return next(iter(classes))


def validate(module_name, groups):
    """Validate before starting workers; also usable by isolated fixture tests."""
    frozen = frozen_ids(module_name, groups)
    module = importlib.import_module(module_name)
    if any(hasattr(module, n) for n in ('load_tests', 'setUpModule', 'tearDownModule')):
        raise ValueError('module hooks unsupported')
    loader = unittest.TestLoader()
    cls = loaded_case_class(loader, module, frozen)
    validate_case_class(cls, module_name)
    validate_names(loader, frozen, cls)


def validate_case_class(cls, module_name):
    if cls.__module__ != module_name:
        raise ValueError('foreign case class')
    # Check all custom bases, including mixins after TestCase in the MRO.
    hooks = ('__init__', 'run', '__call__', 'id', 'setUpClass', 'tearDownClass',
             'doClassCleanups', 'addClassCleanup', 'countTestCases', 'debug', 'defaultTestResult',
             '_callTestMethod', '_callSetUp', '_callTearDown', '_callCleanup', 'doCleanups')
    for base in cls.__mro__:
        if base is unittest.TestCase or base is object:
            continue
        if any(n in base.__dict__ for n in hooks):
            raise ValueError('custom case or class hook unsupported')


def validate_names(loader, frozen, cls):
    # Validate each fully qualified name using the same loader used by workers.
    for name in frozen:
        loaded = loader.loadTestsFromName(name)
        found = []
        for case in suite_cases(loaded):
            if type(case) is not cls:
                raise ValueError('name resolves to unsupported object')
            found.append(case.id())
        if found != [name] or loader.errors:
            raise ValueError('name does not resolve uniquely: ' + name)


class RecordingResult(unittest.TextTestResult):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.started = []
        self.stopped = []

    def startTest(self, test):
        super().startTest(test)
        self.started.append(test.id())

    def stopTest(self, test):
        self.stopped.append(test.id())
        super().stopTest(test)


def worker(module, groups, index, result_path):
    validate(module, groups)
    loader = unittest.TestLoader()
    suite = unittest.TestSuite(loader.loadTestsFromName(name) for name in groups[index])
    result = unittest.TextTestRunner(verbosity=2, resultclass=RecordingResult).run(suite)
    data = dict(started=result.started, stopped=result.stopped,
                wasSuccessful=result.wasSuccessful(),
                skips=[{'id': getattr(test, 'test_case', test).id(),
                        'kind': 'subtest' if hasattr(test, 'test_case') else 'case',
                        'reason': reason} for test, reason in result.skipped],
                failures=len(result.failures), errors=len(result.errors),
                expectedFailures=len(result.expectedFailures),
                unexpectedSuccess=len(result.unexpectedSuccesses))
    pathlib.Path(result_path).write_text(json.dumps(data))
    return 0 if result.wasSuccessful() else 1


def check_result(path, group, allowed_skips):
    data = json.loads(pathlib.Path(path).read_text())
    if not isinstance(data, dict):
        raise ValueError('invalid result')
    for key in ('started', 'stopped'):
        ids = data.get(key)
        if not isinstance(ids, list) or any(not isinstance(x, str) for x in ids) or sorted(ids) != sorted(group):
            raise ValueError('invalid ' + key)
    check_skips(data.get('skips'), group, allowed_skips)
    for key in ('failures', 'errors', 'expectedFailures', 'unexpectedSuccess'):
        if type(data.get(key)) is not int or data[key] != 0:
            raise ValueError('invalid ' + key)
    if data.get('wasSuccessful') is not True:
        raise ValueError('unsuccessful result')


def check_skips(skips, group, allowed_skips):
    if not isinstance(skips, list):
        raise ValueError('invalid skips')
    seen = set()
    for skip in skips:
        if (not isinstance(skip, dict) or set(skip) != {'id', 'kind', 'reason'}
                or not isinstance(skip['id'], str) or skip['id'] in seen
                or skip['id'] not in group or skip['kind'] != 'case'
                or skip['id'] not in allowed_skips
                or skip['reason'] != allowed_skips[skip['id']]):
            raise ValueError('invalid skips')
        seen.add(skip['id'])


def launch_shard(tmp, groups, index):
    out = open(pathlib.Path(tmp) / f'{index}.out', 'w+')
    try:
        err = open(pathlib.Path(tmp) / f'{index}.err', 'w+')
    except BaseException:
        out.close()
        raise
    result_path = str(pathlib.Path(tmp) / f'{index}.json')
    try:
        module = groups[index][0].rsplit('.', 2)[0]
        process = subprocess.Popen([sys.executable, '-B', str(ROOT / 'scripts/ci/run_static_gate_shards.py'),  # noqa: S603 - fixed interpreter and validated test IDs
                                    '--worker', module, json.dumps(groups), str(index), result_path],
                                   stdout=out, stderr=err, start_new_session=True, env=os.environ.copy())
    except BaseException:
        out.close()
        err.close()
        raise
    return process, out, err, result_path, time.monotonic()


def check_finished_shards(processes, finished, groups, allowed_skips, note):
    for i, (process, _, _, result_path, _) in enumerate(processes):
        if i in finished:
            continue
        # WNOWAIT keeps the leader PID reserved until group cleanup.
        info = os.waitid(os.P_PID, process.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT)
        if info is None:
            continue
        finished.add(i)
        if info.si_code != os.CLD_EXITED or info.si_status != 0:
            note(f'shard {i + 1} exited abnormally: {info.si_status}')
            continue
        try:
            check_result(result_path, groups[i], allowed_skips)
        except (OSError, ValueError, TypeError) as exc:
            note(f'shard {i + 1} invalid result: {exc}')


def wait_for_shards(processes, groups, allowed_skips, deadline, interrupted, note, failed):
    finished = set()
    while not failed() and len(finished) < len(processes):
        check_finished_shards(processes, finished, groups, allowed_skips, note)
        if interrupted:
            note(f'interrupted by signal {interrupted[0]}')
        if time.monotonic() > deadline:
            note('timeout')
        if not failed() and len(finished) < len(processes):
            time.sleep(0.05)


def signal_shards(processes, note):
    # Never reap before signalling: even a zombie reserves the leader PID,
    # preventing a recycled PGID from identifying an unrelated group.
    for sig in (signal.SIGTERM, signal.SIGKILL):
        for process, _, _, _, _ in processes:
            try:
                os.killpg(process.pid, sig)
            except ProcessLookupError:
                pass
            except Exception as exc:
                note(f'cleanup signal failed for {process.pid}: {exc}')
        if sig == signal.SIGTERM and processes:
            time.sleep(0.2)


def collect_output(processes, note):
    for i, (process, out, err, _, start) in enumerate(processes):
        try:
            process.wait()
        except Exception as exc:
            note(f'wait failed for {process.pid}: {exc}')
        try:
            print(f'\n=== shard {i + 1}: exit {process.returncode}, elapsed {time.monotonic()-start:.2f}s ===', flush=True)
            for stream, dest in ((out, sys.stdout), (err, sys.stderr)):
                stream.seek(0)
                while chunk := stream.read(65536):
                    print(chunk, file=dest, end='', flush=True)
        except Exception as exc:
            note(f'output failed for {process.pid}: {exc}')
        finally:
            for stream in (out, err):
                try:
                    stream.close()
                except Exception as exc:
                    note(f'close failed: {exc}')


def run_groups(groups, timeout=1800, allowed_skips=None):
    allowed_skips = allowed_skips or {}
    processes, interrupted, old = [], [], {}
    failure = None
    started = time.monotonic()
    def handle(sig, frame):
        interrupted.append(sig)
    def note(message):
        nonlocal failure
        if failure is None:
            failure = message
        print(message, file=sys.stderr, flush=True)
    try:
        for sig in (signal.SIGINT, signal.SIGTERM):
            old[sig] = signal.signal(sig, handle)
        with tempfile.TemporaryDirectory(prefix='static-shards-') as tmp:
            try:
                for i in range(len(groups)):
                    if interrupted:
                        note(f'interrupted by signal {interrupted[0]}')
                        break
                    processes.append(launch_shard(tmp, groups, i))
                wait_for_shards(processes, groups, allowed_skips, started + timeout, interrupted, note,
                                lambda: failure is not None)
            finally:
                signal_shards(processes, note)
                collect_output(processes, note)
            if interrupted:
                note(f'interrupted by signal {interrupted[0]}')
            return 1 if failure else 0
    finally:
        for sig, handler in old.items():
            signal.signal(sig, handler)


def load_project(project, root=ROOT):
    if project not in ('github', 'hf'):
        raise ValueError('invalid project')
    # This checkout marker is checked independently of manifest metadata.
    if (root / 'pyrightconfig.json').is_file() != (project == 'hf'):
        raise ValueError('project file marker mismatch')
    manifest = json.loads((root / MANIFEST_DIR / f'static_gate_ids.{project}.json').read_text())
    if (not isinstance(manifest, dict) or set(manifest) != {'version', 'project', 'module', 'groups'}
            or type(manifest['version']) is not int or manifest['version'] != 1
            or manifest['project'] != project or manifest['module'] != TARGET):
        raise ValueError('manifest metadata mismatch')
    return manifest['groups']


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--project', choices=('github', 'hf'), required=True)
    args = parser.parse_args()
    if pathlib.Path.cwd().resolve() != ROOT:
        raise ValueError(f'run from checkout root: {ROOT}')
    groups = load_project(args.project)
    validate(TARGET, groups)
    allowed = {} if args.project == 'hf' else {
        TARGET + '.StaticGateTests.test_backend_security_rule_is_enabled': 'HF backend security gate',
        TARGET + '.StaticGateTests.test_pyright_checks_selected_backend_modules': 'HF backend-only type gate',
    }
    return run_groups(groups, allowed_skips=allowed)


if __name__ == '__main__':
    try:
        sys.exit(worker(sys.argv[2], json.loads(sys.argv[3]), int(sys.argv[4]), sys.argv[5])
                 if len(sys.argv) == 6 and sys.argv[1] == '--worker' else main())
    except Exception as exc:
        print(f'static gate failed: {exc}', file=sys.stderr)
        sys.exit(2)
