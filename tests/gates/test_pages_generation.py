from contextlib import redirect_stdout
from email.message import Message
from hashlib import sha256
from http.client import HTTPException
from io import BytesIO, StringIO
import json
from pathlib import Path
import tarfile
import tempfile
import traceback
import unittest
from unittest.mock import patch
from urllib.error import HTTPError, URLError
from urllib.request import Request
from zipfile import ZipFile

from scripts.ci import pages_artifact_proof as artifact_proof
from scripts.ci import wait_pages_artifact as pages
from scripts.ci.pages_artifact_proof import fingerprint, uploaded_fingerprint
from scripts.ci.wait_pages_artifact import blob_url, download, seal, wait, write_tar


API_URL = 'https://api.github.com/repos/vomebook/search/actions/artifacts/7'
SIGNED_URL = 'https://storage.example.test/archive?signature=signed-fixture-secret'
TOKEN = 'token-fixture-secret'


def http_error(code, location=None):
    headers = Message()
    if location is not None:
        headers['Location'] = location
    return HTTPError(API_URL + '/zip', code, SIGNED_URL, headers, BytesIO())


class SequenceOpener:
    def __init__(self, *outcomes):
        self.outcomes = list(outcomes)
        self.calls = []

    def open(self, request, timeout):
        self.calls.append((request, timeout))
        outcome = self.outcomes.pop(0)
        if isinstance(outcome, BaseException):
            raise outcome
        return outcome


class FakeClock:
    def __init__(self, now=0):
        self.now = now
        self.sleeps = []

    def __call__(self):
        return self.now

    def sleep(self, seconds):
        self.sleeps.append(seconds)
        self.now += seconds


