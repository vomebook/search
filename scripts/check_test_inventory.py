#!/usr/bin/env python3
"""Fail closed when a test-shaped file is absent from the reviewed CI inventory.

This is an inventory check, not evidence that a referenced command executes the
intended test. Dynamic runners and test-level selections still need their own
contracts. The workflow and scripts listed below are checked as literal evidence
and are not parsed as a shell or workflow program.
"""
from __future__ import annotations

import argparse
from functools import cache
import json
from pathlib import Path, PurePosixPath
import re
import sys


ROOT = Path(__file__).resolve().parent.parent
INVENTORY = ROOT / 'tests/gates/ci-test-inventory.json'
PROJECT = 'hf' if (ROOT / 'pyrightconfig.json').is_file() else 'github'
KINDS = {'direct', 'script', 'manifest', 'helper', 'excluded'}
SUFFIXES = {'.py', '.js', '.mjs'}


def clean_path(value, parent=None):
    if not isinstance(value, str):
        raise ValueError('path must be a nonempty POSIX string')
    if any((not value, '\\' in value)):
        raise ValueError('path must be a nonempty POSIX string')
    path = PurePosixPath(value)
    if any((path.is_absolute(), str(path) != value,
            any(part in ('.', '..') for part in value.split('/')))):
        raise ValueError(f'unsafe path: {value}')
    if all((parent, path.parts[0] != parent)):
        raise ValueError(f'expected {parent}/ path: {value}')
    return path


def test_files(root):
    directory = root / 'tests'
    if any((not directory.is_dir(), directory.is_symlink())):
        raise ValueError('tests directory missing or symlinked')
    files = set()
    for path in directory.rglob('*'):
        if path.is_symlink():
            if any((path.is_dir(), all((path.name.startswith('test_'), path.suffix in SUFFIXES)))):
                raise ValueError(f'symlinked test path: {path.relative_to(root)}')
        elif all((path.is_file(), path.name.startswith('test_'), path.suffix in SUFFIXES)):
            files.add(path.relative_to(root).as_posix())
    if not files:
        raise ValueError('no tests found')
    return files


def uncomment(text):
    return '\n'.join(filter(lambda line: not line.lstrip().startswith('#'), text.splitlines()))


def referenced(path, text):
    dotted = path[:-3].replace('/', '.') if path.endswith('.py') else ''
    return any(re.search(r'(?<![A-Za-z0-9_./-])' + re.escape(name) + r'(?![A-Za-z0-9_/-])', text)
               for name in filter(None, (path, dotted)))


def read_inventory(root, inventory, project):
    doc = json.loads(inventory.read_text(encoding='utf-8'))
    if not isinstance(doc, dict):
        raise ValueError('invalid inventory structure')
    if set(doc) != {'version', 'project', 'tests'}:
        raise ValueError('invalid inventory structure')
    if any((type(doc['version']) is not int, doc['version'] != 1, doc['project'] != project)):
        raise ValueError('invalid inventory version or project')
    marker = root / 'tests/__init__.py'
    if any((not marker.is_file(), marker.is_symlink())):
        raise ValueError('tests package marker missing or symlinked')
    if not isinstance(doc['tests'], dict):
        raise ValueError('tests must be a mapping')
    actual = test_files(root)
    listed = set(doc['tests'])
    if actual != listed:
        raise ValueError(f'test inventory mismatch: missing={sorted(actual-listed)}, stale={sorted(listed-actual)}')
    return doc['tests']


def entry_kind(path, entry, project):
    clean_path(path, 'tests')
    if not isinstance(entry, dict):
        raise ValueError(f'invalid entry: {path}')
    if entry.get('kind') not in KINDS:
        raise ValueError(f'invalid entry: {path}')
    kind = entry['kind']
    self_test = path in {'tests/gates/test_package_resolution.py', 'tests/gates/test_test_inventory.py'}
    invalid_self = any((self_test and kind != 'direct',
                        all((self_test, project == 'hf', entry.get('source') != '@reader-workflow'))))
    if invalid_self:
        raise ValueError(f'inventory self-test must be a CI requirement: {path}')
    if kind == 'excluded':
        if set(entry) != {'kind', 'reason'}:
            raise ValueError(f'exclusion needs a reason: {path}')
        reason = entry['reason']
        if not isinstance(reason, str):
            raise ValueError(f'exclusion needs a reason: {path}')
        if len(reason.strip()) < 15:
            raise ValueError(f'exclusion needs a reason: {path}')
    return kind


