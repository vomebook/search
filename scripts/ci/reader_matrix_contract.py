"""Audit the Reader matrix against a reviewed, frozen workflow contract.

Requires PyYAML 6.0.5 (install via the project's pinned CI dependencies).
No Git history or network is needed at validation time. The pinned historical
workflow and policy require review; protect this checker and its constants with
an independently trusted CI revision or an external protected pin.
"""
import argparse
import ast
import hashlib
from itertools import chain
import json
import re
import sys
from pathlib import Path

try:
    import yaml
except ImportError as exc:
    raise SystemExit('Reader matrix gate requires PyYAML==6.0.5') from exc

ROOT = Path(__file__).resolve().parents[2]
CONTRACT = Path(__file__).with_name('reader_matrix_baseline.json')
WORKFLOW = ROOT / '.github/workflows/reader-refactor.yml'
ORIGINAL = Path(__file__).with_name('reader_matrix_original_2a7436bf.yml')
ORIGINAL_COMMIT = '2a7436bfd0f3f97f26edc18326558cdaee13bacb'
ORIGINAL_SHA256 = '03bc625cb66d6c19010602be7c3c9504d1cb5647d15928405db20f82c24735ba'
POLICY_SHA256 = '5eaefc5be867dec85f37a718f5c6083b5c83a46ef9f8f1ecac7807b365a5eeb3'
JOBS = ('github-search', 'huggingface-search')
SHARDS = ['static', 'core', 'loading', 'navigation', 'search']
BROWSER_IMAGE = 'mcr.microsoft.com/playwright/python@sha256:32b42101e8c7e01caef809e7211a7114be177e3ebf4ebc68220fe66d2d316f9a'
BROWSER_SHARDS = {'github-search': "matrix.shard == 'core' || matrix.shard == 'loading'",
                  'huggingface-search': "matrix.shard != 'static' && matrix.shard != 'navigation'"}
HOST_BROWSERS = {'github-search': "matrix.shard == 'navigation' || matrix.shard == 'search'",
                 'huggingface-search': "matrix.shard == 'navigation'"}
IMAGE_OPERANDS = {**BROWSER_SHARDS, 'github-search': f"({BROWSER_SHARDS['github-search']})"}

RETIRED_BACKEND_TESTS = frozenset({
    'tests.reader.backend.test_reader_archive_contract',
    'tests.reader.backend.test_reader_archive_hardening',
    'tests.reader.backend.test_reader_archive_mutation_contract',
})
RETIRED_MUTATION_COMMANDS = frozenset({
    'python -B scripts/check_search_words_mutation.py --module reader_archive\n',
})


def on_browser_shard(name, value):
    return f"${{{{ {IMAGE_OPERANDS[name]} && '{value}' || '' }}}}"
REPLACED_SETUP = {'Identify runner distribution', 'Cache Playwright browsers', 'Configure official Ubuntu mirrors',
                  'Install qpdf', 'Install Playwright system dependencies', 'Install Playwright browsers'}
_SHARD = re.compile(r"\$\{\{\s*!cancelled\(\)\s*&&\s*steps\.setup-complete\.outputs\.ready\s*==\s*'true'\s*&&\s*matrix\.shard\s*==\s*'([a-z0-9-]+)'\s*\}\}")


class ContractError(ValueError):
    """Invalid YAML or a violation of the reviewed contract."""


class ActionsLoader(yaml.SafeLoader):
    # GitHub uses YAML 1.2 booleans, not YAML 1.1's on/off/yes/no.
    yaml_implicit_resolvers = {key: [(tag, regexp) for tag, regexp in entries
                                     if tag != 'tag:yaml.org,2002:bool']
                               for key, entries in yaml.SafeLoader.yaml_implicit_resolvers.items()}

    def compose_node(self, parent, index):
        if self.check_event(yaml.AliasEvent):
            raise ContractError('YAML aliases are forbidden')
        event = self.peek_event()
        if getattr(event, 'anchor', None) is not None:
            raise ContractError('YAML anchors are forbidden')
        if getattr(event, 'tag', None) is not None:
            raise ContractError('explicit YAML tags are forbidden')
        return super().compose_node(parent, index)

    def construct_mapping(self, node, deep=False):
        result = {}
        for key_node, value_node in node.value:
            if (key_node.tag, key_node.value) in {('tag:yaml.org,2002:merge', ''), ('tag:yaml.org,2002:str', '<<')}:
                raise ContractError('YAML merge keys are forbidden')
            key = self.construct_object(key_node, deep=deep)
            if not isinstance(key, str):
                raise ContractError('mapping keys must be strings')
            if key in result:
                raise ContractError(f'duplicate YAML key: {key}')
            result[key] = self.construct_object(value_node, deep=deep)
        return result


ActionsLoader.add_implicit_resolver('tag:yaml.org,2002:bool', re.compile(r'^(?:true|false|True|False|TRUE|FALSE)$'), list('tTfF'))


