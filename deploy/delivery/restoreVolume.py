#!/usr/bin/env python3
"""在只读备份的有限写时复制层中核验 ext4 project quota 恢复。"""
from contextlib import contextmanager
import errno
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import subprocess
import sys
from uuid import uuid4
from volumeSnapshot import requireSpace, restoreCowBytes


def run(args, timeout=120, **options):
    return subprocess.run(args, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                          text=True, timeout=timeout, **options).stdout


def parseQuotaRow(output, mount):
    rows = [fields for line in output.splitlines() if (fields := line.split()) and fields[-1] == str(mount)]
    if len(rows) != 1:
        raise RuntimeError('quota report missing')
    values = rows[0]
    # xfs_quota wraps the filesystem column onto its own line for long mapper names.
    if values[0].startswith('/dev/'):
        values = values[1:]
    if len(values) < 4 or not all(value.isascii() and value.isdecimal() for value in values[:3]):
        raise RuntimeError('quota report invalid')
    return [int(value) for value in values[:3]]


def attachLoop(path, *, readOnly=False):
    args = ['losetup', '--find', '--show']
    if readOnly:
        args.append('--read-only')
    device = run([*args, str(path)]).strip()
    if not re.fullmatch(r'/dev/loop[0-9]+', device):
        raise RuntimeError('unexpected restore loop device')
    return device


