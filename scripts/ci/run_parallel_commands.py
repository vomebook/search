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
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import sys

SHELL_META = set(';|&<>`')
CONTINUATION = re.compile(r'\\[ \t]*(?:\r?\n|$)')
ENV_PREFIX = re.compile(r'^(?:[A-Za-z_][A-Za-z0-9_]*=\S+[ \t]+)*')
SIBLING = Path(__file__).resolve().with_name('run_unittest_parallel.py')


class CommandError(ValueError):
    """Invalid command line or failed command execution."""


def parse_line(line, number):
    prefix = ENV_PREFIX.match(line).group()
    env = dict(map(lambda item: item.split('=', 1), prefix.split()))
    tokens = shlex.split(line[len(prefix):])
    if not tokens or SHELL_META & set(''.join(tokens)):
        raise CommandError(f'unsupported command syntax on line {number}')
    return number, env, tuple(tokens)


def parse_lines(text):
    lines = list(map(str.strip, CONTINUATION.sub(' ', text).splitlines()))
    tasks = [parse_line(line, number) for number, line in enumerate(lines, 1)
             if line and not line.startswith('#')]
    if not tasks:
        raise CommandError('no commands supplied')
    return tasks


def static_gate_manifest():
    manifest = Path(__file__).resolve().parents[2] / 'tests/gates/static_gate_ids.hf.json'
    data = json.loads(manifest.read_text(encoding='utf-8'))
    if (data['project'], data['module']) != ('hf', 'tests.gates.test_static_checks'):
        raise CommandError('invalid static gate manifest')
    return manifest


def parallel_command(tokens, workers):
    tokens = list(tokens)
    if (len(tokens) < 3 or tokens[:2] not in (['python', '-B'], ['python3', '-B'])):
        return list(tokens)
    target = tokens[2:]
    if target[:3] == ['-m', 'unittest', '-v']:
        if len(target) < 4 or '-' in ''.join(target[3:]):
            raise CommandError('unsupported unittest command')
        if len(target) > 4:
            return [sys.executable, '-B', str(SIBLING), '--workers', str(workers), *target[3:]]
        return list(tokens)
    if target[0].endswith('scripts/ci/run_unittest_suite.py'):
        return [sys.executable, '-B', str(SIBLING), '--workers', str(workers), '--strict', *target[1:]]
    if target == ['scripts/ci/run_static_gate_shards.py', '--project', 'hf']:
        manifest = static_gate_manifest()
        return [sys.executable, '-B', str(SIBLING), '--workers', str(workers), '--strict',
                '--manifest', str(manifest)]
    return list(tokens)


def run_one(item):
    position, env_prefix, argv = item
    process = subprocess.run(argv, env={**os.environ, **env_prefix}, capture_output=True, text=True)
    return position, process


def print_result(position, process):
    print(f'\n=== command {position + 1}: exit {process.returncode} ===', flush=True)
    print(process.stdout, end='')
    print(process.stderr, end='', file=sys.stderr)


def run_commands(tasks, workers):
    plain = []
    expanded = []
    for position, task in enumerate(tasks):
        argv = parallel_command(task[2], workers)
        item = (position, task[1], argv)
        (expanded if argv != list(task[2]) else plain).append(item)
    with ThreadPoolExecutor(max_workers=workers) as executor:
        results = list(executor.map(run_one, plain))
    results.extend(run_one(item) for item in expanded)
    results.sort()
    for position, process in results:
        print_result(position, process)
    failures = [f'command {position + 1} exited with {process.returncode}'
                for position, process in results if process.returncode]
    if failures:
        raise CommandError('; '.join(failures))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--workers', type=int, choices=range(1, 33), default=4)
    args = parser.parse_args()
    try:
        run_commands(parse_lines(sys.stdin.read()), args.workers)
    except (CommandError, OSError, ValueError, KeyError, TypeError) as exc:
        print(f'parallel commands failed: {exc}', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
