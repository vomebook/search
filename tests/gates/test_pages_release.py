from contextlib import redirect_stdout
from copy import deepcopy
from hashlib import sha256
from io import BytesIO, StringIO
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlsplit

from scripts.ci import pages_reader_operator as operator, pages_release
from scripts.ci.pages_release import (
    READER_INPUTS, READER_RECEIPT, RECEIPT, SEARCH_MANIFEST,
    check_search_promotion, intent, observe_live, release_receipt, wait_for_public,
)

CODE = 'a' * 40
WORKFLOW = 'b' * 40
SEARCH = 'c' * 64
GENERATION = 'd' * 64
CATALOG = 'e' * 64
REFRESH = 'f' * 32
REPO = 'vomebook/search'
FULL_PREP = ('Run production Pages source gates', 'Check content-addressed PDF opening',
             'Require exact Reader matrix and current source before deployment')
UPLOAD = ('Verify tested artifact fingerprint', 'Upload artifact', 'Verify uploaded candidate fingerprint')
DEPLOY = ('Wait for the uploaded Pages artifact', 'Check final promotion', 'Deploy to GitHub Pages',
          'Read back the public Pages release')
LEGACY_DEPLOY = ('Check content-addressed PDF opening', 'Verify tested artifact fingerprint', 'Upload artifact',
                 'Wait for the uploaded Pages artifact', 'Require exact Reader matrix and current source before deployment',
                 'Deploy to GitHub Pages')


def env(*, reader=False, event='push', attempt=1, rid=10):
    sha = WORKFLOW if reader else CODE
    values = dict(GITHUB_SHA=sha, GITHUB_WORKFLOW_SHA=sha, GITHUB_REPOSITORY=REPO, GITHUB_REF='refs/heads/main',
                  GITHUB_WORKFLOW_REF=f'{REPO}/.github/workflows/static.yml@refs/heads/main',
                  GITHUB_EVENT_NAME='workflow_dispatch' if reader else event,
                  GITHUB_RUN_ATTEMPT=str(attempt), GITHUB_RUN_ID=str(rid))
    if reader:
        values.update(zip(READER_INPUTS, (REFRESH, CODE, WORKFLOW, GENERATION, CATALOG)))
        values['SEARCH_INPUT_GENERATION'] = SEARCH
    return values


def passed(**fields):
    return dict(status='completed', conclusion='success', **fields)


def manifest(generation=SEARCH):
    return dict(version=1, kind='search-snapshot-local', generation=generation)


def pointer(desired=SEARCH):
    return dict(version=1, kind='search-publication-pointer', desired=desired, previous='1' * 64,
                transition='2' * 32)


class Fixture:
    def __init__(self):
        self.data = {SEARCH_MANIFEST: manifest()}
        self.responses = {}
        self.calls = []
        self.deployments = []
        self.responses['/deployments'] = self.deployments, False

    def require_run(self, rid, *, sha=CODE, attempt=1, event='push', legacy=False, refresh=False):
        run = self.responses[f'/actions/runs/{rid}/attempts/{attempt}'] = (passed(
            id=rid, run_attempt=attempt, head_sha=sha, head_branch='main', event=event,
            path='.github/workflows/static.yml', repository={'full_name': REPO}, head_repository={'full_name': REPO},
            display_title=f'reader-refresh/{REFRESH}' if refresh else 'Deploy static content to Pages'), False)
        self.responses[f'/actions/runs/{rid}'] = run
        groups = {'source-checks': FULL_PREP[:1], 'deploy': LEGACY_DEPLOY} if legacy else {
            'prepare': (('Prove active code and Search for Reader refresh',) if refresh else FULL_PREP) + UPLOAD,
            'deploy': DEPLOY,
        }
        jobs = {}
        for index, (name, step_names) in enumerate(groups.items(), start=1):
            job = jobs[name] = passed(id=rid * 100 + index, run_id=rid, run_attempt=attempt, name=name, head_sha=sha,
                                      steps=[passed(name=step) for step in step_names])
            self.responses[f'/actions/jobs/{job["id"]}'] = job, False
        self.responses[f'/actions/runs/{rid}/attempts/{attempt}/jobs'] = (dict(jobs=list(jobs.values()), total_count=2), False)
        return jobs

    def deployment(self, did, job, state='success'):
        self.deployments.insert(0, dict(id=did, sha=job['head_sha'], environment='github-pages'))
        log = f'https://github.com/{REPO}/actions/runs/{job["run_id"]}/job/{job["id"]}'
        status = dict(environment='github-pages', state=state, log_url=log)
        self.responses[f'/deployments/{did}/statuses'] = [status], False
        return status

    def api(self, path, params):
        self.calls.append(path)
        return self.responses[path]

    def public(self, path, missing=False):
        return self.data.get(path) if missing else self.data[path]

    def prove(self, sha=CODE, search=SEARCH):
        return observe_live(self.api, self.public, sha, search)


