"""Validate Pages intent and bind Reader refreshes to the effective live release."""
from collections import Counter
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import sys
import tarfile
import time
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import Request, build_opener
from uuid import uuid4

from . import pages_reader_operator as operator
from .pages_reader_operator import (
    REPO, WORKFLOW, hex_id, positive, matches, digest_fields, complete_rows, run_identity,
    validate_search_pointer, validate_search_head,
)
from .wait_pages_artifact import NoRedirect
API = f'https://api.github.com/repos/{REPO}'
PAGES = 'https://vomebook.github.io/search/'
ENVIRONMENT = 'github-pages'
RECEIPT = 'data/pages_release_receipt.json'
SEARCH_MANIFEST = 'data/generation-manifest.json'
READER_RECEIPT = 'data/reader_v3_receipt.json'
RUN_URL = re.compile(rf'https://github\.com/{REPO}/actions/runs/([1-9][0-9]*)'
                     r'(?:/attempts/([1-9][0-9]*))?(?:/job/([1-9][0-9]*))?(?:\?attempt=([1-9][0-9]*))?')
IDS = ('run_id', 'run_attempt', 'code_proof_run_id', 'code_proof_run_attempt')
READER_INPUTS = ('READER_REFRESH_ID', 'READER_CODE_SHA', 'READER_WORKFLOW_SHA', 'READER_GENERATION', 'READER_CATALOG_SHA256')
EVENTS = ('push', 'workflow_dispatch')
PDF_OPEN = 'Check content-addressed PDF opening'
SOURCE_GATES = 'Run production Pages source gates'
CURRENT_MATRIX = 'Require exact Reader matrix and current source before deployment'
UPLOAD = ('Verify tested artifact fingerprint', 'Upload artifact')
CURRENT_UPLOAD = (*UPLOAD, 'Verify uploaded candidate fingerprint')
WAIT_ARTIFACT = 'Wait for the uploaded Pages artifact'
DEPLOY = 'Deploy to GitHub Pages'
CURRENT_DEPLOY = (WAIT_ARTIFACT, 'Check final promotion', DEPLOY, 'Read back the public Pages release')
FULL_PROOF_STEPS = {
    'legacy': {'source-checks': (SOURCE_GATES,), 'deploy': (PDF_OPEN, *UPLOAD, WAIT_ARTIFACT, CURRENT_MATRIX, DEPLOY)},
    'current': {'prepare': (SOURCE_GATES, PDF_OPEN, CURRENT_MATRIX, *CURRENT_UPLOAD), 'deploy': CURRENT_DEPLOY},
}
REFRESH_STEPS = {'prepare': ('Prove active code and Search for Reader refresh', *CURRENT_UPLOAD), 'deploy': CURRENT_DEPLOY}


def intent(env):
    sha = env.get('GITHUB_SHA')
    event = env.get('GITHUB_EVENT_NAME')
    identity = (env.get('GITHUB_REPOSITORY'), env.get('GITHUB_REF'), env.get('GITHUB_WORKFLOW_REF'),
                env.get('GITHUB_WORKFLOW_SHA'))
    if (identity != (REPO, 'refs/heads/main', f'{REPO}/{WORKFLOW}@refs/heads/main', sha)
            or not hex_id(sha, 40) or event not in EVENTS):
        raise ValueError('Invalid Pages workflow identity')
    reader = tuple(env.get(key, '') for key in READER_INPUTS)
    operator.validate_publisher_intent(env, reader)
    operation = env.get('SEARCH_TRANSITION', '')
    search = env.get('SEARCH_INPUT_GENERATION', '')
    if search and (event != 'workflow_dispatch' or not hex_id(search, 64)):
        raise ValueError('Invalid explicit Search generation')
    if any(reader):
        if (env.get('GITHUB_RUN_ATTEMPT') != '1' or operation or not search or reader[2] != sha
                or not all(hex_id(value, size) for value, size in zip(reader, (32, 40, 40, 64, 64)))):
            raise ValueError('Incomplete, mixed or mismatched Reader refresh intent')
        return reader
    if operation and (not hex_id(operation, 32) or not search):
        raise ValueError('Search transition requires an exact operation ID and explicit generation')
    return None


