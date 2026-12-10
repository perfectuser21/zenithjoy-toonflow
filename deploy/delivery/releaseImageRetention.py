"""Archive one superseded Canvas image per host maintenance run."""
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import tempfile

from imageTransfer import archiveLimit, boundedArchive, exportCommand, privateDirectory, verifyArchive
from releaseHost import inspect
from releasePolicy import imagePattern
from verifyBusiness import require, rootFile, rootJson


def retirementTarget(container, successors, protected, histories):
    successor = successors.get(container['Name'][1:], {})
    image = container['Config']['Image']
    return (container['State']['Status'] == 'exited' and container['HostConfig']['ReadonlyRootfs']
            and container['Image'] not in protected and image in histories
            and successor.get('predecessorId') == container['Image']
            and successor.get('predecessorImage') == image)


def command(*args):
    return subprocess.run(args, check=True, capture_output=True, text=True, timeout=120).stdout


def pinnedImages(config):
    policy = config['releaseImageRetention']
    files = policy.get('workerEnvironments')
    require(isinstance(files, list) and files, 'missing worker image pins')
    pins = set()
    for file in files:
        rows = rootFile(file, private=True).read_text().splitlines()
        images = [shlex.split(row.partition('=')[2]) for row in rows if row.startswith('TOONFLOW_TRIM_IMAGE=')]
        require(len(images) == 1 and len(images[0]) == 1, 'invalid worker image pin')
        pin = images[0][0]
        require(re.fullmatch(imagePattern, pin) or re.fullmatch(r'sha256:[a-f0-9]{64}', pin),
                'worker image pin must be immutable')
        try:
            details = command('docker', 'image', 'inspect', pin)
        except subprocess.CalledProcessError as error:
            if (not pin.startswith('sha256:') or error.returncode != 1
                    or not (error.stderr or '').strip().endswith('No such image: ' + pin)):
                raise
            pins.add(pin)
        else:
            pins.add(json.loads(details)[0]['Id'])
    return pins


def candidates(config, latest, completed):
    service = config['container']
    current = inspect(service)
    currentRelease = completed[latest]
    successors = {}
    histories = {}
    for transaction in completed.values():
        request = transaction['request']
        name = service + '-before-' + request['runId'] + '-' + request['runAttempt']
        successors[name] = transaction
        histories[request['image']] = request
    request = currentRelease['request']
    rollbackName = service + '-before-' + request['runId'] + '-' + request['runAttempt']
    rollback = inspect(rollbackName)
    require(rollback['Image'] == currentRelease['predecessorId'] and rollback['State']['Status'] == 'exited',
            'latest local rollback image unavailable')
    protected = pinnedImages(config) | {current['Image'], rollback['Image']}
    names = set(command('docker', 'ps', '-a', '--format', '{{.Names}}').splitlines())
    allowedDiff = {'/run', '/run/toonflow-ip-notion.json', '/run/toonflow-trim-secrets',
                   '/run/toonflow-trim-store', '/run/toonflow-trim-worker',
                   '/usr', '/usr/sbin', '/usr/sbin/docker-init'}
    for name in sorted(names.intersection(successors) - {rollbackName}):
        old = inspect(name)
        if not retirementTarget(old, successors, protected, histories):
            continue
        siblingIds = command('docker', 'ps', '-aq', '--no-trunc', '--filter',
                             'ancestor=' + old['Image']).splitlines()
        if siblingIds != [old['Id']]:
            continue
        diff = command('docker', 'diff', name)
        if {line.partition(' ')[2] for line in diff.splitlines()} <= allowedDiff:
            yield name, old, histories[old['Config']['Image']]


def digest(path):
    sha = hashlib.sha256()
    with path.open('rb') as stream:
        for block in iter(lambda: stream.read(8 * 1024**2), b''):
            sha.update(block)
    return sha.hexdigest()