class PagesReleaseTests(unittest.TestCase):
    def test_reader_intent_requires_all_fields_and_exact_first_attempt_workflow(self):
        good = env(reader=True)
        self.assertEqual(intent(good), (REFRESH, CODE, WORKFLOW, GENERATION, CATALOG))
        for name in (*READER_INPUTS, 'SEARCH_INPUT_GENERATION'):
            with self.subTest(name=name), self.assertRaises(ValueError):
                intent({**good, name: ''})
        for bad in (dict(GITHUB_SHA=CODE, GITHUB_WORKFLOW_SHA=CODE), dict(GITHUB_WORKFLOW_SHA=CODE),
                    dict(SEARCH_TRANSITION=REFRESH), dict(READER_GENERATION='X' * 64), dict(GITHUB_RUN_ATTEMPT='2'),
                    dict(GITHUB_REF='refs/heads/other'), dict(GITHUB_EVENT_NAME='push')):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                intent({**good, **bad})

    def test_full_dispatch_explicit_search_and_transition_are_not_reader_mode(self):
        normal = env(event='workflow_dispatch', attempt=2)
        self.assertIsNone(intent(normal))
        self.assertIsNone(intent({**normal, 'SEARCH_INPUT_GENERATION': SEARCH}))
        self.assertIsNone(intent({**normal, 'SEARCH_INPUT_GENERATION': SEARCH, 'SEARCH_TRANSITION': REFRESH}))
        with self.assertRaises(ValueError):
            intent({**normal, 'SEARCH_TRANSITION': REFRESH})
        with self.assertRaises(ValueError):
            intent({**normal, 'SEARCH_INPUT_GENERATION': 'Z' * 64})

    def test_unpinned_push_and_dispatch_match_current_desired_but_manual_override_is_explicit(self):
        current = pointer()

        def bucket(path):
            self.assertEqual(path, 'published/current.json')
            return json.dumps(current).encode()

        for event in ('push', 'workflow_dispatch'):
            check_search_promotion(bucket, env(event=event), SEARCH)
            with self.assertRaisesRegex(ValueError, 'stale against'):
                check_search_promotion(bucket, env(event=event), '4' * 64)
        override = {**env(event='workflow_dispatch'), 'SEARCH_INPUT_GENERATION': '4' * 64}
        check_search_promotion(None, override, '4' * 64)
        with self.assertRaisesRegex(ValueError, 'explicit dispatch'):
            check_search_promotion(None, override, SEARCH)

    def test_search_apply_and_rollback_require_exact_active_digest_bound_journal_claim(self):
        transition = '3' * 32
        head = dict(version=1, kind='search-transition-head', transition=transition, sequence=31)
        record = dict(version=1, kind='search-transition-record', transition=transition, sequence=31,
                      candidate=SEARCH, parent_pointer=pointer('4' * 64),
                      pending=dict(site='pages', operation_id=REFRESH, operation='apply',
                                   expected_revision=CODE, write_claim='5' * 32))
        values = {**env(event='workflow_dispatch'), 'SEARCH_INPUT_GENERATION': SEARCH, 'SEARCH_TRANSITION': REFRESH}

        def bucket_for(record, *, corrupt=False, newer_head=False):
            raw = json.dumps(record).encode()
            digest = sha256(raw).hexdigest()
            heads = 0

            def bucket(path):
                nonlocal heads
                if path == 'published/transition.json':
                    heads += 1
                    return json.dumps({**head, 'record': digest, 'sequence': 32 if newer_head and heads > 1 else 31}).encode()
                self.assertEqual(path, f'published/transitions/{transition}/{digest}.json')
                return raw + (b' ' if corrupt else b'')

            return bucket

        check_search_promotion(bucket_for(record), values, SEARCH)
        rollback = {**record, 'pending': {**record['pending'], 'operation': 'rollback'}}
        check_search_promotion(bucket_for(rollback), {**values, 'SEARCH_INPUT_GENERATION': '4' * 64}, '4' * 64)
        with self.assertRaisesRegex(ValueError, 'target or active journal changed'):
            check_search_promotion(bucket_for(rollback), values, SEARCH)
        for bad in (None, {**record['pending'], 'site': 'space'}, {**record['pending'], 'write_claim': None},
                    {**record['pending'], 'operation_id': '6' * 32}, {**record['pending'], 'expected_revision': WORKFLOW}):
            with self.subTest(bad=bad), self.assertRaisesRegex(ValueError, 'No matching claimed Pages operation'):
                check_search_promotion(bucket_for({**record, 'pending': bad}), values, SEARCH)
        with self.assertRaisesRegex(ValueError, 'journal digest'):
            check_search_promotion(bucket_for(record, corrupt=True), values, SEARCH)
        with self.assertRaisesRegex(ValueError, 'target or active journal changed'):
            check_search_promotion(bucket_for(record, newer_head=True), values, SEARCH)

    def test_bootstrap_uses_actual_legacy_deployment_not_new_main_or_candidate_ci(self):
        f = Fixture()
        older = f.require_run(9, sha='1' * 40, legacy=True)
        active = f.require_run(10, legacy=True)
        candidate = f.require_run(12, sha=WORKFLOW)
        f.deployment(4, older['deploy'])
        f.deployment(5, active['deploy'])
        f.deployment(6, candidate['deploy'], state='failure')
        self.assertEqual(f.prove(), (10, 1))
        self.assertNotIn('/git/ref/heads/main', f.calls)
        self.assertNotIn('/actions/runs/12/attempts/1', f.calls)
        with self.assertRaises(ValueError):
            f.prove(WORKFLOW)

    def test_legacy_dispatch_needs_separate_exact_first_attempt_push(self):
        f = Fixture()
        active = f.require_run(10, event='workflow_dispatch', legacy=True)
        f.deployment(5, active['deploy'])
        listing = {'total_count': 0, 'workflow_runs': []}
        f.responses['/actions/workflows/static.yml/runs'] = listing, False
        with self.assertRaisesRegex(ValueError, 'no exact successful push'):
            f.prove()
        for attempt in (1, 2):
            f.require_run(9, attempt=attempt, legacy=True)
            listing.update(total_count=1, workflow_runs=[{'id': 9, 'run_attempt': attempt}])
            if attempt == 1:
                self.assertEqual(f.prove(), (9, 1))
            else:
                with self.assertRaisesRegex(ValueError, 'first-attempt'):
                    f.prove()

    def test_active_full_release_binds_same_receipt_and_prepare_readback(self):
        for attempt in (1, 2):
            f = Fixture()
            active = f.require_run(10, attempt=attempt)
            f.deployment(5, active['deploy'])
            f.data[RECEIPT] = release_receipt(env(attempt=attempt), SEARCH, {'active': False}, None)
            if attempt == 2:
                with self.assertRaisesRegex(ValueError, 'first-attempt'):
                    f.prove()
                continue
            self.assertEqual(f.prove(), (10, 1))
            upload = active['prepare']['steps'].pop()
            active['deploy']['steps'].append(upload)
            with self.assertRaisesRegex(ValueError, 'full-code Pages gates'):
                f.prove()

    def test_post_cutover_reader_resolves_exact_original_full_code(self):
        f = Fixture()
        source = f.require_run(10)
        active = f.require_run(11, sha=WORKFLOW, event='workflow_dispatch', refresh=True)
        f.deployment(7, active['deploy'])
        receipt = release_receipt(env(reader=True, rid=11), SEARCH,
                                  dict(active=True, generation=GENERATION, catalog_sha256=CATALOG), (10, 1))
        self.assertEqual(receipt['code_sha'], CODE)
        self.assertEqual(receipt['workflow_sha'], WORKFLOW)
        f.data[RECEIPT] = receipt
        self.assertEqual(f.prove(), (10, 1))
        for bad in (dict(run_id=10), dict(workflow_sha=CODE), dict(event='push'),
                    dict(reader_refresh_id='1' * 32), dict(code_proof_run_attempt=2), dict(code_proof_run_id=11)):
            f.data[RECEIPT] = {**receipt, **bad}
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                f.prove()
        f.data[RECEIPT] = receipt
        f.data[SEARCH_MANIFEST] = manifest('a' * 64)
        with self.assertRaisesRegex(ValueError, 'Live Pages Search'):
            f.prove()
        f.data[SEARCH_MANIFEST] = manifest()
        source['prepare']['steps'][1]['conclusion'] = 'skipped'
        with self.assertRaisesRegex(ValueError, 'full-code Pages gates'):
            f.prove()

    def test_stale_or_ambiguous_deployment_does_not_fall_back(self):
        f = Fixture()
        legacy = f.require_run(10, legacy=True)
        f.deployment(5, legacy['deploy'])
        current = f.require_run(11)
        status = f.deployment(6, current['deploy'])
        f.data[RECEIPT] = release_receipt(env(), SEARCH, {'active': False}, None)
        with self.assertRaisesRegex(ValueError, 'Public receipt differs'):
            f.prove()
        status['log_url'] = f'https://github.com/{REPO}/actions/runs/11/job/{current["prepare"]["id"]}'
        with self.assertRaisesRegex(ValueError, 'Deployment job does not match'):
            f.prove()
        status['state'] = 'inactive'
        with self.assertRaisesRegex(ValueError, 'Cannot prove'):
            f.prove()

    def test_only_this_locked_promotion_may_skip_its_pending_deployment(self):
        f = Fixture()
        live = f.require_run(10, legacy=True)
        queued = f.require_run(11, sha=WORKFLOW, event='workflow_dispatch', refresh=True)
        f.deployment(5, live['deploy'])
        f.deployment(6, queued['deploy'], state='in_progress')
        with self.assertRaisesRegex(ValueError, 'Cannot prove'):
            f.prove()
        with self.assertRaisesRegex(ValueError, 'Cannot prove'):
            observe_live(f.api, f.public, CODE, SEARCH, own=(12, 1))
        self.assertEqual(observe_live(f.api, f.public, CODE, SEARCH, own=(11, 1)), (10, 1))
        queued['deploy']['run_attempt'] = True
        with self.assertRaisesRegex(ValueError, 'Pending deployment job does not match'):
            observe_live(f.api, f.public, CODE, SEARCH, own=(11, 1))

    def test_public_readback_retries_and_requires_all_three_identities(self):
        receipt = release_receipt(env(), SEARCH, {'active': False}, None)
        reader = dict(active=False, sidecar_sha256='1' * 64)
        correct = {RECEIPT: receipt, READER_RECEIPT: reader, SEARCH_MANIFEST: manifest()}
        manifest_sha = sha256(json.dumps(correct[SEARCH_MANIFEST]).encode()).hexdigest()
        for path, wrong in ((RECEIPT, {**receipt, 'run_id': 8}), (READER_RECEIPT, {'active': True}),
                            (SEARCH_MANIFEST, manifest('1' * 64)), (SEARCH_MANIFEST, {**manifest(), 'altered': True})):
            f = Fixture()
            f.data = deepcopy(correct)
            f.data[path] = wrong

            def raw(path):
                return json.dumps(f.public(path)).encode()

            with self.subTest(path=path), self.assertRaisesRegex(RuntimeError, 'not visible'):
                wait_for_public(raw, receipt, reader, manifest_sha, sleep=lambda _: None, attempts=2)
            wait_for_public(raw, receipt, reader, manifest_sha, sleep=lambda _: f.data.update(correct), attempts=2)