def success(row):
    return matches(row, status='completed', conclusion='success')


def jobs_for(api, rid, attempt):
    body, more = api(f'/actions/runs/{rid}/attempts/{attempt}/jobs', {'per_page': 50})
    message = 'Incomplete Actions job evidence'
    jobs = complete_rows(body, more, 'jobs', message)
    by_name = {job['name']: job for job in jobs}
    if (len(by_name) != len(jobs) or not all(matches(job, run_id=rid, run_attempt=attempt)
                                             and positive(job.get('id')) for job in jobs)):
        raise ValueError(message)
    return by_name


def checked_run(api, rid, attempt, sha):
    run, _ = api(f'/actions/runs/{rid}/attempts/{attempt}', {})
    if (not run_identity(run, rid, attempt) or not success(run) or run.get('head_sha') != sha
            or run.get('event') not in EVENTS):
        raise ValueError('Not a successful exact Pages run attempt')
    return run


def steps_passed(job, sha, *names):
    if not matches(job, status='completed', conclusion='success', head_sha=sha):
        return False
    steps = Counter((step['name'], success(step)) for step in job['steps'] if step['name'] in names)
    return steps == {(name, True): 1 for name in names}


def check_operator_steps(api, own, sha):
    prepare = jobs_for(api, *own).get('prepare')
    if not steps_passed(prepare, sha, operator.VERIFY_STEP, operator.WAIT_STEP):
        raise ValueError('Missing successful Reader publisher verify and wait steps on this exact Pages attempt')


def shape(jobs):
    for layout, required in FULL_PROOF_STEPS.items():
        if jobs.keys() == required.keys():
            return layout
    raise ValueError('Unknown Pages workflow job layout')


def proof_steps(jobs, sha, required):
    return all(steps_passed(jobs[name], sha, *steps) for name, steps in required.items())


def exact_full_proof(run, jobs, *, legacy_push=False):
    if run['run_attempt'] != 1:
        raise ValueError('Reader refresh requires a first-attempt full-code proof')
    layout = shape(jobs)
    if (layout == 'legacy' and legacy_push and run['event'] != 'push'
            or layout == 'current' and run['display_title'].startswith('reader-refresh/')
            or not proof_steps(jobs, run['head_sha'], FULL_PROOF_STEPS[layout])):
        raise ValueError('Missing exact full-code Pages gates')
    return run['id'], run['run_attempt']


def deployment_association(status):
    # Only accept GitHub-generated, repo-local Actions URLs. Never follow URLs
    # provided by a deployment record or send a token to an unpinned host.
    message = 'Missing or ambiguous Pages deployment Actions association'
    links = [match.groups() for key in ('log_url', 'target_url') if (match := RUN_URL.fullmatch(status.get(key) or ''))]
    if not links:
        raise ValueError(message)

    def unique(ids):
        values = set(map(int, filter(None, ids)))
        if len(values) > 1:
            raise ValueError(message)
        return next(iter(values), None)

    runs, paths, jobs, queries = zip(*links)
    return unique(runs), unique((*paths, *queries)), unique(jobs)


def deployment_run(api, deployment, status, message):
    rid, attempt, jid = deployment_association(status)
    if jid is not None:
        job, _ = api(f'/actions/jobs/{jid}', {})
        observed = job.get('run_attempt')
        if (not matches(job, id=jid, run_id=rid, name='deploy', head_sha=deployment['sha'])
                or not positive(observed) or attempt not in (None, observed)):
            raise ValueError(message)
        attempt = observed
    return rid, attempt, jid


