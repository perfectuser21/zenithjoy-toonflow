#!/usr/bin/env python3
"""Move superseded rollback capsules to an environment-specific encrypted archive."""
import contextlib
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tempfile

from releaseHost import inspect, resolvedTransaction
from releaseImageRetention import archiveOne, restoreImage
from releasePolicy import publicOrigins
from verifyBusiness import rootFile, rootJson, require
from stagingBackupArchive import CosArchive, archiveKey, formatName
from volumeSnapshot import reserve


def syncDirectory(path):
    fd = os.open(path, os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def atomicJson(path, data):
    fd, temporary = tempfile.mkstemp(prefix='.coldArchive-', dir=path.parent)
    try:
        with os.fdopen(fd, 'w') as stream:
            json.dump(data, stream)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
        syncDirectory(path.parent)
    finally:
        Path(temporary).unlink(missing_ok=True)


def fingerprint(path):
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1, 'invalid backup file')
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns


def eligible(capsule, latest):
    folder = capsule.parent
    return (folder.name != latest and not folder.is_symlink() and capsule.is_file() and not capsule.is_symlink()
            and not os.path.lexists(folder / 'compactArchive.json')
            and not any(folder.glob('referenceFor-*.json')))


def backupReceipt(backup, identifier):
    require(isinstance(identifier, str) and re.fullmatch(r'[1-9][0-9]{0,19}', identifier),
            'invalid backup identity')
    folder = backup / identifier
    receipt = rootJson(folder / 'receipt.json', private=True)
    require(receipt.get('backupId') == identifier
            and all(receipt.get(key) is True for key in
                    ('backupVerified', 'restoreVerified', 'quotaRestoreVerified'))
            and type(receipt.get('capsuleCapacityBytes')) is int
            and 0 < receipt['capsuleCapacityBytes'] <= 64 * 1024**3
            and re.fullmatch(r'[a-f0-9]{64}', receipt.get('capsuleSha256', '')), 'invalid backup receipt')
    return receipt


def releaseBackupReceipt(backup, identifier, transaction):
    receipt = backupReceipt(backup, identifier)
    require(transaction['backup'] == receipt
            and receipt.get('sourceSha') == transaction['request']['sourceSha'], 'release backup receipt mismatch')
    return receipt


def command(args):
    return subprocess.run(args, check=True, capture_output=True, text=True, timeout=1800).stdout


def retire(capsule, expected, receipt, verified, *, environment='staging', failed=False):
    archive = capsule.parent / ('failedColdArchive.json' if failed else 'coldArchive.json')
    require(verified.get('key') == archiveKey(receipt, environment)
            and all(verified.get(field) == receipt[field] for field in
                    ('capsuleSha256', 'capsuleCapacityBytes')), 'archive identity mismatch')
    pointer = {'format': formatName, 'backupId': receipt['backupId'],
               'capsulePath': str(capsule), **verified}
    if os.path.lexists(archive):
        require(rootJson(archive, private=True) == pointer, 'archive pointer mismatch')
        if not capsule.exists():
            return False
    require(fingerprint(capsule) == expected, 'backup changed during archival')
    require(not command(['losetup', '--associated', str(capsule)]).strip(), 'backup is attached')
    if not archive.exists():
        atomicJson(archive, pointer)
    capsule.unlink()
    syncDirectory(capsule.parent)
    return True


@contextlib.contextmanager
def lock(path, *, shared=False):
    flags = os.O_RDONLY if shared else os.O_CREAT | os.O_RDWR
    fd = os.open(path, flags | os.O_NOFOLLOW, 0o600)
    try:
        mode = fcntl.LOCK_SH if shared else fcntl.LOCK_EX
        fcntl.flock(fd, mode | fcntl.LOCK_NB)
        yield
    finally:
        os.close(fd)