def parse(text):
    try:
        result = yaml.load(text, Loader=ActionsLoader)
    except (yaml.YAMLError, ValueError) as exc:
        raise ContractError(f'invalid YAML: {exc}') from exc
    if not isinstance(result, dict):
        raise ContractError('workflow must be a mapping')
    return result


def digest(value):
    encoded = json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',', ':')).encode()
    return hashlib.sha256(encoded).hexdigest()


def require(condition, message):
    if not condition:
        raise ContractError(message)


def require_all(conditions, message):
    if not all(conditions):
        raise ContractError(message)


def fields_without_name(record):
    return dict(filter(lambda item: item[0] != 'name', record['fields'].items()))


def business_record(step, shard):
    """Preserve all original fields; hash run bytes independently for review."""
    require(isinstance(step, dict), 'invalid business step')
    require_all((isinstance(step.get('name'), str), isinstance(step.get('run'), str)), 'invalid business step')
    require(set(step) <= {'name', 'run', 'env', 'working-directory', 'timeout-minutes'}, 'unexpected business step field')
    return {'fields': {k: v for k, v in step.items() if k != 'run'},
            'run_sha256': hashlib.sha256(step['run'].encode()).hexdigest(), 'shard': shard}


# Only argv-only invocations use this representation. Shell programs (with
# pipes, redirects, substitutions or quoting) keep their exact reviewed bytes.
_UNQUOTED_ARGV = re.compile(r'[A-Za-z0-9._/=-]+(?:[ \t]+[A-Za-z0-9._/=-]+)*')


def simple_commands(run):
    """Parse the restricted shell subset used by these unittest recipes."""
    commands = []
    # Shell removes a continuation, rather than inserting a separator.
    for line in run.replace('\\\n', '').split('\n'):
        line = line.strip(' \t')
        if line:
            require(_UNQUOTED_ARGV.fullmatch(line), 'unsupported unittest shell syntax')
            commands.append(tuple(line.split()))
    return tuple(commands)


def unittest_command(modules, required, *, hf=False, prefix=()):
    script = 'scripts/ci/run_unittest_suite.py'
    args = tuple(chain.from_iterable(map(lambda case: ('--require', case), required)))
    return (*prefix, 'python3', '-B', ('../' if hf else '') + script, *args, *modules)


def unittest_recipe():
    timeout = 'tests.reader.browser.test_reader_timeout'
    backend = 'tests.reader.backend.test_reader_backend'
    ocr = 'tests.reader.backend.test_reader_ocr_validation'
    integration = 'tests.backend.test_real_integration'
    ebook = 'tests.reader.browser.test_reader_ebook_flow'
    store = 'tests.reader.browser.test_reader_store_preservation'
    prefetch = 'tests.search.browser.test_prefetch_pipeline'
    wildcard = 'tests.search.backend.test_wildcard_index_oracle'
    store_upgrade = store + '.ReaderStorePreservationTests.test_v1_and_v2_upgrade_preserves_raw_history_bookmarks_and_unknown_store'
    return {
        'Check Reader request timeout in Chromium': (unittest_command((timeout,), tuple(
            timeout + '.ReaderTimeoutTests.' + name for name in (
                'test_txt_timeout_before_headers_shows_failure', 'test_txt_timeout_after_headers_shows_failure',
                'test_id_resolution_timeout_shows_failure'))),),
        'Run Reader proxy cancellation and cached-range gate': (unittest_command((backend, ocr), (
            backend + '.ReaderBackendTests.test_cached_range_finishes_when_disconnect_probe_swallows_cancellation',
            ocr + '.ReaderOcrRouteTests.test_cancelled_subscriber_does_not_cancel_shared_ocr_parse',
        ), hf=True, prefix=('timeout', '120s')),),
        'Run real backend and browser integration': (unittest_command((integration,), tuple(
            integration + '.RealDataIntegrationTests.' + name for name in (
                'test_03_page_two_matches_independently_decoded_compact_slice',
                'test_20_browser_initial_injected_payload_is_visible_without_api_mock',
                'test_21_browser_query_posts_to_real_api_and_dom_matches_response',
                'test_99_graceful_shutdown_has_no_resource_leak_warnings')), hf=True),),
        'Run additional Hugging Face search and Reader regressions': (
            unittest_command((
                'tests.performance.test_folder_projection_performance', 'tests.performance.test_random_reader_performance',
                'tests.reader.browser.test_reader_accessibility', ebook, store, prefetch,
                'tests.search.browser.test_search_positions', wildcard,
            ), (
                ebook + '.EbookFlowTests.test_chapter_xhtml_packaged_css_cascade',
                store_upgrade, prefetch + '.PrefetchPipelineTests.test_three_page_lookahead_joins_foreground_and_retains_later_pages',
                wildcard + '.WildcardIndexOracleTests.test_generated_index_is_exact_for_metadata_fields',
            ), hf=True),
            unittest_command((store,), (
                store_upgrade, store + '.ReaderStorePreservationTests.test_incompatible_upgrade_rolls_back_all_new_indexes_and_bookmark_store',
            ), hf=True, prefix=('READER_STORE_TEST_BROWSER=firefox',)),
        ),
    }