@contextmanager
def restoreOverlay(snapshot, mount):
    scratch = snapshot.parent / 'quotaRestore.ext4'
    size = snapshot.stat().st_size
    if size <= 0 or size % 512:
        raise RuntimeError('invalid restore snapshot size')
    requireSpace(snapshot.parent, restoreCowBytes)
    fd = os.open(scratch, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        os.posix_fallocate(fd, 0, restoreCowBytes)
    finally:
        os.close(fd)

    name = 'aivideo-restore-' + uuid4().hex
    origin = cow = None
    mapped = mounted = False
    try:
        origin = attachLoop(snapshot, readOnly=True)
        if run(['blockdev', '--getro', origin]).strip() != '1':
            raise RuntimeError('restore origin is not read-only')
        cow = attachLoop(scratch)
        sectors = size // 512
        run(['dmsetup', 'create', name, '--table', f'0 {sectors} snapshot {origin} {cow} N 8'])
        mapped = True
        run(['mount', '-t', 'ext4', '-o', 'nosuid,nodev,noexec,prjquota', f'/dev/mapper/{name}', str(mount)])
        mounted = True
        yield
        run(['umount', str(mount)])
        mounted = False
        status = run(['dmsetup', 'status', name]).strip()
        match = re.fullmatch(rf'0\s+{sectors}\s+snapshot\s+([0-9]+)/([0-9]+)\s+([0-9]+)', status)
        if not match:
            raise RuntimeError('restore snapshot invalid or overflowed')
        used, total, metadata = map(int, match.groups())
        if not 0 <= metadata <= used < total <= restoreCowBytes // 512:
            raise RuntimeError('restore snapshot exceeded scratch capacity')
    finally:
        # Stop cleanup at a failed dependency. An attached scratch stays available for inspection.
        if mounted:
            run(['umount', str(mount)])
        if mapped:
            run(['dmsetup', 'remove', name])
        if cow:
            run(['losetup', '--detach', cow])
        if origin:
            run(['losetup', '--detach', origin])


def main():
    if os.geteuid() != 0:
        raise RuntimeError('root required')
    config = json.loads(Path('/etc/aivideo/release.json').read_text())
    request = json.load(sys.stdin)
    snapshot = Path(request['snapshot'])
    root = Path(config['backupDirectory']).resolve(strict=True)
    if snapshot.is_symlink() or snapshot.resolve().parent.parent.parent != root or snapshot.parent.name != 'payload' or snapshot.name != 'data.ext4':
        raise RuntimeError('snapshot outside controlled backups')
    if not re.fullmatch(r'[0-9]+', snapshot.parent.parent.name):
        raise RuntimeError('invalid backup identity')
    for path in (snapshot, snapshot.parent, snapshot.parent.parent, root):
        info = path.lstat()
        if info.st_uid != 0 or info.st_mode & 0o077:
            raise RuntimeError('backup permissions invalid')
    if not stat.S_ISREG(snapshot.stat().st_mode) or snapshot.stat().st_size <= 0:
        raise RuntimeError('snapshot must be a nonempty regular file')
    copy = snapshot.parent / 'quotaRestore.ext4'
    mount = snapshot.parent / 'quotaRestore'
    if copy.exists() or mount.exists():
        raise RuntimeError('restore attempt already exists')
    # 只允许在本次预分配胶囊内恢复，零洞增长和配额探针受该固定容量限制。
    mounted = json.loads(run(['findmnt','-J','-T',str(snapshot.parent),'-o','TARGET,SOURCE,FSTYPE']))['filesystems'][0]
    if mounted['target'] != str(snapshot.parent) or mounted['fstype'] != 'ext4':
        raise RuntimeError('restore requires bounded capsule mount')
    backing = json.loads(run(['losetup','-J','-l',mounted['source']]))['loopdevices'][0]['back-file']
    if Path(backing).resolve() != snapshot.parent.parent / 'capsule.ext4':
        raise RuntimeError('restore capsule backing mismatch')
    mount.mkdir(mode=0o700)
    with restoreOverlay(snapshot, mount):
        def quota(command):
            result = subprocess.run(['xfs_quota', '-f', '-x', '-c', command, str(mount)],
                                    check=True, capture_output=True, text=True, timeout=20,
                                    env={'PATH':'/usr/sbin:/usr/bin:/sbin:/bin','LC_ALL':'C'})
            if result.stderr.strip():
                raise RuntimeError('quota command reported error')
            return result.stdout
        state = quota('state -p')
        if not re.search(r'(?m)^\s*Accounting: ON\s*$',state) or not re.search(r'(?m)^\s*Enforcement: ON\s*$',state):
            raise RuntimeError('quota enforcement not restored')
        mountDevice = mount.stat().st_dev
        def clonePath(relative):
            current = mount
            for part in Path(relative).parts:
                if part in ('..', '/', '.'):
                    raise RuntimeError('invalid clone relative path')
                current = current / part
                info = current.lstat()
                if stat.S_ISLNK(info.st_mode) or info.st_dev != mountDevice:
                    raise RuntimeError('clone path escapes restored volume')
            return current
        registry = clonePath('projectQuota/quotaRegistry.sqlite')
        registryInfo = registry.lstat()
        if not stat.S_ISREG(registryInfo.st_mode) or registryInfo.st_uid != 0 or registryInfo.st_nlink != 1 or registryInfo.st_mode & 0o077:
            raise RuntimeError('quota registry permissions invalid')
        wal = Path(str(registry) + '-wal')
        if wal.exists() and wal.stat().st_size > 0:
            raise RuntimeError('registry still has live WAL')
        database = sqlite3.connect(registry.as_uri() + '?mode=ro&immutable=1', uri=True)
        try:
            if database.execute('PRAGMA integrity_check').fetchall() != [('ok',)]:
                raise RuntimeError('quota registry invalid')
            records = database.execute('SELECT projectId,userId,ready FROM projects').fetchall()
            policy = dict(database.execute("SELECT key,value FROM configuration WHERE key IN ('accountLimitGiB','pendingAccountLimitGiB')"))
        finally:
            database.close()
        if policy.get('pendingAccountLimitGiB', 0) or ('accountLimitGiB' in policy and policy['accountLimitGiB'] not in (5, 15)):
            raise RuntimeError('backup quota policy invalid or migration incomplete')
        expectedQuotaKiB = policy['accountLimitGiB'] * 1024**2 if 'accountLimitGiB' in policy else config['expectedQuotaKiB']
        if not records:
            raise RuntimeError('no enrolled projects to verify')
        def row(projectId, inode=False):
            output = quota('quota -p -n -v ' + ('-i ' if inode else '') + str(projectId))
            return parseQuotaRow(output, mount)
        for projectId, userId, ready in records:
            if ready != 1 or not isinstance(projectId,int) or not 0 < projectId < 2147483647:
                raise RuntimeError('unfinished quota enrollment')
            if not re.fullmatch(r'[a-f0-9-]{36}',userId):
                raise RuntimeError('invalid project identity')
            directory = clonePath(Path('projectQuota/quotaWorkspaces') / userId)
            if directory.is_symlink() or not directory.is_dir():
                raise RuntimeError('project directory missing')
            attributes = run(['lsattr','-pd',str(directory)]).split()
            if len(attributes) < 2 or attributes[0] != str(projectId) or 'P' not in attributes[1]:
                raise RuntimeError('project attributes not restored')
            if row(projectId)[2] != expectedQuotaKiB or row(projectId,True)[2] != config['expectedQuotaInodes']:
                raise RuntimeError('quota limits not restored')
        # 在独立副本上分配未使用的临时 project；不修改任何原用户目录或配额。
        projectId = max(record[0] for record in records) + 1
        for _ in range(100):
            if projectId >= 2147483647:
                raise RuntimeError('no isolated quota probe identity')
            if not any(row(projectId)) and not any(row(projectId,True)):
                break
            projectId += 1
        else:
            raise RuntimeError('no isolated quota probe identity')
        probe = mount / 'releaseQuotaProbe'
        probe.mkdir(mode=0o700)
        quota('project -s -p ' + str(probe) + ' ' + str(projectId))
        quota('limit -p bhard=1m ihard=64 ' + str(projectId))
        uid, gid = config['serviceUid'], config['serviceGid']
        if not isinstance(uid,int) or not isinstance(gid,int) or min(uid,gid) <= 0:
            raise RuntimeError('probe must be unprivileged')
        os.chown(probe,uid,gid)
        # mount父目录必须允许服务用户遍历；使用继承的目录FD，避免放宽备份目录权限。
        fd = os.open(probe,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
        code = '''import errno,os,sys
fd=int(sys.argv[1]); f=os.open("quotaProbe.bin",os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600,dir_fd=fd)
written=0; denied=False
try:
 try:
  while written < 2*1024*1024: written += os.write(f,b"x"*65536)
  os.fsync(f)
 except OSError as e:
  if e.errno != errno.EDQUOT: raise
  denied=True
finally: os.close(f)
if not denied or not 0 < written < 2*1024*1024: sys.exit(1)
'''
        def drop():
            os.setgroups([])
            os.setgid(gid)
            os.setuid(uid)
        try:
            run([sys.executable,'-c',code,str(fd)],pass_fds=(fd,),preexec_fn=drop)
        finally:
            os.close(fd)
    print(json.dumps({'snapshot':str(snapshot),'quotaRestoreVerified':True,
                      'projectsVerified':len(records),'unprivilegedEdquotVerified':True,
                      'accountQuotaKiB':expectedQuotaKiB}))


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        reason = str(error) if isinstance(error, RuntimeError) else type(error).__name__
        print('隔离配额恢复验收未通过: ' + reason,file=sys.stderr)
        sys.exit(1)