def completedBackups(config, *, running=None):
    state = Path(config['stateDirectory'])
    environment = config['environment']
    if running is None:
        running = inspect(config['container'])
    require(running['State']['Running'], 'staging application is not running')
    completed = {}
    for path in state.glob('[0-9]*-[0-9]*.json'):
        transaction = rootJson(path, private=True)
        require(resolvedTransaction(state, path, environment), 'unresolved release transaction')
        if transaction.get('phase') == 'completed':
            request = transaction['request']
            require(request['environment'] == environment, 'unexpected release environment')
            identifier = transaction['backup']['backupId']
            require(isinstance(identifier, str) and re.fullmatch(r'[1-9][0-9]{0,19}', identifier),
                    'invalid transaction backup identity')
            completed[identifier] = transaction
    require(completed, 'no verified staging release')
    latest = max(completed, key=int)
    current = completed[latest]
    require(running['Config']['Image'] == current['request']['image'], 'latest verified release is not running')
    backups = Path(config['backupDirectory'])
    receipt = releaseBackupReceipt(backups, latest, current)
    require(rootFile(backups / latest / 'capsule.ext4', private=True).stat().st_size
            == receipt['capsuleCapacityBytes'], 'latest local rollback unavailable')
    return latest, completed


def failedBackups(config, latest):
    state = Path(config['stateDirectory'])
    backup = Path(config['backupDirectory'])
    failed = set()
    protected = set()
    for path in state.glob('[0-9]*-[0-9]*.json'):
        transaction = rootJson(path, private=True)
        if 'backup' in transaction:
            protected.add(transaction['backup']['backupId'])
        if transaction.get('phase') == 'backupFailedBeforeSwitch' and resolvedTransaction(state, path, config['environment']):
            identifier = transaction['attemptedBackupId']
            if identifier in failed:
                protected.add(identifier)
            failed.add(identifier)
    candidates = set()
    for identifier in failed - protected:
        folder = backup / identifier
        capsule = folder / 'capsule.ext4'
        if (eligible(capsule, latest)
                and not os.path.lexists(folder / 'receipt.json')
                and not os.path.lexists(folder / 'coldArchive.json')):
            info = capsule.lstat()
            if info.st_nlink == 1 and 0 < info.st_size <= 64 * 1024**3:
                candidates.add(identifier)
    return candidates


def failedManifest(capsule, expected):
    require(0 < expected[2] <= 64 * 1024**3, 'invalid failed capsule size')
    require(not command(['losetup', '--associated', str(capsule)]).strip(), 'failed capsule is attached')
    digest = hashlib.sha256()
    with capsule.open('rb') as stream:
        for block in iter(lambda: stream.read(8 * 1024**2), b''):
            digest.update(block)
    require(fingerprint(capsule) == expected, 'failed capsule changed during hashing')
    return {'backupId': capsule.parent.name, 'capsuleCapacityBytes': expected[2], 'capsuleSha256': digest.hexdigest()}


def requireEnvironment(config, environment):
    require(config.get('environment') == environment and config.get('publicOrigin') == publicOrigins[environment],
            'backup retention environment mismatch')


def availableBytes(path):
    info = os.statvfs(path)
    return info.f_bavail * info.f_frsize


def localCapsuleUsage(backup, latest, completed, failed=()):
    usage = {}
    for folder in backup.iterdir():
        if not re.fullmatch(r'[1-9][0-9]{0,19}', folder.name) or folder.is_symlink() or not folder.is_dir():
            continue
        capsule = folder / 'capsule.ext4'
        try:
            info = capsule.lstat()
        except FileNotFoundError:
            continue
        if not stat.S_ISREG(info.st_mode):
            continue

        identifier = folder.name
        if identifier == latest:
            reason = 'currentRollback'
        elif identifier in failed:
            reason = 'eligibleFailedBeforeSwitch'
        elif any(folder.glob('referenceFor-*.json')):
            reason = 'referencedAnchor'
        elif os.path.lexists(folder / 'compactArchive.json'):
            reason = 'localCopyWithCompactArchive'
        else:
            try:
                transaction = completed.get(identifier)
                receipt = (releaseBackupReceipt(backup, identifier, transaction) if transaction
                           else backupReceipt(backup, identifier))
                require(info.st_nlink == 1 and info.st_size == receipt['capsuleCapacityBytes'],
                        'backup file does not match its receipt')
            except (OSError, RuntimeError, KeyError, ValueError, TypeError, AttributeError):
                reason = 'unfinishedOrInvalid'
            else:
                if latest is None:
                    reason = 'verifiedReleaseUnconfirmed'
                elif transaction and eligible(capsule, latest):
                    reason = 'eligibleComplete'
                else:
                    reason = 'verifiedOutsideCompletedRelease'
        bucket = usage.setdefault(reason, {'capsules': 0, 'allocatedBytes': 0})
        bucket['capsules'] += 1
        bucket['allocatedBytes'] += info.st_blocks * 512
    return usage