UNITTEST_RUNS = unittest_recipe()


def backend_selection(run):
    """Return the literal backend module list and its unchanged shell envelope."""
    legacy_import = 'import backend.search_indexes as indexes\n'
    canonical_import = 'import backend.search.corpus.infrastructure.indexes as indexes\n'
    require(run.count(legacy_import) + run.count(canonical_import) == 2,
            'unexpected backend indexes import')
    run = run.replace(legacy_import, canonical_import)
    matches = list(re.finditer(r'^backend_tests=\(\n(.*?)^\)[ \t]*\n', run, re.M | re.S))
    require(len(matches) == 1, 'expected one backend test array')
    match = matches[0]
    selection = match[1].replace('\\\n', '')
    require(re.fullmatch(r'[A-Za-z0-9_. \t\n]+', selection), 'unsupported backend test array syntax')
    names = tuple(selection.split())
    require_all((bool(names), len(names) == len(set(names)),
                 all(re.fullmatch(r'tests(?:\.[a-zA-Z_][a-zA-Z_0-9]*)+', name) for name in names)),
                'invalid backend test selection')
    return names, run[:match.start(1)] + run[match.end(1):]


def browser_job_settings(name, job):
    """Verify and strip only the reviewed runner-image additions."""
    base = dict(job)
    select = {False: str, True: lambda value: on_browser_shard(name, value)}[name in JOBS]
    image, path = map(select, (BROWSER_IMAGE, '/ms-playwright'))
    require(base.pop('container', None) == {'image': image, 'options': '--ipc=host'},
            'job changed: invalid browser container')
    require(base.pop('defaults', None) == {'run': {'shell': 'bash'}}, 'job changed: invalid browser shell')
    env = dict(base.get('env', {}))
    require(env.pop('PLAYWRIGHT_BROWSERS_PATH', None) == path, 'job changed: invalid browser path')
    return {**base, 'env': env}


def browser_image_setup(job):
    hf = job == 'huggingface-search'
    matrix = job in JOBS
    tools = ('curl git-lfs', 'curl git-lfs gcc libc6-dev')[hf]
    compiler = ('', 'gcc --version\n')[hf]
    loading = 'if [[ "$READER_CI_SHARD" == loading ]]; then '
    apt = 'apt-get -o Acquire::Retries=1 -o Acquire::http::Timeout=20 '
    matrix_body = (f'tools=({tools})\n{loading}tools+=(qpdf); fi\n'
                   f'{apt}update\n{apt}install -y --no-install-recommends "${{tools[@]}}"\n'
                   f'git lfs version\n{compiler}{loading}qpdf --version; fi\n')
    single_body = (f'{apt}update\n{apt}install -y --no-install-recommends {tools} qpdf\n'
                   f'git lfs version\nqpdf --version\n')
    body = (single_body, matrix_body)[matrix]
    install = {'name': 'Install non-browser CI tools', 'timeout-minutes': 6, 'run': 'set -euo pipefail\n' + body}
    install.update(({}, {'if': '${{ ' + BROWSER_SHARDS.get(job, '') + ' }}', 'env': {'READER_CI_SHARD': '${{ matrix.shard }}'}})[matrix])
    smoke = {'name': 'Verify pinned browser image', 'timeout-minutes': 2,
             'run': ('set -euo pipefail\n'
                     '# Firefox requires HOME to be owned by its process user.\n'
                     'home=$(mktemp -d "$RUNNER_TEMP/reader-browser-home.XXXXXX")\n'
                     'printf \'HOME=%s\\n\' "$home" >> "$GITHUB_ENV"\n'
                     'HOME="$home" python -B scripts/ci/verify_reader_browser_image.py\n')}
    smoke.update({False: {}, True: {'if': '${{ ' + BROWSER_SHARDS.get(job, '') + ' }}'}}[matrix])
    return install, smoke


def apply_browser_image_setup(job, steps):
    handlers = {
        False: (lambda s: s, lambda s: s.get('name'), 'Check staged PDF opening in Firefox'),
        True: (lambda s: {'label': s['name'], 'setup': s},
               lambda s: s.get('label', s.get('fields', {}).get('name')), 'Mark setup complete'),
    }
    record, name, anchor = handlers[job in JOBS]
    install, smoke = browser_image_setup(job)
    expected = REPLACED_SETUP - {'huggingface-search': {'Install qpdf'}}.get(job, set())
    labels = list(map(name, steps))
    require(labels.count(anchor) == 1, f'{job}: missing or duplicate browser setup anchor')
    require(labels.count('Install qpdf') == int('Install qpdf' in expected), f'{job}: qpdf history differs')
    require(list(map(labels.count, sorted(expected))) == [1] * len(expected), f'{job}: browser setup history differs')
    keep = [s for s in steps if name(s) not in expected]
    restore = {False: lambda _, items, __: items, True: scope_browser_host_setup}[job in JOBS]
    keep = restore(job, keep, steps)
    keep.insert(list(map(name, keep)).index(anchor), record(smoke))
    return [record(install), *keep]