class PagesGenerationTests(unittest.TestCase):
    def test_exact_rest_upload_requires_correct_id_run_attempt_digest_and_size(self):
        accepted = dict(workflow_run={'id': 5}, name='github-pages-5-1', id=7, expired=False,
                        size_in_bytes=877, digest='sha256:' + 'a' * 64)
        self.assertEqual(seal(accepted, 5, 'github-pages-5-1', 7), (877, accepted['digest']))
        large = {**accepted, 'size_in_bytes': 1024 ** 3 + 1}
        self.assertEqual(seal(large, 5, 'github-pages-5-1', 7), (large['size_in_bytes'], large['digest']))
        for changes in (dict(id=8), dict(workflow_run={'id': 6}), dict(name='github-pages-5-2'),
                        dict(expired=True), dict(digest='a' * 64), dict(size_in_bytes=0),
                        dict(size_in_bytes='877'), dict(size_in_bytes=True)):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                seal({**accepted, **changes}, 5, 'github-pages-5-1', 7)
        good_url = 'https://upload.example.test/opaque?signature=fixture'
        self.assertEqual(blob_url(good_url), good_url)
        for url in ('http://example.test/file', 'https://token@example.test/file', '//example.test/file'):
            with self.subTest(url=url), self.assertRaises(ValueError):
                blob_url(url)

    def test_temporary_rest_metadata_absence_can_settle_without_a_new_upload(self):
        statuses = iter((404, 503, 200))
        sleeps = []

        def get():
            code = next(statuses)
            if code != 200:
                raise HTTPError('https://example.test', code, '', None, None)
            return {'id': 7}

        self.assertEqual(wait(get, sleep=sleeps.append), {'id': 7})
        self.assertEqual(sleeps, [3, 3])

    def test_zip_redirect_retries_only_transient_statuses_and_network_with_same_identity(self):
        failures = [http_error(code) for code in (404, 408, 429, 500, 501, 502, 503, 504, 599)]
        failures += [TimeoutError(SIGNED_URL), URLError(SIGNED_URL), HTTPException(SIGNED_URL)]
        for failure in failures:
            with self.subTest(failure=failure):
                redirect = http_error(302, SIGNED_URL)
                opener = SequenceOpener(failure, redirect, BytesIO(b'zip'))
                request = Request(API_URL + '/zip', headers={'Authorization': 'Bearer ' + TOKEN,
                                                              'Cache-Control': 'no-cache'})
                clock = FakeClock()
                with download(opener, request, deadline=85, sleep=clock.sleep, clock=clock) as body:
                    self.assertEqual(body.read(), b'zip')
                self.assertEqual(clock.sleeps, [2])
                self.assertEqual(len(opener.calls), 3)
                self.assertIs(opener.calls[0][0], request)
                self.assertIs(opener.calls[1][0], request)
                self.assertEqual([timeout for _, timeout in opener.calls], [10, 10, 20])
                self.assertEqual(request.get_header('Authorization'), 'Bearer ' + TOKEN)
                blob_request = opener.calls[2][0]
                self.assertEqual(blob_request.full_url, SIGNED_URL)
                self.assertIsNone(blob_request.get_header('Authorization'))
                self.assertIsNone(blob_request.get_header('Cookie'))
                self.assertTrue(redirect.closed)
                if isinstance(failure, HTTPError):
                    self.assertTrue(failure.closed)

    def test_zip_redirect_can_recover_on_last_attempt(self):
        opener = SequenceOpener(http_error(404), http_error(503), http_error(302, SIGNED_URL), BytesIO(b'zip'))
        clock = FakeClock()
        with download(opener, Request(API_URL + '/zip'), deadline=85, sleep=clock.sleep, clock=clock) as body:
            self.assertEqual(body.read(), b'zip')
        self.assertEqual(clock.sleeps, [2, 2])
        self.assertEqual(len(opener.calls), 4)

    def test_zip_redirect_permanent_errors_fail_immediately_without_secrets(self):
        for code in (301, 303, 307, 308, 400, 401, 403, 405, 410, 499, 600):
            with self.subTest(code=code):
                failure = http_error(code, SIGNED_URL)
                opener = SequenceOpener(failure)
                clock = FakeClock()
                try:
                    download(opener, Request(API_URL + '/zip'), deadline=85, sleep=clock.sleep, clock=clock)
                except RuntimeError as error:
                    self.assertEqual(str(error), f'Artifact archive unavailable: HTTP {code}')
                    self.assertNotIn('signed-fixture-secret', traceback.format_exc())
                else:
                    self.fail('Permanent HTTP error was accepted')
                self.assertEqual(len(opener.calls), 1)
                self.assertEqual(clock.sleeps, [])
                self.assertTrue(failure.closed)

    def test_zip_redirect_exhaustion_preserves_last_error_and_never_leaks_network_details(self):
        failures = [http_error(404), http_error(503), http_error(429)]
        for outcomes, expected in ((failures, 'Artifact archive unavailable: HTTP 429'),
                                   ([TimeoutError(SIGNED_URL) for _ in range(3)], 'Pages archive readback failed')):
            with self.subTest(expected=expected):
                opener = SequenceOpener(*outcomes)
                clock = FakeClock()
                try:
                    download(opener, Request(API_URL + '/zip'), deadline=85, sleep=clock.sleep, clock=clock)
                except RuntimeError as error:
                    self.assertEqual(str(error), expected)
                    self.assertNotIn('signed-fixture-secret', traceback.format_exc())
                else:
                    self.fail('Exhausted retries were accepted')
                self.assertEqual(len(opener.calls), 3)
                self.assertEqual(clock.sleeps, [2, 2])
        self.assertTrue(all(failure.closed for failure in failures))

    def test_zip_redirect_deadline_caps_each_request_and_stops_without_oversleep(self):
        clock = FakeClock(80)

        class SlowOpener(SequenceOpener):
            def open(self, request, timeout):
                clock.now += min(timeout, 1 if not self.calls else 2)
                return super().open(request, timeout)

        opener = SlowOpener(http_error(404), http_error(404))
        with self.assertRaisesRegex(RuntimeError, 'Artifact archive unavailable: HTTP 404'):
            download(opener, Request(API_URL + '/zip'), deadline=85, sleep=clock.sleep, clock=clock)
        self.assertEqual([timeout for _, timeout in opener.calls], [5, 2])
        self.assertEqual(clock.sleeps, [2])
        self.assertEqual(clock.now, 85)
        opener = SequenceOpener()
        with self.assertRaisesRegex(RuntimeError, 'retry time limit exceeded'):
            download(opener, Request(API_URL + '/zip'), deadline=85, sleep=clock.sleep, clock=clock)
        self.assertEqual(opener.calls, [])

    def test_zip_redirect_invalid_or_missing_location_is_not_retried_or_disclosed(self):
        for location in (None, 'http://example.test/?signature=signed-fixture-secret',
                         'https://user@example.test/?signature=signed-fixture-secret',
                         'https://[invalid/?signature=signed-fixture-secret'):
            with self.subTest(location=location):
                opener = SequenceOpener(http_error(302, location))
                clock = FakeClock()
                try:
                    download(opener, Request(API_URL + '/zip'), deadline=85, sleep=clock.sleep, clock=clock)
                except ValueError as error:
                    self.assertEqual(str(error), 'Invalid Pages archive redirect')
                    self.assertNotIn('signed-fixture-secret', traceback.format_exc())
                else:
                    self.fail('Invalid redirect was accepted')
                self.assertEqual(len(opener.calls), 1)
                self.assertEqual(clock.sleeps, [])
        response = BytesIO(b'unexpected 200')
        opener = SequenceOpener(response)
        with self.assertRaisesRegex(ValueError, 'Expected a Pages archive redirect'):
            download(opener, Request(API_URL + '/zip'), deadline=85, sleep=lambda _: self.fail('sleep'), clock=lambda: 0)
        self.assertTrue(response.closed)
        self.assertEqual(len(opener.calls), 1)

    def test_signed_storage_failures_are_not_retried_or_disclosed(self):
        for failure in (http_error(404, SIGNED_URL), URLError(SIGNED_URL), HTTPException(SIGNED_URL)):
            with self.subTest(failure=failure):
                opener = SequenceOpener(http_error(302, SIGNED_URL), failure)
                clock = FakeClock()
                try:
                    download(opener, Request(API_URL + '/zip'), deadline=85, sleep=clock.sleep, clock=clock)
                except RuntimeError as error:
                    self.assertEqual(str(error), 'Pages archive storage read failed')
                    self.assertNotIn('signed-fixture-secret', traceback.format_exc())
                else:
                    self.fail('Storage failure was accepted')
                self.assertEqual(len(opener.calls), 2)
                self.assertEqual(clock.sleeps, [])
                self.assertIsNone(opener.calls[-1][0].get_header('Authorization'))

    def test_main_retries_same_upload_then_proves_exact_bytes(self):
        raw = BytesIO()
        with ZipFile(raw, 'w') as archive:
            archive.writestr('artifact.tar', b'official tar bytes')
        data = raw.getvalue()
        metadata = dict(workflow_run={'id': 5}, name='github-pages-5-1', id=7, expired=False,
                        size_in_bytes=len(data), digest='sha256:' + sha256(data).hexdigest())
        env = dict(GITHUB_REPOSITORY='vomebook/search', GITHUB_RUN_ID='5', GITHUB_RUN_ATTEMPT='1',
                   UPLOADED_ARTIFACT_ID='7', GH_TOKEN=TOKEN)
        opener = SequenceOpener(http_error(503), BytesIO(json.dumps(metadata).encode()), http_error(404),
                                http_error(302, SIGNED_URL), BytesIO(data))
        sleeps = []
        output = StringIO()
        with tempfile.TemporaryDirectory() as temp:
            target = Path(temp) / 'proof.tar'
            with patch.dict('os.environ', env), patch.object(pages, 'build_opener', return_value=opener), \
                    patch.object(pages, 'wait', side_effect=lambda get: wait(get, sleep=sleeps.append)), \
                    patch.object(pages, 'download', side_effect=lambda opener, request, deadline:
                                 download(opener, request, deadline=deadline, sleep=sleeps.append)), \
                    patch('sys.argv', ['wait_pages_artifact.py', str(target)]), redirect_stdout(output):
                pages.main()
            self.assertEqual(target.read_bytes(), b'official tar bytes')
        self.assertEqual(sleeps, [3, 2])
        self.assertEqual(output.getvalue(), 'Pages artifact proved: github-pages-5-1 (id 7)\n')
        self.assertEqual([request.full_url for request, _ in opener.calls],
                         [API_URL, API_URL, API_URL + '/zip', API_URL + '/zip', SIGNED_URL])
        self.assertTrue(all(request.get_header('Authorization') == 'Bearer ' + TOKEN for request, _ in opener.calls[:4]))
        self.assertIsNone(opener.calls[-1][0].get_header('Authorization'))

    def test_main_binds_metadata_before_download_and_never_retries_failed_readback(self):
        raw = BytesIO()
        with ZipFile(raw, 'w') as archive:
            archive.writestr('artifact.tar', b'official tar bytes')
        data = raw.getvalue()
        metadata = dict(workflow_run={'id': 5}, name='github-pages-5-1', id=7, expired=False,
                        size_in_bytes=len(data), digest='sha256:' + sha256(data).hexdigest())
        env = dict(GITHUB_REPOSITORY='vomebook/search', GITHUB_RUN_ID='5', GITHUB_RUN_ATTEMPT='1',
                   UPLOADED_ARTIFACT_ID='7', GH_TOKEN=TOKEN)

        class BrokenBody(BytesIO):
            def read(self, size=-1):
                raise OSError(SIGNED_URL)

        with tempfile.TemporaryDirectory() as temp:
            target = Path(temp) / 'proof.tar'
            cases = ((data + b'!', ValueError), (data[:-1], ValueError),
                     (bytes([data[0] ^ 1]) + data[1:], ValueError), (BrokenBody(), RuntimeError))
            for payload, error_type in cases:
                with self.subTest(error_type=error_type, length=len(payload.getvalue()) if isinstance(payload, BytesIO) else len(payload)):
                    opener = SequenceOpener(BytesIO(json.dumps(metadata).encode()), http_error(302, SIGNED_URL),
                                            payload if isinstance(payload, BytesIO) else BytesIO(payload))
                    output = StringIO()
                    with patch.dict('os.environ', env), patch.object(pages, 'build_opener', return_value=opener), \
                            patch('sys.argv', ['wait_pages_artifact.py', str(target)]), redirect_stdout(output):
                        try:
                            pages.main()
                        except error_type:
                            self.assertNotIn('signed-fixture-secret', traceback.format_exc())
                        else:
                            self.fail('Invalid readback was accepted')
                    self.assertFalse(target.exists())
                    self.assertEqual(output.getvalue(), '')
                    self.assertEqual([request.full_url for request, _ in opener.calls], [API_URL, API_URL + '/zip', SIGNED_URL])
                    self.assertEqual(opener.calls[0][0].get_header('Authorization'), 'Bearer ' + TOKEN)
                    self.assertEqual(opener.calls[1][0].get_header('Authorization'), 'Bearer ' + TOKEN)
                    self.assertIsNone(opener.calls[2][0].get_header('Authorization'))
            for changes in (dict(id=8), dict(workflow_run={'id': 6}), dict(name='github-pages-5-2'), dict(expired=True),
                            dict(digest='invalid'), dict(size_in_bytes=0)):
                with self.subTest(changes=changes):
                    opener = SequenceOpener(BytesIO(json.dumps({**metadata, **changes}).encode()))
                    with patch.dict('os.environ', env), patch.object(pages, 'build_opener', return_value=opener), \
                            patch('sys.argv', ['wait_pages_artifact.py', str(target)]), self.assertRaises(ValueError):
                        pages.main()
                    self.assertEqual(len(opener.calls), 1)
                    self.assertFalse(target.exists())

    def test_zip_readback_verifies_exact_digest_and_extracts_only_single_expected_tar(self):
        def package(*names):
            raw = BytesIO()
            with ZipFile(raw, 'w') as archive:
                for name in names:
                    archive.writestr(name, b'official tar bytes')
            data = raw.getvalue()
            return data, (len(data), 'sha256:' + sha256(data).hexdigest())

        data, expected = package('artifact.tar')
        with tempfile.TemporaryDirectory() as temp:
            target = Path(temp) / 'proof.tar'
            bad = [package('../artifact.tar'), package('artifact.tar', 'extra'),
                   (data + b'!', expected), (data[:-1], expected),
                   (data, (len(data), 'sha256:' + 'a' * 64))]
            for raw, proof in bad:
                with self.assertRaises(ValueError):
                    write_tar(BytesIO(raw), proof, target)
                self.assertFalse(target.exists())
            write_tar(BytesIO(data), expected, target)
            self.assertEqual(target.read_bytes(), b'official tar bytes')
            with self.assertRaises(FileExistsError):
                write_tar(BytesIO(data), expected, target)

    def test_generation_and_complete_artifact_are_bound(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / 'data').mkdir()
            (root / 'data/generation-manifest.json').write_text(json.dumps({'generation': 'a' * 64}))
            file = root / 'data/member'
            file.write_bytes(b'candidate')
            original = fingerprint(root, 'a' * 64)
            self.assertEqual(original, fingerprint(root, 'a' * 64))
            with self.assertRaises(ValueError):
                fingerprint(root, 'b' * 64)
            file.write_bytes(b'changed')
            self.assertNotEqual(original, fingerprint(root, 'a' * 64))
            file.unlink()
            file.symlink_to(root / 'data/generation-manifest.json')
            with self.assertRaises(ValueError):
                fingerprint(root, 'a' * 64)

    def test_site_limit_measures_actual_file_bytes_not_tar_metadata(self):
        generation = 'a' * 64
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp) / 'site'
            (root / 'data').mkdir(parents=True)
            manifest = json.dumps({'generation': generation}).encode()
            (root / 'data/generation-manifest.json').write_bytes(manifest)
            (root / 'data/member').write_bytes(b'x' * 123)
            actual = len(manifest) + 123
            expected = fingerprint(root, generation)
            self.assertEqual(expected['bytes'], actual)
            archive = Path(temp) / 'artifact.tar'
            with tarfile.open(archive, 'w') as tar:
                tar.add(root, arcname='.')
            self.assertGreater(archive.stat().st_size, actual)
            with patch.object(artifact_proof, 'SITE_LIMIT', actual):
                self.assertEqual(fingerprint(root, generation), expected)
                self.assertEqual(uploaded_fingerprint(archive, generation), expected)
            with patch.object(artifact_proof, 'SITE_LIMIT', actual - 1):
                with self.assertRaisesRegex(ValueError, 'exceeds 1 GiB'):
                    fingerprint(root, generation)
                with self.assertRaisesRegex(ValueError, 'exceeds 1 GiB'):
                    uploaded_fingerprint(archive, generation)

    def test_official_pages_tar_readback_matches_only_complete_tested_bytes(self):
        generation = 'a' * 64
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp) / 'site'
            (root / 'data').mkdir(parents=True)
            (root / 'data/generation-manifest.json').write_text(json.dumps({'generation': generation}))
            (root / 'index.html').write_text('tested')
            (root / 'data/pages_release_receipt.json').write_text('{"version":1}')
            archive = Path(temp) / 'artifact.tar'

            def package(*, duplicate=False):
                with tarfile.open(archive, 'w') as tar:
                    tar.add(root, arcname='.')
                    if duplicate:
                        tar.add(root / 'index.html', arcname='index.html')

            expected = fingerprint(root, generation)
            package()
            self.assertEqual(uploaded_fingerprint(archive, generation), expected)
            package(duplicate=True)
            with self.assertRaisesRegex(ValueError, 'Unexpected uploaded'):
                uploaded_fingerprint(archive, generation)
            (root / 'index.html').write_text('altered')
            package()
            self.assertNotEqual(uploaded_fingerprint(archive, generation), expected)
            (root / 'link').symlink_to(root / 'index.html')
            package()
            with self.assertRaisesRegex(ValueError, 'Unexpected uploaded'):
                uploaded_fingerprint(archive, generation)
