#!/usr/bin/env python3
"""Run a unittest selection across isolated worker processes, verifying completion by ID."""
from __future__ import annotations

import argparse
from collections import Counter
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
import unittest

try:
    from scripts.ci import run_unittest_suite as suite_runner
except ImportError:
    import run_unittest_suite as suite_runner


class ParallelSuiteError(ValueError):
    """An incomplete, ambiguous, or failed parallel test execution."""


def flat_cases(suite):
    for item in suite:
        if type(item) is unittest.TestSuite:
            yield from flat_cases(item)
        elif isinstance(item, unittest.TestCase):
            yield item
        else:
            raise ParallelSuiteError('unsupported unittest suite or case')


def partition(cases, workers):
    """Keep tiny classes together and spread large classes across workers."""
    blocks = []
    current = []
    current_class = None
    for case in cases:
        test_class = type(case)
        if current and test_class is not current_class:
            blocks.append(current)
            current = []
        current.append(case)
        current_class = test_class
    if current:
        blocks.append(current)
    groups = [[] for _ in range(workers)]
    loads = [0] * workers
    for block in blocks:
        if len(block) <= workers:
            index = min(range(workers), key=lambda item: (loads[item], item))
            groups[index].extend(block)
            loads[index] += len(block)
            continue
        for case in block:
            index = min(range(workers), key=lambda item: (loads[item], item))
            groups[index].append(case)
            loads[index] += 1
    return [group for group in groups if group]


class WorkerResult(unittest.TextTestResult):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.started = Counter()
        self.passed = Counter()
        self.stopped = Counter()

    def startTest(self, test):
        super().startTest(test)
        self.started[test.id()] += 1

    def addSuccess(self, test):
        super().addSuccess(test)
        self.passed[test.id()] += 1

    def stopTest(self, test):
        super().stopTest(test)
        self.stopped[test.id()] += 1


def load_cases(test_ids):
    loader = unittest.TestLoader()
    cases = []
    for test_id in test_ids:
        suite = loader.loadTestsFromName(test_id)
        if loader.errors:
            raise ParallelSuiteError(f'{test_id}: discovery failed: {loader.errors[-1]}')
        loaded = list(flat_cases(suite))
        if len(loaded) != 1 or loaded[0].id() != test_id:
            raise ParallelSuiteError(f'{test_id}: selection did not resolve uniquely')
        cases.append(loaded[0])
    return cases


def worker(test_ids_path, result_path):
    test_ids = json.loads(Path(test_ids_path).read_text(encoding='utf-8'))
    cases = load_cases(test_ids)
    result = unittest.TextTestRunner(verbosity=2, resultclass=WorkerResult).run(unittest.TestSuite(cases))
    data = {
        'testsRun': result.testsRun,
        'started': dict(result.started),
        'passed': dict(result.passed),
        'stopped': dict(result.stopped),
        'wasSuccessful': result.wasSuccessful(),
        'failures': len(result.failures),
        'errors': len(result.errors),
        'skipped': [[getattr(test, 'test_case', test).id(), reason] for test, reason in result.skipped],
        'expectedFailures': len(result.expectedFailures),
        'unexpectedSuccesses': len(result.unexpectedSuccesses),
    }
    Path(result_path).write_text(json.dumps(data), encoding='utf-8')
    return 0 if result.wasSuccessful() else 1


def check_worker_result(path, expected_ids, strict):
    try:
        data = json.loads(Path(path).read_text(encoding='utf-8'))
    except (OSError, ValueError) as exc:
        raise ParallelSuiteError(f'invalid worker result: {exc}') from exc
    expected = Counter(expected_ids)
    for key in ('started', 'stopped'):
        if Counter(data.get(key, {})) != expected:
            raise ParallelSuiteError(f'invalid worker {key} inventory')
    if (data.get('wasSuccessful') is not True or data.get('testsRun') != len(expected_ids)
            or data.get('failures') or data.get('errors') or data.get('unexpectedSuccesses')):
        raise ParallelSuiteError('worker reported test failure or incomplete run')
    if strict:
        if data.get('skipped') or data.get('expectedFailures') or Counter(data.get('passed', {})) != expected:
            raise ParallelSuiteError('worker reported skip, expected failure, or missing pass')


def launch_worker(tmp, index, ids):
    ids_path = Path(tmp) / f'{index}.ids.json'
    result_path = Path(tmp) / f'{index}.result.json'
    ids_path.write_text(json.dumps(ids), encoding='utf-8')
    out = open(Path(tmp) / f'{index}.out', 'w+')
    err = open(Path(tmp) / f'{index}.err', 'w+')
    process = subprocess.Popen(
        [sys.executable, '-B', str(Path(__file__).resolve()), '--worker', str(ids_path), str(result_path)],
        stdout=out, stderr=err, start_new_session=True, env=os.environ.copy())
    return process, out, err, result_path, time.monotonic()