def backupAudit(config):
    state = Path(config['stateDirectory'])
    backup = Path(config['backupDirectory'])
    result = {'environment': config['environment'], 'rootAvailableBytes': None,
              'backupAvailableBytes': None, 'capsulesByReason': None, 'nextBackupEstimate': None}
    try:
        result['rootAvailableBytes'] = availableBytes('/')
        result['backupAvailableBytes'] = availableBytes(backup)
        # Docker observation can be slow. Do not hold the release lock while it runs.
        try:
            running = inspect(config['container'])
        except (OSError, RuntimeError, ValueError, IndexError):
            running = {}
        with lock(state / 'release.lock', shared=True):
            try:
                latest, completed = completedBackups(config, running=running)
            except (OSError, RuntimeError, KeyError, ValueError, TypeError, AttributeError):
                latest, completed = None, {}
            failed = failedBackups(config, latest) if latest is not None else ()
            result['capsulesByReason'] = localCapsuleUsage(backup, latest, completed, failed)
            result['backupAvailableBytes'] = availableBytes(backup)
            if latest is None:
                return {**result, 'status': 'releaseStateUnverified'}
            capacity = completed[latest]['backup']['capsuleCapacityBytes']
            result['nextBackupEstimate'] = {
                'basisBackupId': latest, 'capsuleCapacityBytes': capacity, 'reserveBytes': reserve,
                'requiredBytes': capacity + reserve,
                'remainingBytes': result['backupAvailableBytes'] - capacity - reserve,
            }
            return {**result, 'status': 'observed'}
    except BlockingIOError:
        return {**result, 'status': 'releaseInProgress'}
    except OSError:
        return {**result, 'status': 'auditUnavailable'}


def run(config, archive, *, environment='staging'):
    requireEnvironment(config, environment)
    require(archive.environment == environment, 'backup archive environment mismatch')
    backup = Path(config['backupDirectory'])
    state = Path(config['stateDirectory'])
    allowed = set()
    with lock(state / 'release.lock'):
        latest, transactions = completedBackups(config)
        for identifier in transactions:
            if eligible(backup / identifier / 'capsule.ext4', latest):
                allowed.add(identifier)
        failures = failedBackups(config, latest)
    retired = []
    retiredFailed = []
    for identifier in sorted(allowed | failures, key=int):
        capsule = rootFile(backup / identifier / 'capsule.ext4', private=True)
        failed = identifier in failures
        expected = fingerprint(capsule)
        receipt = (failedManifest(capsule, expected) if failed
                   else releaseBackupReceipt(backup, identifier, transactions[identifier]))
        require(expected[2] == receipt['capsuleCapacityBytes'], 'backup size mismatch')
        archive.upload(capsule, receipt)
        # Do network reads without the release lock. Revalidate the archive
        # candidate under that lock before changing the local restore route.
        verified = archive.verify(receipt)
        with lock(state / 'release.lock'):
            latest, completed = completedBackups(config)
            if failed:
                if identifier in failedBackups(config, latest) and retire(
                        capsule, expected, receipt, verified, environment=environment, failed=True):
                    retiredFailed.append(identifier)
            elif identifier in completed and eligible(capsule, latest):
                require(releaseBackupReceipt(backup, identifier, completed[identifier]) == receipt, 'backup receipt changed')
                if retire(capsule, expected, receipt, verified, environment=environment):
                    retired.append(identifier)
    return {'retiredBackups': retired, 'retiredFailedBackups': retiredFailed}