class OperatorFixture(Fixture):
    parent = dict(generation='1' * 64, catalog_sha256='2' * 64)
    claim_path = f'{operator.CLAIM_PREFIX}{GENERATION}/{SEARCH}.json'
    reader_base = f'https://huggingface.co/buckets/{operator.READER_BUCKET}/resolve/'
    search_base = f'https://huggingface.co/buckets/{operator.SEARCH_BUCKET}/resolve/'

    def __init__(self, *, search_state='complete', record_fields=None):
        super().__init__()
        self.values = dict(env(reader=True, rid=12), READER_PUBLISHER_RUN='1234567890', SEARCH_DEFAULT_GENERATION=SEARCH,
                           GITHUB_REPOSITORY_OWNER_ID='42')
        self.deployment(5, self.require_run(10)['deploy'])
        self.data[RECEIPT] = release_receipt(env(), SEARCH, dict(active=True, **self.parent), None)
        self.jobs = self.require_run(12, sha=WORKFLOW, event='workflow_dispatch', refresh=True)
        same_run = self.responses['/actions/runs/12'][0]
        same_run.update(created_at='2026-12-06T02:00:01Z', actor={'id': 42}, triggering_actor={'id': 42})
        self.listing = dict(workflow_runs=[same_run], total_count=1)
        self.responses['/actions/workflows/static.yml/runs'] = self.listing, False
        self.jobs['prepare']['steps'][1:1] = [passed(name=operator.VERIFY_STEP), passed(name=operator.WAIT_STEP)]
        transition = '3' * 32
        parent = pointer('4' * 64 if search_state == 'complete' else SEARCH)
        current = dict(parent, desired=SEARCH, previous=parent['desired'], transition=transition) \
            if search_state == 'complete' else parent
        journal = dict(version=1, kind='search-transition-record', transition=transition, sequence=1,
                       candidate=SEARCH if search_state == 'complete' else '4' * 64,
                       parent_pointer=parent, pending=None, state=search_state)
        journal.update(record_fields or {})
        raw = json.dumps(journal, separators=(',', ':'), sort_keys=True).encode() + b'\n'
        record_digest = sha256(raw).hexdigest()
        self.record_url = f'{self.search_base}published/transitions/{transition}/{record_digest}.json'
        head = dict(version=1, kind='search-transition-head', record=record_digest, transition=transition, sequence=1)
        self.target = dict(reader_generation=GENERATION, reader_catalog_sha256=CATALOG, search_generation=SEARCH,
                           search_head=sha256(json.dumps(head).encode()).hexdigest())
        created = '2026-12-06T02:00:00Z'
        request = {k.lower(): self.values[k] for k in (*READER_INPUTS[1:], 'READER_PUBLISHER_RUN')}
        request['search_generation'] = SEARCH
        operation = sha256(json.dumps([request, created, self.parent, self.target], ensure_ascii=False, sort_keys=True,
                                      separators=(',', ':'), allow_nan=False).encode()).hexdigest()[:32]
        self.values['READER_REFRESH_ID'] = operation
        same_run['display_title'] = f'reader-refresh/{operation}'
        self.claim = dict(version=1, dispatch='operator', operation=operation, created=created,
                          workflow_sha=WORKFLOW, pipeline_run=self.values['READER_PUBLISHER_RUN'],
                          parent=self.parent.copy(), target=self.target, request=dict(request, reader_refresh_id=operation))
        self.bucket = {self.reader_base + self.claim_path: self.claim, self.search_base + operator.SEARCH_HEAD: head,
                       self.search_base + operator.SEARCH_CURRENT: current, self.record_url: raw}
        self.reader_pin(self.parent)
        self.http = Mock(open=Mock(side_effect=self.get))

    @staticmethod
    def reader_pointer(generation, catalog_sha256):
        ref = dict(bucket=operator.READER_BUCKET, role='runtime', bytes=123, sha256=catalog_sha256,
                   path=f'reader-index/v3/generations/{generation}/catalog.json')
        return dict(version=1, kind='reader-reading-pointer', generation=generation, catalog=ref, resources=[ref.copy()])

    def reader_pin(self, pins):
        self.bucket[self.reader_base + operator.CURRENT] = self.reader_pointer(**pins)

    def get(self, request, timeout):
        assert request.get_method() == 'GET' and timeout == 8
        url = urlsplit(request.full_url)
        base_url = f'{url.scheme}://{url.netloc}{url.path}'
        params = parse_qs(url.query)
        self.calls.append(base_url)
        more = False
        if base_url.startswith(pages_release.API):
            path = base_url.removeprefix(pages_release.API)
            if path == '/actions/workflows/static.yml/runs':
                assert params == dict(branch=['main'], event=['workflow_dispatch'], per_page=['100'],
                                      created=['>=2026-12-06T02:00:00Z'])
            data, more = self.responses[path]
        else:
            assert request.get_header('Authorization') is None and len(params['pages_check'][0]) == 32
            data = (self.public(base_url.removeprefix(pages_release.PAGES)) if base_url.startswith(pages_release.PAGES)
                    else self.bucket.get(base_url))
        if data is None:
            raise HTTPError(request.full_url, 404, 'missing', {}, None)
        if base_url == self.search_base + 'published/current.json' and not isinstance(data, bytes):
            data = json.dumps(data, sort_keys=True, separators=(',', ':')).encode() + b'\n'
        response = BytesIO(data if isinstance(data, bytes) else json.dumps(data).encode())
        response.url = request.full_url
        response.status = 200
        response.headers = {'Link': '<next>; rel="next"'} if more else {}
        return response

    def cli(self, command):
        with TemporaryDirectory() as tmp:
            output = Path(tmp) / 'output'
            with (patch.dict(pages_release.os.environ, dict(self.values, GH_TOKEN='', GITHUB_OUTPUT=str(output)), clear=True),
                  patch.object(pages_release.sys, 'argv', ['pages_release', command]),
                  patch.object(pages_release, 'build_opener', return_value=self.http),
                  patch.object(operator, 'build_opener', return_value=self.http), redirect_stdout(StringIO())):
                pages_release.main()
            return dict(line.split('=', 1) for line in output.read_text().splitlines()) if output.exists() else {}

    def prove(self):
        self.values['PROVEN_PAGES_RECEIPT_SHA'] = self.cli('prove')['pages_receipt_sha']

    def ready(self):
        self.prove()
        self.values['VERIFIED_READER_CLAIM'] = self.cli('verify-reader-publisher')['claim_sha']

    def promote(self):
        reader = dict(active=True, generation=GENERATION, catalog_sha256=CATALOG)
        self.values['BUILT_READER_RECEIPT'] = json.dumps(reader)
        self.values['BUILT_RELEASE'] = json.dumps(release_receipt(self.values, SEARCH, reader, (10, 1)))
        self.cli('promote')