def scope_browser_host_setup(job, keep, steps):
    original = dict(zip(map(lambda r: r.get('label'), steps), steps))
    host = HOST_BROWSERS[job]
    mirror = f'!({BROWSER_SHARDS[job]})'
    entries = (('Identify runner distribution', 'Cache pip downloads', host),
               ('Cache Playwright browsers', 'Install Python dependencies', host),
               ('Configure official Ubuntu mirrors', 'Install Python dependencies', mirror),
               ('Install Playwright system dependencies', 'Install pinned Reader vendors', host),
               ('Install Playwright browsers', 'Install pinned Reader vendors', host))
    for label, anchor, condition in entries:
        prior = original[label]['setup']
        wrapper = f'bash {"../" * (job == "huggingface-search")}scripts/ci/install_playwright_system_deps.sh chromium firefox'
        setup = {**prior, 'if': '${{ ' + condition + ' }}',
                 **{'Install Playwright system dependencies': {'run': wrapper}}.get(label, {})}
        offset = list(map(lambda r: r.get('label'), keep)).index(anchor)
        keep.insert(offset, {'label': label, 'setup': setup})
    return keep


def remove_foliate_setup(steps, *, hf=False, records=False):
    """Transform only the exact authenticated setup entries, once each."""
    directory = {'working-directory': 'huggingface-search'} if hf else {}
    install = {'name': 'Install pinned Foliate runtime', 'timeout-minutes': 10,
               **directory, 'run': 'node scripts/build/fetch_foliate_reader.mjs static/foliate-reader'}
    vendor = {'name': 'Install pinned Reader vendors', 'timeout-minutes': 5,
              **directory, 'run': 'node scripts/build/copy_reader_vendor.mjs static/vendor --foliate-output static/foliate-reader/vendor'}
    def entry(step):
        return {'label': step['name'], 'setup': step} if records else step
    old_install, old_vendor = entry(install), entry(vendor)
    labels = [item.get('label') if records else item.get('name') for item in steps]
    for old, name in ((old_install, install['name']), (old_vendor, vendor['name'])):
        require_all((labels.count(name) == 1, old in steps), f'{name}: expected exactly one unchanged setup')
    replacement = entry({**vendor, 'run': 'node scripts/build/copy_reader_vendor.mjs static/vendor'})
    return list(map(lambda item: replacement if item == old_vendor else item,
                    filter(lambda item: item != old_install, steps)))


FULL_SUITE = 'Run full Reader refactor suite'
CHAPTER_SUITE = 'Run chapter-search browser gate'
PARALLEL_STEP_NAMES = {
    'github-search': {
        'Run search accessibility keyboard gates',
        'Check search and Reader history ownership',
        'Check search position persistence and pagination recovery',
        'Check random reader pools and UI responsiveness',
        'Check initial payload routing in both browsers',
        'Run remaining Reader and search browser regressions',
        FULL_SUITE,
        'Run Reader request and PDF loading regressions',
        'Check DjVu-only streams and image memory eviction',
        'Run multi-format preparation and navigation gates',
        'Check compact mobile panel and high-density pages',
    },
    'huggingface-search': {
        'Run search accessibility keyboard gates',
        'Check search and Reader history ownership',
        'Run remaining Reader and search browser regressions',
        FULL_SUITE,
        'Run Reader request and PDF loading regressions',
        'Check DjVu-only streams and image memory eviction',
        'Run multi-format preparation and navigation gates',
        'Run additional Hugging Face search and Reader regressions',
        'Check compact mobile panel and high-density pages',
    },
}


PARALLEL_WORKERS = {
    'Run search accessibility keyboard gates': 1,
    'Check search and Reader history ownership': 3,
    'Check search position persistence and pagination recovery': 3,
    'Check random reader pools and UI responsiveness': 3,
    'Check initial payload routing in both browsers': 3,
    'Run remaining Reader and search browser regressions': 3,
    'Check compact mobile panel and high-density pages': 3,
}


def parallel_wrapper(job, commands, workers=4):
    """Wrap reviewed argv commands in the bounded parallel command runner."""
    script = '../scripts/ci/run_parallel_commands.py' if job == 'huggingface-search' else 'scripts/ci/run_parallel_commands.py'
    lines = ['set -euo pipefail', f"python3 -B {script} --workers {workers} <<'EOF'"]
    lines.extend(' '.join(command) for command in commands)
    lines.append('EOF')
    return '\n'.join(lines) + '\n'