def effective_deployment(api, own=None):
    # Deployment history is newest first. The locked job's own environment
    # record may already exist, but any other in-flight promotion is unsafe.
    for page in range(1, 4):
        deployments, more = api('/deployments', {'environment': ENVIRONMENT, 'per_page': 30, 'page': page})
        for deployment in deployments:
            did = deployment.get('id')
            if (not positive(did) or deployment.get('environment') != ENVIRONMENT
                    or not hex_id(deployment.get('sha'), 40)):
                raise ValueError('Invalid GitHub Pages deployment identity')
            statuses, has_next = api(f'/deployments/{did}/statuses', {'per_page': 30})
            latest = next(iter(statuses), {})
            state = latest.get('state')
            if state == 'success':
                if latest.get('environment') != ENVIRONMENT:
                    raise ValueError('Unexpected Pages deployment status environment')
                return deployment, latest
            if not has_next and not any(s.get('state') == 'success' for s in statuses):
                if state in ('error', 'failure'):
                    continue
                if state in ('in_progress', 'pending', 'queued') and own:
                    rid, attempt, _ = deployment_run(api, deployment, latest,
                                                     'Pending deployment job does not match this promotion')
                    if (rid, attempt or 1) == own:
                        continue
            raise ValueError('Cannot prove which GitHub Pages deployment is live')
        if not more:
            break
    raise ValueError('No effective GitHub Pages deployment found')


def associated_run(api, deployment, status):
    rid, attempt, jid = deployment_run(api, deployment, status, 'Deployment job does not match its run attempt')
    if attempt is None:
        # A plain run URL cannot disambiguate a rerun.
        run, _ = api(f'/actions/runs/{rid}', {})
        if not matches(run, id=rid, run_attempt=1):
            raise ValueError('Deployment URL does not identify an exact run attempt')
        attempt = 1
    run = checked_run(api, rid, attempt, deployment['sha'])
    jobs = jobs_for(api, rid, attempt)
    deploy = jobs.get('deploy')
    if not steps_passed(deploy, deployment['sha'], DEPLOY) or jid not in (None, deploy['id']):
        raise ValueError('Deployment is not associated with the exact successful Pages deploy job')
    return run, jobs


def validate_receipt(receipt):
    if (not matches(receipt, version=1) or not all(positive(receipt.get(key)) for key in IDS)
            or receipt.get('event') not in EVENTS
            or not digest_fields(receipt, code_sha=40, workflow_sha=40, search_generation=64)):
        raise ValueError('Invalid Pages release receipt')
    ref = receipt['reader_refresh_id']
    reader = receipt['reader_generation'], receipt['reader_catalog_sha256']
    if (reader != (None, None) and not all(hex_id(value, 64) for value in reader)):
        raise ValueError('Invalid Pages receipt Reader data')
    if ref is None:
        if not matches(receipt, code_sha=receipt['workflow_sha'], code_proof_run_id=receipt['run_id'],
                       code_proof_run_attempt=receipt['run_attempt']):
            raise ValueError('Full release must carry its own exact code proof')
    elif (not hex_id(ref, 32) or reader == (None, None)
          or not matches(receipt, event='workflow_dispatch', run_attempt=1, code_proof_run_attempt=1)
          or receipt['code_proof_run_id'] == receipt['run_id']):
        raise ValueError('Invalid Reader refresh provenance')


def legacy_proof(api, sha, run, jobs):
    exact_full_proof(run, jobs)
    if run['event'] == 'push':
        return run['id'], run['run_attempt']
    # A legacy manually dispatched deployment must also have exact push proof.
    body, more = api('/actions/workflows/static.yml/runs', {
        'head_sha': sha, 'branch': 'main', 'event': 'push', 'status': 'success', 'per_page': 30})
    rows = complete_rows(body, more, 'workflow_runs', 'Incomplete legacy Pages push evidence')
    for candidate in rows:
        rid, attempt = candidate['id'], candidate['run_attempt']
        if not positive(rid) or not positive(attempt):
            raise ValueError('Invalid legacy Pages push identity')
        push = checked_run(api, rid, attempt, sha)
        return exact_full_proof(push, jobs_for(api, rid, attempt), legacy_push=True)
    raise ValueError('Legacy deployed code has no exact successful push proof')


