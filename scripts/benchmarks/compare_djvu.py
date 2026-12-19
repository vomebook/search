"""Alternate isolated DjVu baseline/candidate runs; never mix stall with normal."""
import argparse
import hashlib
import json
import re
import statistics
import subprocess
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path

SCRIPT = Path(__file__).resolve().with_name('benchmark_djvu.py')


def summary(pairs):
    values = {'first_canvas_ms': lambda row: row['first']['marks']['firstCanvas'],
              'jump_canvas_ms': lambda row: row['jump']['ms']}

    def summarize(item):
        name, extract = item
        base = list(map(lambda pair: extract(pair['baseline']), pairs))
        candidate = list(map(lambda pair: extract(pair['candidate']), pairs))
        delta = list(map(lambda pair: pair[1] - pair[0], zip(base, candidate)))
        return name, {'baseline_median': statistics.median(base),
                      'candidate_median': statistics.median(candidate),
                      'paired_delta_ms': delta, 'paired_delta_median': statistics.median(delta)}

    return dict(map(summarize, values.items()))


def assert_same_output(pair):
    before, after = pair['baseline'], pair['candidate']
    checks = tuple(map(lambda key: (before[key] != after[key], f'baseline/candidate {key} differs'),
                       ('target_canvas_sha256', 'target_text_sha256', 'target_text_characters'))) + (
        ((before['jump']['width'], before['jump']['height']) != (after['jump']['width'], after['jump']['height']),
         'baseline/candidate canvas geometry differs'),
        (before['live_source_validator_sha256'] != after['live_source_validator_sha256'],
         'baseline/candidate source validators differ'))
    failure = next(filter(lambda item: item[0], checks), None)
    if failure is not None:
        raise ValueError(failure[1])


def parse_args():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--baseline-root', type=Path, required=True)
    parser.add_argument('--candidate-root', type=Path, required=True)
    parser.add_argument('--mode', choices=['normal', 'stall'], default='normal')
    parser.add_argument('--fixture', choices=['long', 'separated', 'small', 'ocr'], default='long')
    parser.add_argument('--live-id', help='local Reader with real network; requires pinned revision and strong ETag')
    parser.add_argument('--source-revision')
    parser.add_argument('--expected-etag')
    parser.add_argument('--browser', choices=['chromium', 'firefox', 'webkit'], default='chromium')
    parser.add_argument('--target', type=int, default=20)
    parser.add_argument('--pairs', type=int, default=3)
    parser.add_argument('--stall-ms', type=int, default=1200)
    parser.add_argument('--timeout-ms', type=int, default=90000)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    if any((args.pairs < 1, args.target < 2, args.stall_ms < 0, args.timeout_ms < 1000)):
        parser.error('invalid pairs, target, stall or timeout')
    validate_source_options(parser, args)
    invalid_root = next(filter(lambda root: not (root / 'static/reader.html').is_file(),
                               (args.baseline_root, args.candidate_root)), None)
    if invalid_root is not None:
        parser.error(f'invalid Reader root: {invalid_root}')
    return args


def validate_source_options(parser, args):
    if not re.fullmatch(r'(?:[0-9a-f]{40}|None)?', str(args.source_revision)):
        parser.error('source revision must be 40 lowercase hex digits')
    if bool(args.live_id) * any((args.mode != 'normal', not args.source_revision,
                                 not re.fullmatch(r'"[^"\r\n]{1,250}"', str(args.expected_etag)))):
        parser.error('live comparison requires normal mode, pinned revision and strong --expected-etag')
    if bool(args.expected_etag) * (not args.live_id):
        parser.error('--expected-etag requires --live-id')


def measure_variant(args, root, name, index, directory):
    result = directory / f'{index}-{name}.json'
    command = [sys.executable, '-B', str(SCRIPT), '--root', str(root),
               '--mode', args.mode, '--browser', args.browser, '--fixture', args.fixture,
               '--target', str(args.target), '--iterations', '1', '--stall-ms', str(args.stall_ms),
               '--timeout-ms', str(args.timeout_ms), '--output', str(result)]
    if args.source_revision:
        command += ['--source-revision', args.source_revision]
    if args.live_id:
        command += ['--live-id', args.live_id, '--expected-etag', args.expected_etag]
    completed = subprocess.run(command, text=True, capture_output=True, timeout=args.timeout_ms / 1000 + 45)
    if completed.returncode:
        raise RuntimeError(f'{name} pair {index + 1} failed: {completed.stderr}')
    measurement = json.loads(result.read_text())
    row = measurement['runs'][0]
    row['reader_head'] = measurement['reader_head']
    row['reader_dirty'] = measurement['reader_dirty']
    row['fixture_source_sha256'] = measurement.get('fixture_source_sha256')
    print(f"pair {index+1} {name}: first={row['first']['marks']['firstCanvas']:.1f}ms", file=sys.stderr)
    return row


def measure_pair(args, roots, index, directory):
    order = (['candidate', 'baseline'], ['baseline', 'candidate'])[index % 2 == 0]
    pair = {'pair': index + 1, 'order': order}
    for name in order:
        pair[name] = measure_variant(args, roots[name], name, index, directory)
    assert_same_output(pair)
    return pair


def main():
    args = parse_args()
    report = {'started_at': datetime.now(timezone.utc).isoformat(), 'mode': args.mode,
              'browser': args.browser, 'pairs_requested': args.pairs, 'pairs': [],
              'benchmark_sha256': hashlib.sha256(SCRIPT.read_bytes()).hexdigest(),
              'scope': ('synthetic local original', 'local Reader with live original relay')[bool(args.live_id)],
              'fixture': (args.fixture, None)[bool(args.live_id)],
              'pinned_revision': bool(args.source_revision), 'stall_ms': (None, args.stall_ms)[args.mode == 'stall'],
              'target': args.target, 'complete': False}
    roots = {'baseline': args.baseline_root.resolve(), 'candidate': args.candidate_root.resolve()}

    def save():
        args.output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n')

    try:
        with tempfile.TemporaryDirectory(prefix='djvu-comparison-') as directory:
            for index in range(args.pairs):
                report['pairs'].append(measure_pair(args, roots, index, Path(directory)))
                save()
        report['summary'] = summary(report['pairs'])
        report['complete'] = True
        save()
        print(json.dumps(report['summary'], ensure_ascii=False, indent=2))
    except Exception as error:
        report['error'] = str(error)
        save()
        raise


if __name__ == '__main__':
    main()
