"""Read-only admission and promotion gates for operator Reader refreshes."""
from datetime import datetime
from hashlib import sha256
from http.client import HTTPException
import json
import re
import time
from urllib.error import HTTPError
from urllib.parse import urljoin
from urllib.request import Request, build_opener
from uuid import uuid4

from .wait_pages_artifact import NoRedirect

REPO = 'vomebook/search'
WORKFLOW = '.github/workflows/static.yml'
READER_BUCKET = 'vomebook/reader-assets-v2'
SEARCH_BUCKET = 'vomebook/search-data-v1'
CLAIM_PREFIX = 'reader-index/gc/pages-reader-releases/'
CURRENT = 'reader-index/v3/current.json'
SEARCH_HEAD = 'published/transition.json'
SEARCH_CURRENT = 'published/current.json'
CLAIM_LIMIT = 8192
METADATA_LIMIT = 64 * 1024
SEARCH_RECORD_LIMIT = 128 * 1024  # Matches the Search journal writer's MAX_JSON.
WAIT_SECONDS = 35 * 60
POLL_SECONDS = 10
VERIFY_STEP = 'Verify Reader publisher claim'
WAIT_STEP = 'Wait for exact Reader promotion'
REQUEST_PINS = ('reader_code_sha', 'reader_workflow_sha', 'reader_generation',
                'reader_catalog_sha256', 'search_generation', 'reader_publisher_run')
MISSING = object()


def hex_id(value, length):
    return isinstance(value, str) and re.fullmatch(rf'[0-9a-f]{{{length}}}', value) and int(value, 16) != 0


def positive(value):
    return type(value) is int and value > 0


def matches(row, **expected):
    """Match typed identity fields, not Python's loose bool/int equality."""
    return isinstance(row, dict) and all((type(actual := row.get(key, MISSING)), actual) == (type(value), value)
                                        for key, value in expected.items())


def digest_fields(row, **fields):
    return all(hex_id(row.get(key), size) for key, size in fields.items())


def complete_rows(body, more, field, message):
    rows = body[field]
    if more or not isinstance(rows, list) or not matches(body, total_count=len(rows)):
        raise ValueError(message)
    return rows


def run_identity(run, rid, attempt):
    return (matches(run, id=rid, run_attempt=attempt, head_branch='main')
            and run.get('path') in (WORKFLOW, WORKFLOW + '@refs/heads/main')
            and all(matches(run.get(key), full_name=REPO) for key in ('repository', 'head_repository')))


def validate_search_pointer(pointer):
    if (not matches(pointer, version=1, kind='search-publication-pointer')
            or pointer.keys() != {'version', 'kind', 'desired', 'previous', 'transition'}
            or not digest_fields(pointer, desired=64, transition=32)
            or (pointer['previous'] is not None and not hex_id(pointer['previous'], 64))):
        raise ValueError('Invalid Search publication pointer')
    return pointer


def validate_search_head(head):
    if (not matches(head, version=1, kind='search-transition-head')
            or head.keys() != {'version', 'kind', 'sequence', 'record', 'transition'}
            or not digest_fields(head, transition=32, record=64) or not positive(head.get('sequence'))):
        raise ValueError('Invalid Search transition head')
    return head


def search_record(bucket_raw, head):
    transition, digest = head['transition'], head['record']
    raw = bucket_raw(f'published/transitions/{transition}/{digest}.json')
    if sha256(raw).hexdigest() != digest:
        raise ValueError('Search transition journal digest differs from its head')
    record = read_object(raw)
    if not matches(record, version=1, kind='search-transition-record', transition=transition, sequence=head['sequence']):
        raise ValueError('Invalid Search transition record identity')
    return record


def validate_publisher_intent(env, reader):
    run = env.get('READER_PUBLISHER_RUN', '')
    if run != '' and (not isinstance(run, str) or not re.fullmatch(r'[1-9][0-9]{0,19}', run) or not any(reader)):
        raise ValueError('Reader publisher run requires a positive decimal ID (at most 20 digits) and a Reader refresh')


def open_hub_metadata(opener, url):
    headers = {'User-Agent': 'pages-release-proof', 'Cache-Control': 'no-cache', 'Accept-Encoding': 'identity'}
    # Follow only Hub/CDN redirects, without reading redirect bodies or sending credentials.
    for _ in range(3):
        try:
            return opener.open(Request(url, headers=headers), timeout=8)
        except HTTPError as error:
            with error:
                location = error.headers.get('Location')
                if error.code not in (301, 302, 303, 307, 308) or not location:
                    raise ValueError(f'Hub metadata unavailable: HTTP {error.code}') from None
            url = urljoin(url, location)
            if not re.fullmatch(r'https://(?:huggingface\.co|(?:[a-z0-9-]+\.)+cdn\.hf\.co)(?::443)?/[!-~]*', url):
                raise ValueError('Unexpected Hub metadata redirect') from None
    raise ValueError('Too many Hub metadata redirects')