def stop_processes(processes):
    for process, *_rest in processes:
        try:
            if process.poll() is None:
                os.killpg(process.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
    deadline = time.monotonic() + 2
    for process, *_rest in processes:
        try:
            process.wait(timeout=max(0, deadline - time.monotonic()))
        except subprocess.TimeoutExpired:
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            process.wait()


def print_worker_output(processes, failed=False):
    for index, (process, out, err, _result, start) in enumerate(processes):
        out.seek(0)
        err.seek(0)
        elapsed = time.monotonic() - start
        print(f'\n=== worker {index + 1}: exit {process.returncode}, {elapsed:.2f}s ===', flush=True)
        print(out.read(), end='')
        print(err.read(), end='', file=sys.stderr)
        out.close()
        err.close()
        if failed and process.returncode not in (0, None) and index == len(processes) - 1:
            pass


def worker_groups(cases, workers):
    groups = partition(cases, workers)
    return [[case.id() for case in group] for group in groups]


def run_parallel(groups, strict=False, timeout=None):
    processes = []
    started = time.monotonic()
    old_handlers = {}
    interrupted = []

    def handle(signum, _frame):
        interrupted.append(signum)

    try:
        for sig in (signal.SIGINT, signal.SIGTERM):
            old_handlers[sig] = signal.signal(sig, handle)
        with tempfile.TemporaryDirectory(prefix='ci-unittest-parallel-') as tmp:
            try:
                for index, ids in enumerate(groups):
                    processes.append(launch_worker(tmp, index, ids))
                while any(process.poll() is None for process, *_rest in processes):
                    if interrupted or (timeout is not None and time.monotonic() - started > timeout):
                        break
                    time.sleep(0.05)
                if interrupted or (timeout is not None and time.monotonic() - started > timeout):
                    stop_processes(processes)
                    raise ParallelSuiteError('interrupted or timed out')
                for process, *_rest in processes:
                    process.wait()
                errors = []
                for index, ((process, _out, _err, result_path, _start), ids) in enumerate(zip(processes, groups)):
                    if process.returncode != 0:
                        errors.append(f'worker {index + 1} exited abnormally: {process.returncode}')
                        continue
                    try:
                        check_worker_result(result_path, ids, strict)
                    except ParallelSuiteError as exc:
                        errors.append(f'worker {index + 1} invalid result: {exc}')
                print_worker_output(processes, failed=bool(errors))
                if errors:
                    raise ParallelSuiteError('; '.join(errors))
            finally:
                if any(process.poll() is None for process, *_rest in processes):
                    stop_processes(processes)
    finally:
        for sig, handler in old_handlers.items():
            signal.signal(sig, handler)


def manifest_groups(path):
    try:
        data = json.loads(Path(path).read_text(encoding='utf-8'))
    except (OSError, ValueError) as exc:
        raise ParallelSuiteError(f'invalid manifest: {exc}') from exc
    groups = data.get('groups') if isinstance(data, dict) else None
    if not isinstance(groups, list) or not (1 <= len(groups) <= 32):
        raise ParallelSuiteError('invalid manifest groups')
    if any(not isinstance(group, list) or not group for group in groups):
        raise ParallelSuiteError('invalid manifest groups')
    ids = [item for group in groups for item in group]
    if any(not isinstance(item, str) or not item for item in ids) or len(ids) != len(set(ids)):
        raise ParallelSuiteError('invalid manifest IDs')
    return groups


def run_manifest(path, workers, strict=False, timeout=None):
    groups = manifest_groups(path)
    if workers != len(groups):
        raise ParallelSuiteError('workers must match manifest groups')
    run_parallel(groups, strict=strict, timeout=timeout)
    return sum(len(group) for group in groups)


def run(selection, required=(), workers=4, strict=False, timeout=None):
    if not isinstance(workers, int) or workers < 1 or workers > 32:
        raise ParallelSuiteError('workers must be between 1 and 32')
    suite, discovered = suite_runner.discover(list(selection), list(required))
    cases = list(flat_cases(suite))
    ids = [case.id() for case in cases]
    if Counter(ids) != discovered:
        raise ParallelSuiteError('flattened test inventory differs from discovery')
    if workers == 1:
        result = unittest.TextTestRunner(verbosity=2, resultclass=suite_runner.RecordingResult).run(unittest.TestSuite(cases))
        if strict:
            suite_runner.verify_completion(result, discovered)
        elif not result.wasSuccessful() or result.testsRun != len(ids):
            raise ParallelSuiteError('test failure or incomplete run')
        return len(ids)
    groups = worker_groups(cases, min(workers, len(cases)))
    run_parallel(groups, strict=strict, timeout=timeout)
    return len(ids)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--worker', nargs=2, metavar=('IDS_JSON', 'RESULT_JSON'))
    parser.add_argument('--workers', type=int, default=4)
    parser.add_argument('--require', action='append', default=[], metavar='TEST_ID')
    parser.add_argument('--manifest', metavar='PATH')
    parser.add_argument('--strict', action='store_true')
    parser.add_argument('--timeout', type=float, default=None)
    parser.add_argument('selection', nargs='*', metavar='MODULE_OR_TEST_ID')
    args = parser.parse_args()
    sys.path.insert(0, str(Path.cwd().resolve()))
    if args.worker:
        return worker(*args.worker)
    try:
        if args.manifest:
            if args.selection or args.require:
                raise ParallelSuiteError('manifest cannot be combined with selections or requirements')
            count = run_manifest(args.manifest, args.workers, args.strict, args.timeout)
        else:
            if not args.selection:
                raise ParallelSuiteError('no test selection supplied')
            count = run(args.selection, args.require, args.workers, args.strict, args.timeout)
    except (ParallelSuiteError, suite_runner.SuiteError) as exc:
        print(f'CI unittest parallel failed: {exc}', file=sys.stderr)
        return 1
    label = 'CI unittest suite' if args.strict else 'CI unittest parallel'
    print(f'{label}: {count} discovered, passed and completed')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