def validate_local_evidence(root, path, entry, kind, read_evidence, literal_evidence, helper_sources):
    if set(entry) != {'kind', 'source'}:
        raise ValueError(f'invalid evidence: {path}')
    source = entry['source']
    clean_path(source)
    evidence = root / source
    if any((not evidence.is_file(), evidence.is_symlink())):
        raise ValueError(f'missing evidence file for {path}: {source}')
    if kind == 'manifest':
        validate_manifest_evidence(path, read_evidence(evidence))
    elif kind == 'helper':
        read_evidence(evidence)  # A declared importer still has to be readable UTF-8.
        if not all((source.startswith('tests/'), referenced(source, refs_for_helper(path, helper_sources())))):
            raise ValueError(f'helper importer missing: {path}')
    elif not referenced(path, literal_evidence(evidence)):
        raise ValueError(f'evidence does not reference {path}: {source}')


def validate_manifest_evidence(path, text):
    data = json.loads(text)
    module = path[:-3].replace('/', '.') if path.endswith('.py') else None
    if any((not module, data.get('module') != module, not data.get('groups'))):
        raise ValueError(f'invalid frozen-manifest evidence for {path}')


def validate(root, inventory=INVENTORY, project=PROJECT, external_workflow=None):
    entries = read_inventory(root, inventory, project)
    external_sources = sum(entry.get('source') == '@reader-workflow' for entry in entries.values()
                           if isinstance(entry, dict))
    if all((project == 'hf', external_workflow is not None, external_sources == 0)):
        raise ValueError('HF inventory has no external workflow evidence')
    # Evidence is shared by entries, but never by separate validations.
    @cache
    def read_evidence(file):
        return file.read_text(encoding='utf-8')

    @cache
    def literal_evidence(file):
        return uncomment(read_evidence(file))

    @cache
    def helper_sources():
        return tuple((file.relative_to(root).as_posix(), literal_evidence(file))
                     for file in (root / 'tests').rglob('*')
                     if file.is_file() and file.suffix in {'.js', '.mjs'})

    @cache
    def hf_job():
        workflow = read_evidence(external_workflow)
        if workflow.count('  huggingface-search:\n') != 1:
            raise ValueError('external workflow missing HF job')
        job = workflow.split('  huggingface-search:\n', 1)[1]
        return uncomment(re.split(r'\n  [A-Za-z0-9_-]+:\s*\n', job, maxsplit=1)[0])

    def validate_external_evidence(path, entry):
        if any((project != 'hf', set(entry) != {'kind', 'source'})):
            raise ValueError(f'invalid external workflow evidence: {path}')
        # CI supplies the GitHub workflow to the HF checkout.
        if all((external_workflow is not None, not referenced(path, hf_job()))):
            raise ValueError(f'external workflow HF job does not reference {path}')

    for path, entry in entries.items():
        kind = entry_kind(path, entry, project)
        if kind == 'excluded':
            continue
        if all((kind == 'direct', entry.get('source') == '@reader-workflow')):
            validate_external_evidence(path, entry)
        else:
            validate_local_evidence(root, path, entry, kind, read_evidence, literal_evidence, helper_sources)
    evidence = ('external workflow references unchecked' if external_sources and external_workflow is None
                else 'references checked')
    print(f'{project} CI test inventory: {len(entries)} files accounted for; {evidence}; not proof of execution')


def refs_for_helper(path, sources):
    """Return importer paths that literally require the candidate's basename."""
    stem = PurePosixPath(path).stem
    pattern = re.compile(r'(?:require\(\s*|from\s+|import\s+)[\"\'][^\"\']*/' + re.escape(stem)
                         + r'(?:\.(?:js|mjs))?[\"\']')
    return '\n'.join(importer for importer, text in sources if pattern.search(text))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--project', choices=('github', 'hf'), required=True)
    parser.add_argument('--reader-workflow', type=Path)
    args = parser.parse_args()
    if any((args.project != PROJECT, Path.cwd().resolve() != ROOT)):
        raise SystemExit('project or checkout root mismatch')
    if args.reader_workflow is not None:
        if any((PROJECT != 'hf', not args.reader_workflow.is_file())):
            raise SystemExit('invalid external reader workflow')
    validate(ROOT, external_workflow=args.reader_workflow)


if __name__ == '__main__':
    try:
        main()
    except (OSError, TypeError, ValueError, json.JSONDecodeError) as exc:
        print(f'CI test inventory failed: {exc}', file=sys.stderr)
        sys.exit(1)