def hub_reader(bucket):
    base = f'https://huggingface.co/buckets/{bucket}/resolve/'
    opener = build_opener(NoRedirect())

    def read(path, *, limit):
        try:
            with open_hub_metadata(opener, base + path + '?pages_check=' + uuid4().hex) as response:
                if response.status != 200 or response.headers.get('Content-Encoding', 'identity') != 'identity':
                    raise ValueError('Unexpected Hub metadata response')
                raw = response.read(limit + 1)
        except (OSError, HTTPException):
            raise ValueError('Hub metadata transport failed') from None
        if len(raw) > limit:
            raise ValueError('Oversized Hub metadata')
        return raw

    return read


def unique_object(pairs):
    value = {}
    for key, item in pairs:
        if key in value:
            raise ValueError('Duplicate key in Reader publisher evidence')
        value[key] = item
    return value


def reject_constant(_):
    raise ValueError('Non-JSON constant in Reader publisher evidence')


def read_object(raw):
    value = json.loads(raw.decode('utf-8'), object_pairs_hook=unique_object, parse_constant=reject_constant)
    if not isinstance(value, dict):
        raise ValueError('Expected a Reader publisher evidence object')
    return value


def canonical_json(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',', ':'), allow_nan=False).encode('utf-8')


def prior_receipt(raw, env):
    if raw is None or sha256(raw).hexdigest() != env.get('PROVEN_PAGES_RECEIPT_SHA'):
        raise ValueError('The proven prior public Pages receipt is missing or has changed')
    return read_object(raw)


def receipt_parent(receipt, env):
    if (receipt.get('search_generation') != env['SEARCH_INPUT_GENERATION']
            or receipt.get('reader_refresh_id') == env['READER_REFRESH_ID']):
        raise ValueError('Reader publisher requires a different live Pages release on the requested Search generation')
    parent = dict(generation=receipt.get('reader_generation'), catalog_sha256=receipt.get('reader_catalog_sha256'))
    if not digest_fields(parent, generation=64, catalog_sha256=64):
        raise ValueError('Live Pages receipt has no exact Reader parent')
    return parent


def claim_time(value):
    if not isinstance(value, str) or not re.fullmatch(
            r'[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z', value):
        raise ValueError('Reader publisher claim requires canonical UTC creation time at second precision')
    return datetime.fromisoformat(value)


def validate_claim(claim, env, reader, parent):
    operation, *pins = reader
    search, publisher = env['SEARCH_INPUT_GENERATION'], env['READER_PUBLISHER_RUN']
    request = dict(zip(REQUEST_PINS, (*pins, search, publisher)))
    stamp = claim.get('created')
    created = claim_time(stamp)
    claimed_target = claim.get('target')
    if not isinstance(claimed_target, dict) or not digest_fields(claimed_target, search_head=64):
        raise ValueError('Invalid Reader publisher Search head pin')
    target = dict(reader_generation=reader[3], reader_catalog_sha256=reader[4], search_generation=search,
                  search_head=claimed_target['search_head'])
    if target['reader_generation'] == parent['generation'] or target['reader_catalog_sha256'] == parent['catalog_sha256']:
        raise ValueError('Reader publisher target must differ from its live parent')
    expected = dict(version=1, dispatch='operator', operation=operation, workflow_sha=env['GITHUB_SHA'],
                    pipeline_run=publisher, created=stamp, parent=parent, target=target,
                    request=dict(request, reader_refresh_id=operation))
    if canonical_json(claim) != canonical_json(expected):
        raise ValueError('Reader publisher claim differs from the workflow intent or live Pages parent')
    if sha256(canonical_json([request, stamp, parent, target])).hexdigest()[:32] != operation:
        raise ValueError('Reader publisher operation digest differs from the claim pins')
    return created


def read_claim(reader_raw, reader, search):
    # Both path segments have already passed the workflow intent's hex checks.
    return reader_raw(f'{CLAIM_PREFIX}{reader[3]}/{search}.json', limit=CLAIM_LIMIT)


def check_run_identity(run, env, created):
    if (not run_identity(run, int(env['GITHUB_RUN_ID']), 1)
            or not matches(run, head_sha=env['GITHUB_SHA'], event='workflow_dispatch')
            or claim_time(run.get('created_at')) < created):
        raise ValueError('Reader publisher dispatch must be this exact Pages run and first attempt')
    owner = int(env['GITHUB_REPOSITORY_OWNER_ID'])
    if owner < 1 or not all(matches(run.get(key), id=owner) for key in ('actor', 'triggering_actor')):
        raise ValueError('Reader publisher dispatch must come from the Pages repository owner')


