#!/usr/bin/env python3
"""Run vetted CI argv commands with bounded concurrency.

Commands are read as argv-only lines (with optional NAME=VALUE environment
prefixes and shell-style line continuations).  Direct unittest commands and
the reviewed unittest suite runner are expanded through run_unittest_parallel;
other commands run concurrently in a bounded worker pool.  No shell parses or
executes the input lines.
"""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import re
import shlex
import signal
import subprocess
import sys
import tempfile
import time

ENV_NAME = re.compile(r'^[A-Za-z_][A-Za-z0-9_]*$')
SHELL_META = set(';|&<>`')
SIBLING = Path(__file__).resolve().with_name('run_unittest_parallel.py')


class CommandError(ValueError):
    """Invalid command line or failed command execution."""


def parse_lines(text):
    logical = []
    pending = ''
    for raw in text.splitlines():
        line = raw.rstrip('\r')
        if pending:
            line = pending + ' ' + line.lstrip()
            pending = ''
        if line.rstrip().endswith('\\'):
            pending = line.rstrip()[:-1]
            continue
        logical.append(line)
    if pending:
        logical.append(pending)
    tasks = []
    for line_number, line in enumerate(logical, 1):
        stripped = line.strip()
        if not stripped or stripped.startswith('#'):
            continue
        tokens = shlex.split(stripped)
        env = {}
        while tokens and '=' in tokens[0] and ENV_NAME.fullmatch(tokens[0].split('=', 1)[0]):
            name, value = tokens[0].split('=', 1)
            env[name] = value
            tokens = tokens[1:]
        if not tokens or any(any(char in SHELL_META for char in token) for token in tokens):
            raise CommandError(f'unsupported command syntax on line {line_number}')
        tasks.append((line_number, env, tuple(tokens)))
    if not tasks:
        raise CommandError('no commands supplied')
    return tasks


def unittest_tokens(tokens):
    if len(tokens) < 5 or 'unittest' not in tokens:
        raise CommandError('not a direct unittest command')
    try:
        index = tokens.index('unittest')
    except ValueError as exc:
        raise CommandError('missing unittest module') from exc
    if list(tokens[max(0, index - 2):index]) != ['-B', '-m']:
        raise CommandError('unsupported unittest launcher')
    executable = Path(tokens[index - 3]).name
    if executable not in ('python', 'python3'):
        raise CommandError('unsupported unittest interpreter')
    if index - 3 != 0:
        raise CommandError('unexpected prefix before unittest launcher')
    options = list(tokens[index + 1:])
    selectors = []
    while options:
        token = options.pop(0)
        if token in ('-v', '-q'):
            continue
        if token.startswith('-'):
            raise CommandError('unsupported unittest option')
        selectors.append(token)
    if not selectors:
        raise CommandError('unittest command has no selectors')
    return selectors


def suite_tokens(tokens):
    matches = [index for index, token in enumerate(tokens)
               if Path(token).name == 'run_unittest_suite.py']
    if len(matches) != 1:
        raise CommandError('not a suite runner command')
    index = matches[0]
    path = tokens[index]
    if not path.endswith('scripts/ci/run_unittest_suite.py') or index < 2:
        raise CommandError('unexpected suite runner path')
    if Path(tokens[index - 2]).name not in ('python', 'python3') or tokens[index - 1] != '-B':
        raise CommandError('unexpected suite runner launcher')
    if index != 2:
        raise CommandError('unexpected prefix before suite runner')
    return list(tokens[index + 1:])


def static_gate_manifest(tokens):
    if (len(tokens) == 5 and Path(tokens[0]).name in ('python', 'python3') and tokens[1] == '-B'
            and tokens[2].endswith('scripts/ci/run_static_gate_shards.py')
            and tokens[3] == '--project' and tokens[4] == 'hf'):
        manifest = Path(__file__).resolve().parents[2] / 'tests/gates/static_gate_ids.hf.json'
        data = json.loads(manifest.read_text(encoding='utf-8'))
        if (not isinstance(data, dict) or data.get('project') != 'hf'
                or data.get('module') != 'tests.gates.test_static_checks'
                or not isinstance(data.get('groups'), list) or not data['groups']):
            raise CommandError('invalid static gate manifest')
        ids = [item for group in data['groups'] for item in group]
        if not ids or len(ids) != len(set(ids)) or any(not isinstance(item, str) for item in ids):
            raise CommandError('invalid static gate manifest IDs')
        return manifest
    raise CommandError('not a Hugging Face static gate command')