def finishArchived(config, completedBackups, lock, atomicJson):
    state = Path(config['stateDirectory'])
    with lock(state / 'release.lock'):
        latest, completed = completedBackups(config)
        current = inspect(config['container'])
        latestRelease = completed[latest]
        rollbackName = (config['container'] + '-before-' + latestRelease['request']['runId']
                        + '-' + latestRelease['request']['runAttempt'])
        rollback = inspect(rollbackName)
        protected = pinnedImages(config) | {current['Image'], rollback['Image']}
        completedRequests = [transaction['request'] for transaction in completed.values()]
        names = set(command('docker', 'ps', '-a', '--format', '{{.Names}}').splitlines())
        retired = []
        for path in sorted(state.glob('retiredImageReceipt-*.json')):
            manifest = rootJson(path, private=True)
            name = path.name.removeprefix('retiredImageReceipt-').removesuffix('.json')
            request = manifest.get('request', {})
            imageId = manifest.get('imageArchive', {}).get('imageId')
            require(manifest.get('format') == 'canvas-archived-image-v1'
                    and request in completedRequests
                    and re.fullmatch(re.escape(config['container']) + r'-before-[0-9]+-[0-9]+', name),
                    'invalid retired image receipt')
            if manifest.get('retired') is True or imageId in protected or name == rollbackName:
                continue
            if name in names:
                container = inspect(name)
                require(container['Id'] == manifest['containerId'] and container['Image'] == imageId
                        and container['State']['Status'] == 'exited', 'retired container identity changed')
                command('docker', 'container', 'rm', container['Id'])
            try:
                image = json.loads(command('docker', 'image', 'inspect', request['image']))[0]
            except subprocess.CalledProcessError as error:
                if error.returncode != 1 or 'No such image' not in error.stderr:
                    raise
            else:
                require(image['Id'] == imageId, 'retired image identity changed')
                command('docker', 'image', 'rm', request['image'])
            atomicJson(path, {**manifest, 'retired': True})
            retired.append(name)
        return retired


def archiveOne(config, archive, completedBackups, lock, atomicJson):
    state = Path(config['stateDirectory'])
    retired = finishArchived(config, completedBackups, lock, atomicJson)
    if retired:
        return retired
    with lock(state / 'release.lock'):
        latest, completed = completedBackups(config)
        target = next(candidates(config, latest, completed), None)
    if target is None:
        return []
    name, old, request = target
    maximum = archiveLimit(config)
    directory = privateDirectory(config)
    with tempfile.TemporaryDirectory(prefix='retiredImage-', dir=directory) as temporary:
        artifact = Path(temporary) / 'image.oci'
        boundedArchive(exportCommand(request['image']), artifact, maximum)
        verifyArchive(artifact, request, maximum)
        receipt = {'imageId': old['Image'], 'capsuleSha256': digest(artifact),
                   'capsuleCapacityBytes': artifact.stat().st_size}
        archive.upload(artifact, receipt)
        remote = archive.verify(receipt)
        with lock(state / 'release.lock'):
            latest, completed = completedBackups(config)
            confirmation = next((row for row in candidates(config, latest, completed) if row[0] == name), None)
            if confirmation is None or confirmation[1]['Id'] != old['Id'] or confirmation[2] != request:
                return []
            path = state / ('retiredImageReceipt-' + name + '.json')
            manifest = {'format': 'canvas-archived-image-v1', 'containerId': old['Id'],
                        'request': request, 'imageArchive': {**receipt, **remote},
                        'config': old['Config'], 'hostConfig': old['HostConfig'], 'mounts': old['Mounts'],
                        'network': old['NetworkSettings']['Networks']}
            if path.exists():
                require(rootJson(path, private=True) == manifest, 'retired image receipt mismatch')
            else:
                atomicJson(path, manifest)
        return finishArchived(config, completedBackups, lock, atomicJson)


def restoreImage(config, archive, name, target):
    require(re.fullmatch(re.escape(config['container']) + r'-before-[0-9]+-[0-9]+', name), 'invalid predecessor name')
    path = Path(config['stateDirectory']) / ('retiredImageReceipt-' + name + '.json')
    manifest = rootJson(path, private=True)
    require(manifest.get('format') == 'canvas-archived-image-v1', 'unknown image archive receipt')
    receipt = manifest['imageArchive']
    require(target.is_absolute() and not target.exists(), 'restore requires a new absolute output path')
    maximum = archiveLimit(config)
    require(0 < receipt['capsuleCapacityBytes'] <= maximum, 'invalid image archive size')
    with tempfile.TemporaryDirectory(prefix='.imageRestore-', dir=target.parent) as temporary:
        artifact = Path(temporary) / 'image.oci'
        descriptor = os.open(artifact, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(descriptor, 'wb') as output:
            archive.verify(receipt, output)
            output.flush()
            os.fsync(output.fileno())
        verifyArchive(artifact, manifest['request'], maximum)
        os.link(artifact, target)
    return {'container': name, 'image': manifest['request']['image']}