def check_search_promotion(bucket_raw, env, selected):
    """Gate defaults on published intent; only actual dispatch inputs override it."""
    explicit = env.get('SEARCH_INPUT_GENERATION')
    operation = env.get('SEARCH_TRANSITION')
    if explicit and explicit != selected:
        raise ValueError('Built Search differs from the explicit dispatch generation')
    if not operation:
        # An explicit manual rollback overrides the desired generation.
        if not explicit:
            pointer = validate_search_pointer(operator.read_object(bucket_raw(operator.SEARCH_CURRENT)))
            if pointer['desired'] != selected:
                raise ValueError('Built Search is stale against the published desired generation')
        return

    raw_head = bucket_raw(operator.SEARCH_HEAD)
    record = operator.search_record(bucket_raw, validate_search_head(operator.read_object(raw_head)))
    pending = record.get('pending')
    if (not matches(pending, site='pages', operation_id=operation, expected_revision=env['GITHUB_SHA'])
            or not digest_fields(pending, write_claim=32) or pending.get('operation') not in ('apply', 'rollback')):
        raise ValueError('No matching claimed Pages operation in the Search transition journal')
    target = (record.get('candidate') if pending['operation'] == 'apply'
              else validate_search_pointer(record.get('parent_pointer'))['desired'])
    if not hex_id(target, 64) or target != selected or bucket_raw(operator.SEARCH_HEAD) != raw_head:
        raise ValueError('Search transition target or active journal changed')


def check_search_manifest(manifest, search):
    if not matches(manifest, version=1, kind='search-snapshot-local', generation=search):
        raise ValueError('Live Pages Search generation differs from the requested generation')


def observe_live(api, public, sha, search, own=None):
    deployment, status = effective_deployment(api, own)
    run, jobs = associated_run(api, deployment, status)
    if shape(jobs) == 'legacy':
        if run['head_sha'] != sha or public(RECEIPT, missing=True) is not None:
            raise ValueError('Legacy live release does not match requested code')
        proof = legacy_proof(api, sha, run, jobs)
    else:
        receipt = public(RECEIPT)
        validate_receipt(receipt)
        if not matches(receipt, run_id=run['id'], run_attempt=run['run_attempt'], workflow_sha=run['head_sha'],
                       event=run['event'], code_sha=sha, search_generation=search):
            raise ValueError('Public receipt differs from the effective deployment or requested code/Search')
        refresh_id = receipt['reader_refresh_id']
        if refresh_id is None:
            proof = exact_full_proof(run, jobs)
        else:
            if (run['display_title'] != f'reader-refresh/{refresh_id}'
                    or not proof_steps(jobs, run['head_sha'], REFRESH_STEPS)):
                raise ValueError('Incomplete deployed Reader refresh evidence')
            rid, attempt = receipt['code_proof_run_id'], receipt['code_proof_run_attempt']
            full = checked_run(api, rid, attempt, sha)
            proof = exact_full_proof(full, jobs_for(api, rid, attempt), legacy_push=True)
    check_search_manifest(public(SEARCH_MANIFEST), search)
    return proof


def wait_for_public(public_raw, release, reader, manifest_sha256, *, sleep=time.sleep, attempts=12):
    """Allow propagation lag but never report success for a different release."""
    validate_receipt(release)
    for attempt in range(attempts):
        try:
            if json.loads(public_raw(RECEIPT)) != release or json.loads(public_raw(READER_RECEIPT)) != reader:
                raise ValueError('Public Pages receipt not yet current')
            manifest = public_raw(SEARCH_MANIFEST)
            if sha256(manifest).hexdigest() != manifest_sha256:
                raise ValueError('Public Search manifest bytes not yet current')
            check_search_manifest(json.loads(manifest), release['search_generation'])
            return
        except (OSError, ValueError):
            if attempt + 1 < attempts:
                sleep(5)
    raise RuntimeError('Exact Pages release not visible after deployment')


