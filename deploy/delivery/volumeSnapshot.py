#!/usr/bin/env python3
"""完整原始卷的稀疏复制；容量由预分配的备份胶囊硬限制。"""
import os
from pathlib import Path
import stat
import json
import subprocess
import time

quantum = 1024 * 1024
reserve = 1024 ** 3
restoreCowBytes = 256 * quantum
restoreScratchReserve = restoreCowBytes + 64 * quantum


def scanVolume(source, timeout=90):
    source = Path(source)
    info = source.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_size <= 0:
        raise RuntimeError('volume must be a nonempty regular file')
    deadline = time.monotonic() + timeout
    nonzero = 0
    zero = bytes(quantum)
    with source.open('rb', buffering=0) as handle:
        while chunk := handle.read(quantum):
            if time.monotonic() > deadline:
                raise RuntimeError('volume scan timed out')
            if chunk != zero[:len(chunk)]:
                nonzero += 1
    # 这是准入估算，不将文件系统元数据常数冒充硬上界；胶囊满额即失败。
    return {'logicalBytes': info.st_size, 'nonzeroQuanta': nonzero,
            'estimatedPayloadBytes': nonzero * quantum}


def capsuleSize(config, estimatedPayloadBytes):
    ceiling = config.get('backupCapsuleBytes')
    if type(ceiling) is not int or not 256 * quantum <= ceiling <= 64 * reserve or ceiling % quantum:
        raise RuntimeError('explicit bounded backup capsule capacity required')
    if type(estimatedPayloadBytes) is not int or estimatedPayloadBytes < 0:
        raise RuntimeError('invalid backup payload estimate')
    # Allow for ext4 metadata before formatting. The mounted free space is checked separately.
    margin = (estimatedPayloadBytes + 19) // 20
    required = estimatedPayloadBytes + restoreScratchReserve + margin
    size = ((required + quantum - 1) // quantum) * quantum
    if size > ceiling:
        raise RuntimeError(f'configured backup capsule too small for estimated contents ({size} bytes required, {ceiling} bytes configured)')
    return size


def requireRestoreOverlay():
    if not Path('/dev/mapper/control').is_char_device():
        raise RuntimeError('device mapper control unavailable')
    for tool in ('losetup', 'blockdev'):
        subprocess.run([tool, '--version'], check=True, capture_output=True, timeout=15)
    targets = subprocess.run(['dmsetup', 'targets'], check=True, capture_output=True, text=True, timeout=15)
    if any(line.split()[:1] == ['snapshot'] for line in targets.stdout.splitlines()):
        return
    # Some hosts load dm_snapshot on first use. Check that it can be loaded without changing the host.
    if Path('/proc/sys/kernel/modules_disabled').read_text().strip() != '0':
        raise RuntimeError('device mapper snapshot target unavailable')
    subprocess.run(['modprobe', '--dry-run', 'dm_snapshot'], check=True, capture_output=True, timeout=15)


def requireCapsuleFilesystem(directory):
    result = subprocess.run(['findmnt','-J','-T',str(directory),'-o','FSTYPE,OPTIONS'],
                            capture_output=True,text=True,check=True,timeout=15)
    mount = json.loads(result.stdout)['filesystems'][0]
    if mount['fstype'] != 'ext4' or os.statvfs(directory).f_frsize != 4096:
        raise RuntimeError('bounded capsule requires ext4 with 4KiB allocation blocks')


def availableSpace(directory):
    stats = os.statvfs(directory)
    return stats.f_bavail * stats.f_frsize


def backupCapacity(config):
    volume = Path(config['volumeImage'])
    backup = Path(config['backupDirectory'])
    if backup.is_symlink() or not backup.is_dir():
        raise RuntimeError('backup directory missing')
    estimate = scanVolume(volume, timeout=180)
    capacity = capsuleSize(config, estimate['estimatedPayloadBytes'])
    available = availableSpace(backup)
    required = capacity + reserve
    return {**estimate, 'capsuleCapacityBytes': capacity, 'reserveBytes': reserve,
            'requiredBytes': required, 'availableBytes': available, 'remainingBytes': available - required}


def requireSpace(directory, required):
    available = availableSpace(directory)
    if available < required:
        raise RuntimeError(f'insufficient bounded backup storage ({available} bytes available, {required} bytes required)')


def sparseCopy(source, target, timeout=90, *, maxPayloadBytes=None, contentDigest=None):
    source, target = Path(source), Path(target)
    info = source.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_size <= 0:
        raise RuntimeError('invalid sparse copy source')
    deadline = time.monotonic() + timeout
    zero = bytes(quantum)
    with source.open('rb', buffering=0) as incoming:
        fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        try:
            offset = 0
            nonzero = 0
            while chunk := incoming.read(quantum):
                if time.monotonic() > deadline:
                    raise RuntimeError('volume copy timed out')
                if contentDigest is not None:
                    contentDigest.update(chunk)
                if chunk != zero[:len(chunk)]:
                    nonzero += 1
                    if maxPayloadBytes is not None and nonzero * quantum > maxPayloadBytes:
                        raise RuntimeError('insufficient bounded backup storage '
                                           f'({maxPayloadBytes} bytes available for payload, at least {nonzero * quantum} bytes required)')
                    written = 0
                    while written < len(chunk):
                        count = os.pwrite(fd, chunk[written:], offset + written)
                        if count <= 0:
                            raise RuntimeError('incomplete volume copy')
                        written += count
                offset += len(chunk)
            if offset != info.st_size:
                raise RuntimeError('volume size changed during copy')
            os.ftruncate(fd, offset)
            os.fsync(fd)
        finally:
            os.close(fd)
    return {'logicalBytes': offset, 'nonzeroQuanta': nonzero,
            'estimatedPayloadBytes': nonzero * quantum}