def check_unique_run(api, env, operation, created):
    body, more = api('/actions/workflows/static.yml/runs', dict(
        branch='main', event='workflow_dispatch', per_page=100,
        created='>=' + created.strftime('%Y-%m-%dT%H:%M:%SZ')))
    runs = complete_rows(body, more, 'workflow_runs', 'Incomplete Reader publisher dispatch inventory')
    hits = [run for run in runs if run.get('display_title') == f'reader-refresh/{operation}']
    if len(hits) != 1:
        raise ValueError('Missing or duplicate Pages runs for this Reader publisher operation')
    check_run_identity(hits[0], env, created)


def check_search(search_raw, target):
    def bucket_raw(path):
        return search_raw(path, limit=SEARCH_RECORD_LIMIT)

    raw_head = bucket_raw(SEARCH_HEAD)
    if sha256(raw_head).hexdigest() != target['search_head']:
        raise ValueError('Reader publisher Search journal head drifted')
    head = validate_search_head(read_object(raw_head))
    record = search_record(bucket_raw, head)
    state = record.get('state')
    if record.get('pending', MISSING) is not None or state not in ('complete', 'rolled-back'):
        raise ValueError('Reader publisher Search journal is not settled')
    parent = validate_search_pointer(record.get('parent_pointer'))
    expected = (parent if state == 'rolled-back' else
                dict(parent, desired=record.get('candidate'), previous=parent['desired'], transition=head['transition']))
    raw = bucket_raw(SEARCH_CURRENT)
    if (expected['desired'] != target['search_generation']
            or raw != canonical_json(expected) + b'\n' or bucket_raw(SEARCH_HEAD) != raw_head):
        raise ValueError('Reader publisher Search pointer or journal changed')


def read_current(reader_raw):
    pointer = read_object(reader_raw(CURRENT, limit=METADATA_LIMIT))
    generation, ref = pointer.get('generation'), pointer.get('catalog')
    if not hex_id(generation, 64) or not isinstance(ref, dict):
        raise ValueError('Invalid current Reader pointer')
    size, digest = ref.get('bytes'), ref.get('sha256')
    if not positive(size) or size > 8 * 1024 * 1024 or not hex_id(digest, 64):
        raise ValueError('Invalid current Reader catalog pin')
    expected = dict(bucket=READER_BUCKET, role='runtime', path=f'reader-index/v3/generations/{generation}/catalog.json',
                    bytes=size, sha256=digest)
    if canonical_json(pointer) != canonical_json(dict(version=1, kind='reader-reading-pointer', generation=generation,
                                                       catalog=expected, resources=[expected])):
        raise ValueError('Invalid current Reader pointer or resource inventory')
    return dict(generation=generation, catalog_sha256=digest)


def check_search_default(env):
    if env.get('SEARCH_DEFAULT_GENERATION') != env['SEARCH_INPUT_GENERATION']:
        raise ValueError('Pages Search repository variable differs from the exact Reader publisher request')


def verify_claim(env, reader, reader_raw, *, check_pins):
    check_search_default(env)
    raw = read_claim(reader_raw, reader, env['SEARCH_INPUT_GENERATION'])
    parent = check_pins(read_object(raw))
    if read_current(reader_raw) != parent:
        raise ValueError('Current Reader is not the proven Pages parent at publisher readiness')
    return sha256(raw).hexdigest()


def checked_claim(env, reader, reader_raw):
    raw = read_claim(reader_raw, reader, env['SEARCH_INPUT_GENERATION'])
    if sha256(raw).hexdigest() != env.get('VERIFIED_READER_CLAIM'):
        raise ValueError('Reader publisher claim changed or verification evidence is missing')
    return read_object(raw)


def reader_target(target):
    return dict(generation=target['reader_generation'], catalog_sha256=target['reader_catalog_sha256'])


def require_target(reader_raw, target):
    if read_current(reader_raw) != reader_target(target):
        raise ValueError('Exact Reader publisher target is no longer current')


def wait_for_promotion(reader_raw, parent, target, *, check_pins, clock=time.monotonic, sleep=time.sleep,
                       wait=WAIT_SECONDS):
    expected = reader_target(target)
    deadline = clock() + wait
    while clock() < deadline:
        current = read_current(reader_raw)  # Unknown state, including a 404, is terminal.
        if clock() >= deadline:
            break
        if current == expected:
            check_pins()
            require_target(reader_raw, target)
            if clock() < deadline:
                return
            break
        if current != parent:
            raise ValueError('Current Reader pointer drifted from the claimed parent and target')
        if (remaining := deadline - clock()) > 0:
            sleep(min(POLL_SECONDS, remaining))
    raise TimeoutError('Timed out waiting for exact Reader promotion')