def wrap_mutation_commands(run):
    """Run quality gate tests and mutation module invocations through the reviewed parallel runner."""
    lines = run.splitlines(keepends=True)
    gate = ('python -B -m unittest -v tests.gates.test_quality_inventory '
            'tests.gates.test_mutation_gate_hardening tests.gates.test_mutation_gate_main\n')
    require(lines.count(gate) == 1, 'unexpected quality gate test command')
    gate_index = lines.index(gate)
    lines[gate_index:gate_index + 1] = [
        "python -B ../scripts/ci/run_parallel_commands.py --workers 4 <<'EOF'\n",
        gate,
        'EOF\n',
    ]
    prefix = 'python -B scripts/check_search_words_mutation.py'
    indexes = [index for index, line in enumerate(lines) if line.startswith(prefix)]
    require(bool(indexes), 'unexpected mutation command layout')
    require(indexes == list(range(indexes[0], len(lines))), 'unexpected mutation command layout')
    for line in lines[indexes[0]:]:
        require(re.fullmatch(r'python -B scripts/check_search_words_mutation\.py(?: --module [a-z_]+)?\n', line) is not None,
                'unexpected mutation command')
    body = ''.join(lines[indexes[0]:])
    header = "python -B ../scripts/ci/run_parallel_commands.py --workers 3 <<'EOF'\n"
    return ''.join(lines[:indexes[0]]) + header + body + 'EOF\n'


def verify_chapter_subset(job, by_name, original):
    full, chapter = by_name[FULL_SUITE], by_name[CHAPTER_SUITE]
    require_all((full['shard'] == chapter['shard'] == 'navigation',
                 original[FULL_SUITE]['run'] == 'python3 -B -m unittest -v tests.reader.browser.test_reader_refactor',
                 original[CHAPTER_SUITE]['run'] == 'python3 -B -m unittest -v -k chapter_search tests.reader.browser.test_reader_refactor',
                 fields_without_name(full) == fields_without_name(chapter)),
                f'{job}: chapter-search subset differs from the full suite')


def scope_coverage_setup(job, record):
    if (job, 'setup' in record) != ('huggingface-search', True):
        return record
    setup = record['setup']
    if (setup.get('name') == 'Install isolated coverage dependencies', setup.get('id') == 'coverage-python') == (False, False):
        return record
    require('if' not in setup, f'{job}: setup condition already exists')
    return {**record, 'setup': {**setup, 'if': "${{ matrix.shard == 'static' }}"}}
def toc_landing_run(run):
    retired = 'node tests/reader/chapters/test_reader_feynman_toc_reviewed.mjs\n'
    require(run.startswith(retired), 'unexpected historical TOC regression command')
    successor = ('python3 -B -m unittest -v tests.reader.browser.test_reader_ebook_flow.'
                 'EbookFlowTests.test_generated_volume_toc_lands_on_published_fragment\n')
    return hashlib.sha256((successor + run.removeprefix(retired)).encode()).hexdigest()


def reader_flow_commands(run, record, by_name, original):
    earlier = 'Run multi-format preparation and navigation gates'
    toc = 'tests.performance.test_reader_toc_latency'
    require(by_name[earlier]['shard'] == record['shard'] == 'navigation' and
            toc in original[earlier]['run'].split(), 'Pages TOC suite must remain in navigation')
    require(run.endswith(' ' + toc), 'unexpected duplicate TOC invocation')
    return simple_commands(run.removesuffix(' ' + toc))


def coverage_recipe(run):
    original_pin = 'assert sys.version_info[:3] == (3, 12, 3)'
    runtime_pin = 'assert sys.version_info[:3] == (3, 15, 2)'
    require(run.count(original_pin) == 1, 'unexpected historical coverage interpreter pin')
    require(run.count(runtime_pin) == 1, 'unexpected historical quality interpreter pin')
    # Preserve the historical command bytes outside the reviewed interpreter pins.
    refreshed = run.replace(original_pin, 'assert sys.version_info[:3] == (3, 12, 16)', 1)
    refreshed = refreshed.replace(runtime_pin, 'assert sys.version_info[:3] == (3, 15, 3)', 1)
    names, envelope = backend_selection(refreshed)
    names = tuple(name for name in names if name not in RETIRED_BACKEND_TESTS)
    envelope = ''.join(line for line in envelope.splitlines(keepends=True)
                       if line not in RETIRED_MUTATION_COMMANDS)
    return names, envelope


def warmed_shell_commands(run):
    node, *lines = run.splitlines()
    prefix = 'python3 -B -m unittest -v '
    require(len(lines) == 4, 'unexpected Service Worker test invocations')
    require(all(line.startswith(prefix) for line in lines), 'unexpected Service Worker test invocations')
    arguments = [line.removeprefix(prefix) for line in lines]
    require(len(set(arguments)) == 4, 'invalid Service Worker test selection')
    require(all(' ' not in value for value in arguments), 'invalid Service Worker test selection')
    return tuple(node.split()), (*prefix.split(), *arguments)