class ReaderPublisherTests(unittest.TestCase):
    def test_publisher_run_is_positive_decimal_string_reader_only_first_attempt(self):
        f = OperatorFixture()
        self.assertEqual(intent(f.values), (f.claim['operation'], CODE, WORKFLOW, GENERATION, CATALOG))
        self.assertEqual(intent({**f.values, 'READER_PUBLISHER_RUN': '1' * 20}), intent(f.values))
        for run in ('0', '-1', '01', '1.0', '1\n', ' 12', '１２', '1' * 21, 12, None):
            with self.subTest(run=run), self.assertRaisesRegex(ValueError, 'positive decimal'):
                intent({**f.values, 'READER_PUBLISHER_RUN': run})
        with self.assertRaises(ValueError):
            intent(dict(env(event='workflow_dispatch'), READER_PUBLISHER_RUN='1'))
        for key, value in (('GITHUB_RUN_ATTEMPT', '2'), ('GITHUB_REF', 'refs/heads/dev'), ('GITHUB_WORKFLOW_SHA', CODE),
                           ('GITHUB_WORKFLOW_REF', f'{REPO}/.github/workflows/other.yml@refs/heads/main')):
            with self.subTest(key=key), self.assertRaises(ValueError):
                intent({**f.values, key: value})

    def test_verify_rejects_invalid_claim_json_and_pins(self):
        f = OperatorFixture()
        f.prove()
        claim = f.claim
        raw = json.dumps(claim).encode()
        for bad in (b'{', b'[]', b'{"x":NaN}', b'{"x":"\xff"}', b'{"version":1,' + raw[1:],
                    raw.replace(b'"parent": {', b'"parent": {"generation":"duplicate",'),
                    {**claim, 'version': True}, {**claim, 'kind': 'unexpected'}, {**claim, 'dispatch': 'legacy'},
                    {**claim, 'operation': '2' * 32}, {**claim, 'created': '2026-12-06T02:00:00+00:00'},
                    {**claim, 'created': '2026-12-06T02:00:00.0Z'},
                    {**claim, 'pipeline_run': '2'}, {**claim, 'pipeline_run': 1234567890}, {**claim, 'workflow_sha': CODE},
                    {**claim, 'request': {**claim['request'], 'reader_publisher_run': '2'}},
                    {**claim, 'request': {**claim['request'], 'reader_code_sha': WORKFLOW}},
                    {**claim, 'request': {**claim['request'], 'search_generation': '4' * 64}},
                    {**claim, 'target': {**f.target, 'reader_catalog_sha256': '4' * 64}},
                    {**claim, 'parent': {**f.parent, 'generation': '4' * 64}}, b' ' * (operator.CLAIM_LIMIT + 1)):
            with self.subTest(kind=type(bad).__name__), self.assertRaises(ValueError):
                f.bucket[f.reader_base + f.claim_path] = bad
                f.cli('verify-reader-publisher')
        f.bucket[f.reader_base + f.claim_path] = {**claim, 'created': '2026-12-06T02:00:01Z'}
        with self.assertRaisesRegex(ValueError, 'operation digest'):
            f.cli('verify-reader-publisher')

    def test_verify_requires_matching_repository_variable_and_unmoved_parent(self):
        f = OperatorFixture()
        f.prove()
        for default in ('', '4' * 64):
            f.values['SEARCH_DEFAULT_GENERATION'] = default
            with self.assertRaisesRegex(ValueError, 'repository variable'):
                f.cli('verify-reader-publisher')
        f.values['SEARCH_DEFAULT_GENERATION'] = SEARCH
        f.reader_pin(operator.reader_target(f.target))
        with self.assertRaisesRegex(ValueError, 'not the proven Pages parent'):
            f.cli('verify-reader-publisher')
        f.reader_pin(f.parent)
        del f.bucket[f.reader_base + f.claim_path]
        before = f.http.open.call_count
        with self.assertRaisesRegex(ValueError, 'HTTP 404'):
            f.cli('verify-reader-publisher')
        self.assertEqual(f.http.open.call_count - before, 1)

    def test_verify_requires_unique_current_owner_run_and_complete_inventory(self):
        f = OperatorFixture()
        f.prove()
        same = f.listing['workflow_runs'][0]
        for rows, count, more in (([same, {**same, 'id': 13}], 2, False), ([same], 2, False), ([same], 1, True),
                                  ([], 0, False), *[([{**same, **bad}], 1, False) for bad in (
                                      dict(id=13), dict(run_attempt=2), dict(head_sha=CODE), dict(head_branch='other'),
                                      dict(path='.github/workflows/other.yml'), dict(created_at='2026-12-06T01:59:59Z'),
                                      dict(actor={'id': 43}), dict(triggering_actor={'id': 43}))]):
            with self.subTest(rows=len(rows), count=count, more=more), self.assertRaises(ValueError):
                f.responses['/actions/workflows/static.yml/runs'] = dict(workflow_runs=rows, total_count=count), more
                f.cli('verify-reader-publisher')

    def test_same_run_operator_verify_wait_and_locked_promotion(self):
        f = OperatorFixture()
        f.ready()
        self.assertEqual(f.values['VERIFIED_READER_CLAIM'], sha256(json.dumps(f.claim).encode()).hexdigest())
        f.reader_pin(operator.reader_target(f.target))
        f.cli('wait-reader-promotion')
        f.deployment(6, f.jobs['deploy'], state='in_progress')
        f.promote()
        for step in f.jobs['prepare']['steps'][1:3]:
            step['conclusion'] = 'skipped'
            with self.assertRaisesRegex(ValueError, 'Missing successful Reader publisher verify and wait'):
                f.promote()
            step['conclusion'] = 'success'
        f.values['SEARCH_DEFAULT_GENERATION'] = '4' * 64
        with self.assertRaisesRegex(ValueError, 'repository variable'):
            f.promote()
        f.values['SEARCH_DEFAULT_GENERATION'] = SEARCH
        f.data[RECEIPT] = {**f.data[RECEIPT], 'additional': True}
        with self.assertRaisesRegex(ValueError, 'prior public Pages receipt'):
            f.promote()

    def test_search_terminal_head_binds_exact_pointer_before_admission(self):
        for state in ('complete', 'rolled-back'):
            f = OperatorFixture(search_state=state)
            f.ready()
            url = f.search_base + operator.SEARCH_CURRENT
            exact = f.bucket[url]
            for altered in (dict(exact, previous='8' * 64), dict(exact, transition='9' * 32),
                            dict(exact, version=True), dict(exact, extra=True)):
                with self.subTest(state=state, altered=altered), self.assertRaisesRegex(ValueError, 'pointer or journal'):
                    f.bucket[url] = altered
                    f.cli('verify-reader-publisher')
            f.bucket[url] = exact
            f.reader_pin(operator.reader_target(f.target))
            f.cli('wait-reader-promotion')
            f.promote()

    def test_search_unsettled_or_wrong_content_addressed_record_blocks_admission(self):
        for fields in (dict(state='prepared'), dict(pending={}), dict(sequence=2), dict(version=True), None):
            f = OperatorFixture(record_fields=fields)
            if fields is None:
                f.bucket[f.record_url] += b' '
            f.prove()
            with self.subTest(fields=fields), self.assertRaisesRegex(ValueError, 'Search.*(settled|digest|identity)'):
                f.cli('verify-reader-publisher')

    def test_wait_and_locked_promotion_recheck_claim_search_and_duplicate_run(self):
        for change in ('claim', 'search-head', 'search-pointer', 'search-pointer-identity', 'search-pointer-schema',
                       'duplicate-run', 'other-deployment'):
            with self.subTest(change=change):
                f = OperatorFixture()
                f.ready()
                f.reader_pin(operator.reader_target(f.target))
                if change == 'claim':
                    f.bucket[f.reader_base + f.claim_path] = json.dumps(f.claim).encode() + b'\n'
                elif change == 'search-head':
                    f.bucket[f.search_base + 'published/transition.json']['sequence'] += 1
                elif change == 'search-pointer':
                    f.bucket[f.search_base + 'published/current.json']['desired'] = '4' * 64
                elif change == 'search-pointer-identity':
                    f.bucket[f.search_base + operator.SEARCH_CURRENT]['transition'] = '9' * 32
                elif change == 'search-pointer-schema':
                    f.bucket[f.search_base + operator.SEARCH_CURRENT]['extra'] = True
                elif change == 'duplicate-run':
                    f.listing['workflow_runs'].append({**f.listing['workflow_runs'][0], 'id': 13})
                    f.listing['total_count'] += 1
                else:
                    f.deployment(7, f.require_run(13)['deploy'], state='in_progress')
                if change != 'other-deployment':
                    with self.assertRaises(ValueError):
                        f.cli('wait-reader-promotion')
                with self.assertRaises(ValueError):
                    f.promote()

    def test_wait_polls_only_parent_and_requires_target_still_current(self):
        f = OperatorFixture()
        parent = f.reader_pointer(**f.parent)
        target = f.reader_pointer(GENERATION, CATALOG)
        drift = f.reader_pointer(GENERATION, f.parent['catalog_sha256'])
        invalid_parent = {**parent, 'extra': True}
        for states, error, sleeps in (((parent, target, target), None, 1), ((drift,), ValueError, 0),
                                      ((target, parent), ValueError, 0), ((b'{',), ValueError, 0),
                                      ((invalid_parent,), ValueError, 0), ((OSError('not found'),), OSError, 0)):
            with self.subTest(error=error, sleeps=sleeps):
                read = Mock(side_effect=[s if isinstance(s, (Exception, bytes)) else json.dumps(s).encode() for s in states])
                sleep, pins = Mock(), Mock()
                args = dict(check_pins=pins, clock=lambda: 0, sleep=sleep)
                if error is None:
                    operator.wait_for_promotion(read, f.parent, f.target, **args)
                    pins.assert_called_once_with()
                else:
                    with self.assertRaises(error):
                        operator.wait_for_promotion(read, f.parent, f.target, **args)
                self.assertEqual(sleep.call_count, sleeps)
                self.assertEqual(read.call_count, len(states))
                read.assert_called_with(operator.CURRENT, limit=operator.METADATA_LIMIT)

    def test_wait_times_out_without_an_extra_read_or_accepting_late_target(self):
        f = OperatorFixture()
        now = 0
        pins = Mock()

        def sleep(delay):
            nonlocal now
            now += delay

        read = Mock(return_value=json.dumps(f.reader_pointer(**f.parent)).encode())
        with self.assertRaises(TimeoutError):
            operator.wait_for_promotion(read, f.parent, f.target, check_pins=pins, clock=lambda: now, sleep=sleep, wait=21)
        self.assertEqual(now, 21)
        self.assertEqual(read.call_count, 3)
        pins.assert_not_called()

        def late_target(*args, **kwargs):
            sleep(1)
            return json.dumps(f.reader_pointer(GENERATION, CATALOG)).encode()

        with self.assertRaises(TimeoutError):
            operator.wait_for_promotion(late_target, f.parent, f.target, check_pins=pins, clock=lambda: now, wait=1)
        pins.assert_not_called()

    def test_hub_transport_rejects_offsite_redirect_and_bounds_cache_busted_get(self):
        url = OperatorFixture.reader_base + operator.CURRENT
        opener = Mock()
        for location in ('http://huggingface.co/key', 'https://cdn.hf.co.example/key', 'https://huggingface.co@elsewhere/key'):
            opener.open.side_effect = HTTPError(url, 302, 'redirect', {'Location': location}, None)
            opener.open.reset_mock()
            with self.assertRaisesRegex(ValueError, 'Unexpected Hub metadata redirect'):
                operator.open_hub_metadata(opener, url)
            self.assertEqual(opener.open.call_count, 1)
        f = OperatorFixture()
        read = operator.hub_reader(operator.READER_BUCKET)
        with patch.object(operator, 'open_hub_metadata', side_effect=lambda _, u: f.get(Mock(
                full_url=u, get_method=lambda: 'GET', get_header=lambda _: None), 8)) as fetch:
            with self.assertRaisesRegex(ValueError, 'Oversized'):
                read(operator.CURRENT, limit=4)
            read(operator.CURRENT, limit=operator.METADATA_LIMIT)
        first, last = [call.args[1] for call in fetch.call_args_list]
        self.assertNotEqual(first, last)
        self.assertTrue(first.startswith(url + '?pages_check='))
        self.assertTrue(last.startswith(url + '?pages_check='))