def parallel_command(tokens, workers):
    try:
        selectors = unittest_tokens(tokens)
    except CommandError:
        selectors = None
    if selectors is not None and len(selectors) > 1:
        return [sys.executable, '-B', str(SIBLING), '--workers', str(workers), *selectors]
    try:
        args = suite_tokens(tokens)
    except CommandError:
        args = None
    if args is not None:
        return [sys.executable, '-B', str(SIBLING), '--workers', str(workers), '--strict', *args]
    try:
        manifest = static_gate_manifest(tokens)
    except CommandError:
        manifest = None
    if manifest is not None:
        return [sys.executable, '-B', str(SIBLING), '--workers', str(workers), '--strict',
                '--manifest', str(manifest)]
    return list(tokens)


def launch(index, env_prefix, argv, tmp):
    out = open(Path(tmp) / f'{index}.out', 'w+')
    err = open(Path(tmp) / f'{index}.err', 'w+')
    env = os.environ.copy()
    env.update(env_prefix)
    process = subprocess.Popen(argv, stdout=out, stderr=err, env=env, start_new_session=True)
    return process, out, err


def stop_active(active):
    for entry in active:
        process = entry['process']
        try:
            if process.poll() is None:
                os.killpg(process.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
    for entry in active:
        process = entry['process']
        try:
            process.wait(timeout=2)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            process.wait()


def run_plain(tasks, workers, tmp):
    results = [None] * len(tasks)
    active = []
    pending = list(enumerate(tasks))
    interrupted = []
    old = {}

    def handle(signum, _frame):
        interrupted.append(signum)

    try:
        for sig in (signal.SIGINT, signal.SIGTERM):
            old[sig] = signal.signal(sig, handle)
        while pending or active:
            while pending and len(active) < workers and not interrupted:
                index, (_line, env_prefix, argv) = pending.pop(0)
                process, out, err = launch(index, env_prefix, argv, tmp)
                active.append({'index': index, 'process': process, 'out': out, 'err': err,
                               'start': time.monotonic()})
            if interrupted:
                stop_active(active)
                raise CommandError('interrupted')
            for entry in list(active):
                if entry['process'].poll() is None:
                    continue
                active.remove(entry)
                entry['process'].wait()
                results[entry['index']] = entry
            if active:
                time.sleep(0.05)
    finally:
        for sig, handler in old.items():
            signal.signal(sig, handler)
    return results


def run_unittest_task(index, env_prefix, tokens, workers, tmp):
    argv = parallel_command(tokens, workers)
    process, out, err = launch(index, env_prefix, argv, tmp)
    process.wait()
    return {'index': index, 'process': process, 'out': out, 'err': err, 'start': time.monotonic()}


def print_entry(index, entry):
    out = entry['out']
    err = entry['err']
    out.seek(0)
    err.seek(0)
    print(f'\n=== command {index + 1}: exit {entry["process"].returncode} ===', flush=True)
    print(out.read(), end='')
    print(err.read(), end='', file=sys.stderr)
    out.close()
    err.close()


def run_commands(tasks, workers):
    with tempfile.TemporaryDirectory(prefix='ci-parallel-commands-') as tmp:
        plain = []
        parallel = []
        for position, (line_number, env_prefix, tokens) in enumerate(tasks):
            if parallel_command(tokens, workers) != list(tokens):
                parallel.append((position, line_number, env_prefix, tokens))
            else:
                plain.append((position, line_number, env_prefix, tokens))
        results = {}
        if plain:
            plain_results = run_plain([(line, env, tokens) for _pos, line, env, tokens in plain], workers, tmp)
            for (position, *_rest), entry in zip(plain, plain_results):
                entry['index'] = position
                results[position] = entry
        for position, _line_number, env_prefix, tokens in parallel:
            results[position] = run_unittest_task(position, env_prefix, tokens, workers, tmp)
        failures = []
        for position in sorted(results):
            entry = results[position]
            print_entry(position, entry)
            if entry['process'].returncode != 0:
                failures.append(f'command {position + 1} exited with {entry["process"].returncode}')
        if failures:
            raise CommandError('; '.join(failures))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--workers', type=int, default=4)
    args = parser.parse_args()
    if args.workers < 1 or args.workers > 32:
        print('parallel commands failed: workers must be between 1 and 32', file=sys.stderr)
        return 1
    try:
        tasks = parse_lines(sys.stdin.read())
        run_commands(tasks, args.workers)
    except (CommandError, OSError, ValueError) as exc:
        print(f'parallel commands failed: {exc}', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