def toc_execution(record, run, _by_name, _original):
    return {**record, 'run_sha256': toc_landing_run(run)}


def reader_flow_execution(record, run, by_name, original):
    return {**record, 'argv': reader_flow_commands(run, record, by_name, original)}


def backend_execution(record, run, _by_name, _original):
    return {**record, 'backend_selection': coverage_recipe(wrap_mutation_commands(run))}


def static_gate_run(run):
    old_tests = ('python -B -m unittest -v tests.gates.test_static_shards_runner '
                 'tests.gates.test_package_resolution tests.gates.test_test_inventory\n')
    new_tests = 'python -B -m unittest -v tests.gates.test_package_resolution tests.gates.test_test_inventory\n'
    require(run.count(old_tests) == 1, 'unexpected static gate unittest command')
    updated = run.replace(old_tests, new_tests, 1)
    for line in ('python -B scripts/ci/run_static_gate_shards.py --project github\n',
                 'python -B scripts/ci/run_static_gate_shards.py --project hf\n'):
        if line in updated:
            require(updated.count(line) == 1, 'unexpected static gate shard command')
            return updated.replace(line, '', 1)
    require(False, 'unexpected static gate shard command')


def static_gate_execution(record, run, _by_name, _original):
    return {**record, 'run_sha256': hashlib.sha256(static_gate_run(run).encode()).hexdigest()}


def warmed_execution(record, run, _by_name, _original):
    return {**record, 'argv': warmed_shell_commands(run)}


def coverage_venv_cache(records):
    """Restore the isolated coverage venv when its exact dependency key matches."""
    index = next((i for i, record in enumerate(records)
                  if record.get('setup', {}).get('name') == 'Install isolated coverage dependencies'), None)
    require(index is not None, 'missing isolated coverage dependency setup')
    install = records[index]['setup']
    require(install.get('if') == "${{ matrix.shard == 'static' }}", 'coverage setup condition changed')
    old = ('"$COVERAGE_PYTHON" -m venv "$RUNNER_TEMP/hf-coverage-venv"\n'
           '"$RUNNER_TEMP/hf-coverage-venv/bin/python" -m pip install -r requirements.txt '
           '-r config/dependencies/static-check.txt playwright==1.66.0 Pillow==13.0.0 httpx==0.29.0\n')
    require(install['run'].count(old) == 1, 'unexpected isolated coverage install')
    wrapped = ('if [[ -x "$RUNNER_TEMP/hf-coverage-venv/bin/python" ]]; then\n'
               '  echo "Using cached isolated coverage venv"\n'
               'else\n'
               + ''.join('  ' + line + '\n' for line in old.splitlines())
               + 'fi\n')
    cache = {
        'name': 'Cache isolated coverage venv', 'uses': 'actions/cache@v6',
        'if': "${{ matrix.shard == 'static' }}",
        'with': {
            'path': '${{ runner.temp }}/hf-coverage-venv',
            'key': "hf-coverage-venv-${{ runner.os }}-${{ runner.arch }}-py312.16-"
                   "${{ hashFiles('huggingface-search/requirements.txt', "
                   "'huggingface-search/config/dependencies/static-check.txt') }}-"
                   "pw1.66.0-pillow13.0.0-httpx0.29.0-v1",
        },
    }
    updated = {**records[index], 'setup': {**install, 'run': install['run'].replace(old, wrapped, 1)}}
    return records[:index] + [{'label': cache['name'], 'setup': cache}, updated] + records[index + 1:]


SPECIAL_EXECUTIONS = {
    ('*', 'Check TOC landing ownership and cancellation'): toc_execution,
    ('github-search', 'Run Reader flow and cleanup regressions'): reader_flow_execution,
    ('huggingface-search', 'Check backend coverage and quality inventory'): backend_execution,
    ('github-search', 'Check source and exercise static gates'): static_gate_execution,
    ('huggingface-search', 'Check source and exercise static gates'): static_gate_execution,
    ('github-search', 'Check warmed Reader shell reuse'): warmed_execution,
}


def business_execution(job, name, record, by_name, original):
    handler = SPECIAL_EXECUTIONS.get((job, name), SPECIAL_EXECUTIONS.get(('*', name)))
    if handler:
        return handler(record, original[name]['run'], by_name, original)
    commands = ((unittest_command(('tests.reader.browser.test_reader_refactor',), (),
                                  hf=job == 'huggingface-search'),)
                if name == FULL_SUITE else UNITTEST_RUNS.get(name))
    parallel = name in PARALLEL_STEP_NAMES.get(job, ())
    workers = PARALLEL_WORKERS.get(name, 4)
    if commands:
        return ({**record, 'parallel_run': parallel_wrapper(job, commands, workers)} if parallel
                else {**record, 'argv': commands})
    if parallel:
        return {**record, 'parallel_run': parallel_wrapper(job, simple_commands(original[name]['run']), workers)}
    return record