def release_receipt(env, search, active, proof):
    reader = intent(env)
    run = int(env['GITHUB_RUN_ID']), int(env['GITHUB_RUN_ATTEMPT'])
    workflow_sha = env['GITHUB_SHA']
    if type(active.get('active')) is not bool:
        raise ValueError('Missing Reader build receipt')
    generation, catalog = (active['generation'], active['catalog_sha256']) if active['active'] else (None, None)
    expected_search = env.get('SEARCH_INPUT_GENERATION') or search
    expected_reader = reader[3:] if reader else (generation, catalog)
    if (search, (generation, catalog)) != (expected_search, expected_reader):
        raise ValueError('Built data differs from Pages dispatch intent')
    receipt = dict(version=1, workflow_sha=workflow_sha, code_sha=reader[1] if reader else workflow_sha,
                   run_id=run[0], run_attempt=run[1], event=env['GITHUB_EVENT_NAME'],
                   reader_refresh_id=reader[0] if reader else None, search_generation=search,
                   reader_generation=generation, reader_catalog_sha256=catalog,
                   code_proof_run_id=(proof or run)[0], code_proof_run_attempt=(proof or run)[1])
    validate_receipt(receipt)
    return receipt


def main():
    env = os.environ
    reader = intent(env)
    publisher = bool(env.get('READER_PUBLISHER_RUN'))
    opener = build_opener(NoRedirect())
    search_raw = operator.hub_reader(operator.SEARCH_BUCKET)
    headers = {'User-Agent': 'pages-release-proof', 'Cache-Control': 'no-cache', 'Accept': 'application/json'}

    def get(url, *, api=False, missing=False):
        request = Request(url, headers={**headers, **({'Authorization': 'Bearer ' + env['GH_TOKEN'],
                          'Accept': 'application/vnd.github+json'} if api else {})})
        try:
            with opener.open(request, timeout=8) as response:
                raw = response.read(2 * 1024 * 1024 + 1)
                if len(raw) > 2 * 1024 * 1024:
                    raise ValueError('Oversized Pages evidence')
                return raw, 'rel="next"' in response.headers.get('Link', '')
        except HTTPError as error:
            if missing and error.code == 404:
                return None, False
            raise

    def api(path, params):
        raw, more = get(API + path + ('?' + urlencode(params) if params else ''), api=True)
        return json.loads(raw), more

    def public_raw(path, missing=False):
        return get(PAGES + path + '?pages_check=' + uuid4().hex, missing=missing)[0]

    def public(path, missing=False):
        raw = public_raw(path, missing)
        return None if raw is None else json.loads(raw)

    def bucket_raw(path):
        return search_raw(path, limit=operator.SEARCH_RECORD_LIMIT)

    def live(own=None, evidence=None):
        def proof_public(path, missing=False):
            if path != RECEIPT:
                return public(path, missing)
            raw = public_raw(path, missing)
            if raw is None:
                return None
            if own is not None:
                # The deployment proof itself must use the same prior receipt.
                return operator.prior_receipt(raw, env)
            evidence['pages_receipt_sha'] = sha256(raw).hexdigest()
            return operator.read_object(raw)

        return observe_live(api, proof_public if publisher else public, reader[1], env['SEARCH_INPUT_GENERATION'], own)

    def publisher_gate(phase, own=None):
        reader_raw = operator.hub_reader(operator.READER_BUCKET)

        def check_pins(claim):
            parent = operator.receipt_parent(operator.prior_receipt(public_raw(RECEIPT), env), env)
            created = operator.validate_claim(claim, env, reader, parent)
            operator.check_unique_run(api, env, reader[0], created)
            operator.check_search(search_raw, claim['target'])
            return parent

        if phase == 'verify-reader-publisher':
            output(claim_sha=operator.verify_claim(env, reader, reader_raw, check_pins=check_pins))
            print('Exact Reader publisher claim verified; current Reader is still the proven Pages parent')
        elif phase == 'wait-reader-promotion':
            claim = operator.checked_claim(env, reader, reader_raw)
            operator.wait_for_promotion(reader_raw, claim['parent'], claim['target'],
                                        check_pins=lambda: check_pins(operator.checked_claim(env, reader, reader_raw)))
            print('Exact claimed Reader target is current')
        else:
            operator.check_search_default(env)
            check_operator_steps(api, own, env['GITHUB_SHA'])
            claim = operator.checked_claim(env, reader, reader_raw)
            check_pins(claim)
            operator.require_target(reader_raw, claim['target'])

    def prove():
        evidence = {}
        rid, attempt = live(evidence=evidence)
        output(run_id=rid, run_attempt=attempt, **evidence)
        print(f'Exact live Pages code proved by full run {rid}, attempt {attempt}')

    def output(**fields):
        with open(env['GITHUB_OUTPUT'], 'a', encoding='utf-8') as out:
            for key, value in fields.items():
                print(f'{key}={value}', file=out)

    def record(site):
        root = Path(site)
        proof = (int(env['CODE_PROOF_RUN_ID']), int(env['CODE_PROOF_RUN_ATTEMPT'])) if reader else None
        search = json.loads((root / SEARCH_MANIFEST).read_bytes())['generation']
        active = json.loads((root / READER_RECEIPT).read_bytes())
        receipt = release_receipt(env, search, active, proof)
        (root / RECEIPT).write_text(json.dumps(receipt, sort_keys=True) + '\n', encoding='utf-8')

    def export(tar):
        # Read metadata from the very archive just checked against the tested
        # fingerprint. The locked job need not download that archive again.
        with tarfile.open(tar, 'r:') as archive:
            def read(path):
                entry = archive.getmember('./' + path)
                if not entry.isreg() or entry.size > 16 * 1024:
                    raise ValueError('Invalid receipt entry in verified Pages artifact')
                with archive.extractfile(entry) as stream:
                    return json.dumps(json.load(stream), separators=(',', ':'))

            with archive.extractfile('./' + SEARCH_MANIFEST) as stream:
                manifest_sha = sha256(stream.read()).hexdigest()
            output(release=read(RECEIPT), reader_receipt=read(READER_RECEIPT), search_manifest_sha=manifest_sha)

    def promote():
        candidate = json.loads(env['BUILT_RELEASE'])
        validate_receipt(candidate)
        own = int(env['GITHUB_RUN_ID']), int(env['GITHUB_RUN_ATTEMPT'])
        proof = live(own) if reader else None
        if candidate != release_receipt(env, candidate['search_generation'], json.loads(env['BUILT_READER_RECEIPT']), proof):
            raise ValueError('Promotion proof differs from the tested candidate')
        if publisher:
            publisher_gate('promote', own)
        elif not reader:
            check_search_promotion(bucket_raw, env, candidate['search_generation'])
        print('Pages release receipt and promotion intent verified')

    def readback():
        wait_for_public(public_raw, json.loads(env['BUILT_RELEASE']), json.loads(env['BUILT_READER_RECEIPT']),
                        env['BUILT_SEARCH_MANIFEST_SHA'])
        print('Exact public Pages release, Reader receipt and Search generation are visible')

    match sys.argv[1:]:
        case ['intent']:
            output(reader=str(bool(reader)).lower(), code_sha=reader[1] if reader else env['GITHUB_SHA'])
        case ['prove'] if reader:
            prove()
        case ['verify-reader-publisher' | 'wait-reader-promotion' as phase] if publisher:
            publisher_gate(phase)
        case ['record', site]:
            record(site)
        case ['export', tar]:
            export(tar)
        case ['promote']:
            promote()
        case ['readback']:
            readback()
        case _:
            raise ValueError('Expected intent | prove | verify-reader-publisher | wait-reader-promotion | '
                             'record SITE | export TAR | promote | readback')


if __name__ == '__main__':
    main()
