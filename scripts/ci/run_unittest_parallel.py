#!/usr/bin/env python3
"""Run a unittest selection across isolated worker processes, verifying completion by ID."""
from __future__ import annotations

import argparse
from collections import Counter
import contextlib
from itertools import chain, groupby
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
    groups = [[] for _ in range(workers)]
    loads = [0] * workers
    for _kind, block_iterator in groupby(cases, key=type):
        block = list(block_iterator)
        if len(block) <= workers:
            index = min(range(workers), key=loads.__getitem__)
            groups[index].extend(block)
            loads[index] += len(block)
        else:
            for case in block:
                index = min(range(workers), key=loads.__getitem__)
                groups[index].append(case)
                loads[index] += 1
    return list(filter(None, groups))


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
    suite, discovered = suite_runner.discover(test_ids, [])
    cases = list(flat_cases(suite))
    if Counter(map(lambda case: case.id(), cases)) != discovered:
        raise ParallelSuiteError('worker discovery mismatch')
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
        'skipped': list(map(lambda item: [getattr(item[0], 'test_case', item[0]).id(), item[1]], result.skipped)),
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
    started_ok = Counter(data.get('started', {})) == expected
    stopped_ok = Counter(data.get('stopped', {})) == expected
    summary_ok = (data.get('wasSuccessful'), data.get('testsRun'), data.get('failures'),
                  data.get('errors'), data.get('unexpectedSuccesses')) == (True, len(expected), 0, 0, 0)
    strict_ok = any((not strict, all((Counter(data.get('passed', {})) == expected,
                                      (data.get('skipped'), data.get('expectedFailures')) == ([], 0)))))
    if not all((started_ok, stopped_ok, summary_ok, strict_ok)):
        raise ParallelSuiteError('worker reported failure, incomplete run, or strict skip')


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
        with contextlib.suppress(ProcessLookupError):
            os.killpg(process.pid, signal.SIGTERM)
    for process, *_rest in processes:
        try:
            process.wait(timeout=2)
        except subprocess.TimeoutExpired:
            with contextlib.suppress(ProcessLookupError):
                os.killpg(process.pid, signal.SIGKILL)
            process.wait()


def print_worker_output(processes):
    for index, (process, out, err, _result, start) in enumerate(processes):
        out.seek(0)
        err.seek(0)
        elapsed = time.monotonic() - start
        print(f'\n=== worker {index + 1}: exit {process.returncode}, {elapsed:.2f}s ===', flush=True)
        print(out.read(), end='')
        print(err.read(), end='', file=sys.stderr)
        out.close()
        err.close()


def worker_groups(cases, workers):
    return list(map(lambda group: list(map(lambda case: case.id(), group)), partition(cases, workers)))


def install_handlers(interrupted):
    return {sig: signal.signal(sig, lambda signum, _frame: interrupted.append(signum))
            for sig in (signal.SIGINT, signal.SIGTERM)}


def restore_handlers(handlers):
    for sig, handler in handlers.items():
        signal.signal(sig, handler)


def wait_processes(processes, deadline, interrupted):
    while any(map(lambda entry: entry[0].poll() is None, processes)):
        if any((interrupted, time.monotonic() > deadline)):
            stop_processes(processes)
            raise ParallelSuiteError('interrupted or timed out')
        time.sleep(0.05)
    for process, *_rest in processes:
        process.wait()


def validate_workers(processes, groups, strict):
    errors = []
    for index, ((process, _out, _err, result_path, _start), ids) in enumerate(zip(processes, groups)):
        if process.returncode != 0:
            errors.append(f'worker {index + 1} exited abnormally: {process.returncode}')
            continue
        try:
            check_worker_result(result_path, ids, strict)
        except ParallelSuiteError as exc:
            errors.append(f'worker {index + 1} invalid result: {exc}')
    return errors


def run_parallel(groups, strict=False, timeout=None):
    processes = []
    interrupted = []
    handlers = {}
    try:
        handlers = install_handlers(interrupted)
        with tempfile.TemporaryDirectory(prefix='ci-unittest-parallel-') as tmp:
            try:
                processes = [launch_worker(tmp, index, ids) for index, ids in enumerate(groups)]
                deadline = float('inf') if timeout is None else time.monotonic() + timeout
                wait_processes(processes, deadline, interrupted)
                errors = validate_workers(processes, groups, strict)
                print_worker_output(processes)
                if errors:
                    raise ParallelSuiteError('; '.join(errors))
            finally:
                if any(map(lambda entry: entry[0].poll() is None, processes)):
                    stop_processes(processes)
    finally:
        restore_handlers(handlers)


def manifest_groups(path):
    data = json.loads(Path(path).read_text(encoding='utf-8'))
    groups = data['groups']
    flat = list(chain.from_iterable(groups))
    valid = all((isinstance(groups, list), bool(groups),
                 all(map(lambda group: isinstance(group, list) and group, groups)),
                 len(set(flat)) == len(flat)))
    if not valid:
        raise ParallelSuiteError('invalid manifest groups or IDs')
    return groups


def run_manifest(path, workers, strict=False, timeout=None):
    groups = manifest_groups(path)
    if workers != len(groups):
        raise ParallelSuiteError('workers must match manifest groups')
    run_parallel(groups, strict=strict, timeout=timeout)
    return sum(map(len, groups))


def run(selection, required=(), workers=4, strict=False, timeout=None):
    suite, discovered = suite_runner.discover(list(selection), list(required))
    cases = list(flat_cases(suite))
    if Counter(map(lambda case: case.id(), cases)) != discovered:
        raise ParallelSuiteError('flattened test inventory differs from discovery')
    groups = worker_groups(cases, min(workers, len(cases)))
    run_parallel(groups, strict=strict, timeout=timeout)
    return len(cases)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--worker', nargs=2, metavar=('IDS_JSON', 'RESULT_JSON'))
    parser.add_argument('--workers', type=int, choices=range(1, 33), default=4)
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
        count = (run_manifest(args.manifest, args.workers, args.strict, args.timeout)
                 if args.manifest else run(args.selection, args.require, args.workers, args.strict, args.timeout))
    except (ParallelSuiteError, suite_runner.SuiteError, OSError, ValueError, KeyError, TypeError) as exc:
        print(f'CI unittest parallel failed: {exc}', file=sys.stderr)
        return 1
    label = 'CI unittest suite' if args.strict else 'CI unittest parallel'
    print(f'{label}: {count} discovered, passed and completed')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