def execution_policy(job, records, historical_steps):
    """Apply reviewed CI optimizations without rewriting the historical evidence."""
    original = {step['name']: step for step in filter(lambda step: 'name' in step, historical_steps)}
    by_name = {record['fields']['name']: record for record in filter(lambda record: 'fields' in record, records)}
    verify_chapter_subset(job, by_name, original)
    adjusted = []
    for record in records:
        record = scope_coverage_setup(job, record)
        name = record.get('fields', {}).get('name')
        if name not in {CHAPTER_SUITE, 'Check static dependency contracts'}:
            adjusted.append(business_execution(job, name, record, by_name, original))
    steps = remove_foliate_setup(adjusted, hf=job == 'huggingface-search', records=True)
    if job == 'huggingface-search':
        steps = coverage_venv_cache(steps)
    return apply_browser_image_setup(job, steps)


def verify_historical_steps(job, records, original_steps):
    named = list(filter(lambda step: isinstance(step, dict) and 'name' in step, original_steps))
    names = [step['name'] for step in named]
    require(len(names) == len(set(names)), f'{job}: duplicate original names')
    by_name = dict(zip(names, named))
    seen = set()
    for record in filter(lambda record: 'fields' in record, records):
        name = record['fields']['name']
        require_all((name in by_name, name not in seen), f'{job}: unknown or duplicate historical step {name}')
        require(record == business_record(by_name[name], record['shard']), f'{job}: historical step mismatch {name}')
        seen.add(name)
    accounted = seen | {record['label'] for record in filter(lambda record: 'setup' in record, records)}
    for name in names:
        require(name in accounted, f'{job}: historical step missing: {name}')


def verify_policy(contract, original_bytes):
    """Authenticate policy and derive every classified business step from history."""
    require(digest(contract) == POLICY_SHA256, 'reviewed policy fingerprint mismatch')
    require(contract.get('baseline_commit') == ORIGINAL_COMMIT[:8], 'invalid baseline commit')
    require(contract.get('baseline_workflow_sha256') == ORIGINAL_SHA256, 'invalid baseline fingerprint')
    require(hashlib.sha256(original_bytes).hexdigest() == ORIGINAL_SHA256, 'historical workflow fingerprint mismatch')
    original = parse(original_bytes.decode('utf-8'))
    for job in JOBS:
        verify_historical_steps(job, contract['matrix_jobs'][job]['steps'], original['jobs'][job]['steps'])
    return original


def manifest_assignment_name(node):
    targets = getattr(node, 'targets', ())
    if (type(node), len(targets)) != (ast.Assign, 1) or not isinstance(targets[0], ast.Name):
        return None
    return targets[0].id if targets[0].id in ('common_core', 'business') else None


def summary_manifest(summary):
    """Read only literal manifest assignments; never execute untrusted workflow code."""
    run = summary['steps'][0]['run']
    require_all((run.startswith("python3 - <<'PY'\n"), run.endswith('\nPY\n')), 'unexpected summary program')
    tree = ast.parse(run[len("python3 - <<'PY'\n"):-len('\nPY\n')])
    values = {}

    def literal(node):
        if isinstance(node, ast.Name):
            require_all((node.id == 'common_core', node.id in values), 'nonliteral manifest')
            return values[node.id]
        if isinstance(node, ast.Constant):
            require(isinstance(node.value, str), 'nonliteral manifest')
            return node.value
        if isinstance(node, ast.Dict):
            keys = list(map(literal, node.keys))
            require(len(keys) == len(set(keys)), 'duplicate manifest key')
            return dict(zip(keys, map(literal, node.values)))
        if isinstance(node, (ast.Tuple, ast.List)):
            return list(map(literal, node.elts))
        raise ContractError('nonliteral manifest')

    for node in tree.body:
        name = manifest_assignment_name(node)
        if name:
            require(name not in values, f'duplicate manifest assignment: {name}')
            values[name] = literal(node.value)
    require('business' in values, 'missing manifest')
    return values['business']


def verify_fixed_jobs(jobs, fixed_jobs):
    # The exact reviewed summary command enforces all four success results.
    for name, expected in fixed_jobs.items():
        require(name in jobs, f'{name}: missing job')
        actual = jobs[name]
        if name == 'firefox-staged-pdf':
            actual = browser_job_settings(name, actual)
            expected = {**expected, 'steps': apply_browser_image_setup(name, remove_foliate_setup(expected['steps']))}
        require(actual == expected, f'{name}: job changed')
    require(set(fixed_jobs) == set(jobs) - set(JOBS), 'incomplete fixed jobs contract')