def restore(config, archive, identifier, target, *, environment='staging', failed=False):
    backup = Path(config['backupDirectory'])
    require(re.fullmatch(r'[1-9][0-9]{0,19}', identifier), 'invalid backup identity')
    saved = rootJson(backup / identifier / ('failedColdArchive.json' if failed else 'coldArchive.json'), private=True)
    if failed:
        require(type(saved.get('capsuleCapacityBytes')) is int and 0 < saved['capsuleCapacityBytes'] <= 64 * 1024**3
                and re.fullmatch(r'[a-f0-9]{64}', saved.get('capsuleSha256', '')), 'invalid failed archive receipt')
        receipt = {**saved, 'backupId': identifier}
    else:
        receipt = backupReceipt(backup, identifier)
    expected = {'format': formatName, 'backupId': identifier, 'key': archiveKey(receipt, environment),
                'capsulePath': str(backup / identifier / 'capsule.ext4'),
                'capsuleSha256': receipt['capsuleSha256'],
                'capsuleCapacityBytes': receipt['capsuleCapacityBytes']}
    if failed and saved.get('classification') == 'failedReleaseEvidence':
        legacy = {key: saved.get(key) for key in
                  ('releaseKey', 'latestSafeBackupAtStart', 'latestSafeBackupAtRetirement')}
        require(re.fullmatch(r'[0-9]+-[0-9]+', legacy['releaseKey'] or '')
                and all(re.fullmatch(r'[1-9][0-9]{0,19}', legacy[key] or '') for key in
                        ('latestSafeBackupAtStart', 'latestSafeBackupAtRetirement')), 'invalid older archive pointer')
        expected.update(classification='failedReleaseEvidence', **legacy)
    require(saved == expected, 'cold archive pointer mismatch')
    require(target.is_absolute() and target.parent.resolve(strict=True) == target.parent,
            'restore requires a canonical output path')
    info = target.parent.lstat()
    require(info.st_uid == 0 and not info.st_mode & 0o077
            and not target.is_relative_to(Path(config['dataDirectory'])), 'unsafe restore destination')
    require(not os.path.lexists(target), 'restore output already exists')
    fd, temporary = tempfile.mkstemp(prefix='.capsuleRestore-', dir=target.parent)
    try:
        with os.fdopen(fd, 'wb') as output:
            archive.verify(receipt, output)
            output.flush()
            os.fsync(output.fileno())
        os.link(temporary, target)
        syncDirectory(target.parent)
    finally:
        Path(temporary).unlink(missing_ok=True)
    return {'backupId': identifier, 'capsuleSha256': receipt['capsuleSha256']}


def main():
    require(os.geteuid() == 0, 'root required')
    config = rootJson('/etc/aivideo/release.json')
    arguments = sys.argv[1:]
    environment = 'production' if arguments[:1] == ['--production'] else 'staging'
    if environment == 'production':
        arguments = arguments[1:]
    requireEnvironment(config, environment)
    if arguments == ['--audit']:
        print(json.dumps(backupAudit(config)), flush=True)
        return
    if len(arguments) == 3 and arguments[0] == '--restore-image':
        archive = CosArchive(environment=environment)
        print(json.dumps(restoreImage(config, archive, arguments[1], Path(arguments[2]))))
        return
    if len(arguments) == 3 and arguments[0] in ('--restore', '--restore-failed'):
        archive = CosArchive(environment=environment)
        print(json.dumps(restore(config, archive, arguments[1], Path(arguments[2]), environment=environment,
                                 failed=arguments[0] == '--restore-failed')))
        return
    require(not arguments, 'invalid retention arguments')
    try:
        archive = CosArchive(environment=environment)
        with lock(Path(config['stateDirectory']) / 'backupRetention.lock'):
            result = run(config, archive, environment=environment)
            if config.get('releaseImageRetention'):
                result['retiredImages'] = archiveOne(config, archive, completedBackups, lock, atomicJson)
    except Exception:
        print(json.dumps({'audit': backupAudit(config)}), flush=True)
        raise
    print(json.dumps({**result, 'audit': backupAudit(config)}), flush=True)


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        # The downloader or cloud client can include credentials in errors.
        print('旧备份归档待重试: ' + type(error).__name__, file=sys.stderr)
        sys.exit(1)
