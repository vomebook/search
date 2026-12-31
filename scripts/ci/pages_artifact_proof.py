"""Bind the selected generation and complete candidate tree across artifact tests."""
import hashlib
import json
from concurrent.futures import ThreadPoolExecutor
import os
from pathlib import Path, PurePosixPath
import re
import sys
import tarfile

MANIFEST = 'data/generation-manifest.json'
SITE_LIMIT = 1024 ** 3


def file_sha(stream):
    digest = hashlib.sha256()
    size = 0
    for block in iter(lambda: stream.read(1024 * 1024), b''):
        digest.update(block)
        size += len(block)
    return digest.digest(), size


def summarize(files, generation, manifest, total_bytes):
    if not re.fullmatch(r'[0-9a-f]{64}', generation) or generation == '0' * 64:
        raise ValueError('Invalid selected generation')
    if not manifest or json.loads(manifest).get('generation') != generation:
        raise ValueError('Candidate generation differs from selected generation')
    if type(total_bytes) is not int or total_bytes <= 0:
        raise ValueError('Invalid Pages site size')
    if total_bytes > SITE_LIMIT:
        raise ValueError('Pages site exceeds 1 GiB')
    digest = hashlib.sha256()
    for filename, file_hash in sorted(files.items()):
        name = filename.encode('utf-8')
        digest.update(len(name).to_bytes(8, 'big'))
        digest.update(name)
        digest.update(file_hash)
    return {'generation': generation, 'files': len(files), 'bytes': total_bytes, 'sha256': digest.hexdigest()}


def _artifact_entries(root):
    entries = []
    def walk(directory, prefix):
        with os.scandir(directory) as iterator:
            for entry in iterator:
                relative = prefix + entry.name
                if entry.is_symlink():
                    raise ValueError('Artifact symlinks are not allowed')
                if entry.is_dir(follow_symlinks=False):
                    walk(entry.path, relative + '/')
                elif entry.is_file(follow_symlinks=False):
                    entries.append((entry.path, relative))
                else:
                    raise ValueError('Unexpected artifact entry')
    walk(root, '')
    return entries


def _hash_artifact_chunk(chunk):
    hashed = []
    total = 0
    for filename, relative in chunk:
        with open(filename, 'rb') as stream:
            digest, size = file_sha(stream)
        hashed.append((relative, digest))
        total += size
    return hashed, total


def fingerprint(root, generation):
    root = Path(root)
    if not root.is_dir() or root.is_symlink():
        raise ValueError('Invalid artifact root')
    entries = _artifact_entries(root)
    workers = min(16, max(2, len(entries)))
    chunks = [entries[index::workers] for index in range(workers)] if entries else []
    files = {}
    total_bytes = 0
    if chunks:
        with ThreadPoolExecutor(max_workers=workers, thread_name_prefix='pages-fingerprint') as pool:
            for hashed, size in pool.map(_hash_artifact_chunk, chunks):
                files.update(hashed)
                total_bytes += size
    return summarize(files, generation, (root / MANIFEST).read_bytes(), total_bytes)


def validate_member(member, path, seen):
    name = PurePosixPath(path)
    if (name.is_absolute() or '..' in name.parts or name.as_posix() != path
            or path in seen or not (member.isdir() or member.isreg())):
        raise ValueError('Unexpected uploaded Pages artifact entry')


def uploaded_fingerprint(archive, generation):
    """Hash the official Pages artifact's actual files without extracting it."""
    files, seen, manifest = {}, set(), None
    total_bytes = 0
    with tarfile.open(archive, 'r:') as tar:
        for member in tar:
            path = member.name.removeprefix('./')
            if path == '.' and member.isdir():
                continue
            validate_member(member, path, seen)
            seen.add(path)
            if member.isdir():
                continue
            with tar.extractfile(member) as stream:
                if path == MANIFEST:
                    manifest = stream.read(1024 * 1024 + 1)
                    if len(manifest) > 1024 * 1024:
                        raise ValueError('Oversized uploaded Search manifest')
                    files[path] = hashlib.sha256(manifest).digest()
                    total_bytes += len(manifest)
                else:
                    digest, size = file_sha(stream)
                    files[path] = digest
                    total_bytes += size
    return summarize(files, generation, manifest, total_bytes)


def main():
    if len(sys.argv) != 4 or sys.argv[1] not in ('record', 'verify', 'verify-upload'):
        raise ValueError('Expected record|verify ROOT PROOF or verify-upload TAR PROOF')
    action, root, proof = sys.argv[1:]
    calculate = uploaded_fingerprint if action == 'verify-upload' else fingerprint
    result = calculate(root, os.environ['SELECTED_GENERATION'])
    path = Path(proof)
    if action == 'record':
        path.write_text(json.dumps(result, sort_keys=True) + '\n', encoding='utf-8')
    elif json.loads(path.read_text(encoding='utf-8')) != result:
        raise ValueError('Artifact changed after its tests')
    print(json.dumps(result, sort_keys=True))


if __name__ == '__main__':
    main()