def business_shard(job, condition, step):
    # The trusted HF history pre-check necessarily precedes setup.
    if (job, step) == ('huggingface-search', 'Test Hugging Face history bridge'):
        require(condition == "${{ matrix.shard == 'static' }}", 'HF history pre-check condition changed')
        return 'static'
    match = _SHARD.fullmatch(condition.strip()) if isinstance(condition, str) else None
    require(match is not None, f'{job}: invalid condition for {step}')
    return match.group(1)


def business_matches(actual, expected, run):
    fields_ok = all((actual['fields'] == expected['fields'], actual['shard'] == expected['shard']))
    if 'backend_selection' in expected:
        names, envelope = backend_selection(run)
        require(not set(names) & RETIRED_BACKEND_TESTS, 'retired reader archive tests are forbidden')
        require(not set(envelope.splitlines(keepends=True)) & RETIRED_MUTATION_COMMANDS,
                'retired reader archive mutation command is forbidden')
        required, expected_envelope = expected['backend_selection']
        required_set = set(required)
        return all((fields_ok, envelope == expected_envelope,
                    tuple(filter(required_set.__contains__, names)) == required))
    key = next(filter(lambda name: name in expected, ('parallel_run', 'argv')), None)
    if key:
        observed = run if key == 'parallel_run' else simple_commands(run)
        return all((fields_ok, observed == expected[key]))
    return actual == expected


def business_steps_by_shard(job, steps, expected_steps):
    require(isinstance(steps, list), f'{job}: missing or extra steps')
    require(len(steps) == len(expected_steps), f'{job}: missing or extra steps')
    seen = set()
    by_shard = {shard: [] for shard in SHARDS}
    for step, expected in zip(steps, expected_steps):
        require(isinstance(step, dict), f'{job}: invalid step')
        if 'setup' in expected:
            require(step == expected['setup'], f"{job}: setup changed: {expected['label']}")
            continue
        name = expected['fields']['name']
        shard = business_shard(job, step.get('if'), name)
        require(shard == expected['shard'], f'{job}: invalid shard for {name}')
        original = dict(filter(lambda item: item[0] != 'if', step.items()))
        actual = business_record(original, shard)
        require(business_matches(actual, expected, original['run']), f'{job}: business step changed: {name}')
        require(name not in seen, f'{job}: duplicate step')
        seen.add(name)
        by_shard[shard].append(name)
    require(seen, f'{job}: no business steps')
    return by_shard


def verify_matrix_job(name, job, policy, historical, declared):
    require(isinstance(job, dict), f'{name}: missing job')
    settings = {k: v for k, v in job.items() if k != 'steps'}
    require(digest(browser_job_settings(name, settings)) == policy['job_sha256'], f'{name}: job configuration changed')
    strategy = job.get('strategy')
    require(isinstance(strategy, dict), f'{name}: invalid matrix')
    require_all((strategy.get('fail-fast') is False, strategy.get('matrix') == {'shard': SHARDS}), f'{name}: invalid matrix')
    expected_steps = execution_policy(name, policy['steps'], historical['steps'])
    by_shard = business_steps_by_shard(name, job.get('steps'), expected_steps)
    require(isinstance(declared, dict), f'{name}: invalid manifest shards')
    require(set(declared) == set(SHARDS), f'{name}: invalid manifest shards')
    for shard in SHARDS:
        names = declared[shard]
        require_all((isinstance(names, list), len(names) == len(set(names)),
                     set(names) == set(by_shard[shard])), f'{name}/{shard}: manifest differs from business steps')


def validate(workflow, contract, original_bytes=None):
    if original_bytes is None:
        original_bytes = ORIGINAL.read_bytes()
    historical = verify_policy(contract, original_bytes)['jobs']
    require(dict(filter(lambda item: item[0] != 'jobs', workflow.items())) == contract['workflow_settings'], 'workflow settings changed')
    jobs = workflow.get('jobs')
    require(isinstance(jobs, dict), 'unexpected workflow jobs')
    require(set(jobs) == set(contract['job_ids']), 'unexpected workflow jobs')
    verify_fixed_jobs(jobs, contract['fixed_jobs'])
    manifest = summary_manifest(jobs['summary'])
    require(isinstance(manifest, dict), 'invalid summary manifest jobs')
    require(set(manifest) == set(JOBS), 'invalid summary manifest jobs')
    for name in JOBS:
        verify_matrix_job(name, jobs.get(name), contract['matrix_jobs'][name], historical[name], manifest[name])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--workflow', type=Path, default=WORKFLOW)
    args = parser.parse_args()
    try:
        contract = json.loads(CONTRACT.read_text(encoding='utf-8'))
        validate(parse(args.workflow.read_text(encoding='utf-8')), contract)
    except (ContractError, OSError, KeyError, TypeError, ValueError, UnicodeError) as exc:
        print(f'Reader matrix contract FAILED: {exc}', file=sys.stderr)
        return 1
    print('Reader matrix contract passed')
    return 0


if __name__ == '__main__':
    sys.exit(main())
