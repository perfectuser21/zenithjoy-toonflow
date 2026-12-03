"""Exercise the actual trim store on Linux ext4 inside a disposable container.

Run after the workspace's frozen Bun install, with root mount capability and
e2fsprogs, util-linux and xfsprogs. Mount a dedicated tmpfs at
/run/trim-quota-smoke in the container.
"""
from contextlib import contextmanager, suppress
from http.client import HTTPConnection
from pathlib import Path
import json
import os
import signal
import socket
import subprocess
import tempfile
import threading
import unittest
import uuid


REPOSITORY = Path(__file__).resolve().parents[3]
STORE_ENTRY = REPOSITORY / "apps/server/scripts/trimStore.ts"
TEST_MOUNT = Path("/run/trim-quota-smoke")
OWNER = "00000000-0000-4000-8000-000000000001"
WORKSPACE = "a" * 64
TOKEN = "b" * 64
STORE_UID = STORE_GID = 1001
APP_GID = 1002
PROJECT = 308
GIB = 1024 ** 3
MIB = 1024 ** 2


def command(*arguments):
    subprocess.run(arguments, check=True, timeout=40)


@contextmanager
def mount(target, *arguments):
    command("mount", *arguments, target)
    try:
        yield
    finally:
        command("umount", target)


def free_bytes(path):
    info = os.statvfs(path)
    return info.f_frsize * info.f_bavail


@contextmanager
def loop_device(backing):
    device = subprocess.check_output(["losetup", "--find", "--show", backing], text=True, timeout=15).strip()
    try:
        yield device
    finally:
        command("losetup", "--detach", device)


@contextmanager
def quota_volume(directory, size):
    backing = directory / "volume.ext4"
    target = directory / "volume"
    target.mkdir()
    command("truncate", "-s", str(size), backing)
    command("mkfs.ext4", "-q", "-O", "quota", "-E", "quotatype=prjquota", backing)
    with loop_device(backing) as device, mount(target, "-o", "prjquota", device):
        results = target / "privateTrim" / OWNER / "results"
        results.mkdir(parents=True, mode=0o750)
        os.chown(results, STORE_UID, APP_GID)
        results.chmod(0o750)
        command("chattr", "-p", str(PROJECT), "+P", results)
        command("xfs_quota", "-f", "-x", "-c", f"limit -p bhard=8m {PROJECT}", target)
        (target / ".trimStore.lock").touch(mode=0o644)
        yield target, results


def listen(path, uid, gid):
    listener = socket.socket(socket.AF_UNIX)
    try:
        listener.bind(str(path))
        os.chown(path, uid, gid)
        os.chmod(path, 0o660)
        listener.listen()
        return listener
    except BaseException:
        listener.close()
        raise


class UnixConnection(HTTPConnection):
    def __init__(self, address):
        super().__init__("localhost", timeout=12)
        self.address = address

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX)
        self.sock.settimeout(self.timeout)
        self.sock.connect(str(self.address))


class TrimStore:
    def __init__(self, address):
        self.address = address

    def request(self, method, operation, body=None, announced_size=None):
        connection = UnixConnection(self.address)
        headers = {
            "authorization": f"Bearer {TOKEN}",
            "x-trim-owner": OWNER,
            "x-trim-workspace": WORKSPACE,
            "x-trim-operation": operation,
        }
        try:
            if announced_size is None:
                connection.request(method, "/result", body=body, headers=headers)
            else:
                # Verify quota is rejected before waiting for an oversized body.
                connection.putrequest(method, "/result")
                for key, value in {**headers, "content-length": str(announced_size)}.items():
                    connection.putheader(key, value)
                connection.endheaders()
            response = connection.getresponse()
            return response.status, response.read()
        finally:
            connection.close()


def start_store(listener, address, quota_root, artifact):
    pid = os.fork()
    if pid:
        return pid
    try:
        os.dup2(listener.fileno(), 3)
        os.set_inheritable(3, True)
        os.setgroups([STORE_GID, APP_GID])
        os.setgid(STORE_GID)
        os.setuid(STORE_UID)
        environment = {
            **os.environ,
            "LISTEN_PID": str(os.getpid()),
            "LISTEN_FDS": "1",
            "LISTEN_FDNAMES": "trimStore",
            "TOONFLOW_TRIM_STORE_SOCKET": str(address),
            "TOONFLOW_TRIM_STORE_TOKEN": TOKEN,
            "TOONFLOW_PROJECT_QUOTA_ROOT": str(quota_root),
            "TOONFLOW_TRIM_ACCESS_GID": str(APP_GID),
            "TOONFLOW_TRIM_STORE_GID": str(STORE_GID),
        }
        os.execvpe("bun", ["bun", str(artifact)], environment)
    except BaseException as error:
        os.write(2, f"could not start trim store: {error}\n".encode())
    os._exit(127)


def provide_quota(listener, stopped):
    listener.settimeout(0.2)
    while not stopped.is_set():
        try:
            connection, _ = listener.accept()
        except TimeoutError:
            continue
        with connection, connection.makefile("rb") as reader:
            connection.settimeout(1)
            request = json.loads(reader.readline(1024))
            if request != {"userId": OWNER, "operation": "trimCheck"}:
                continue
            connection.sendall(json.dumps({"ready": True, "projectId": PROJECT}).encode() + b"\n")


@contextmanager
def trim_store(directory, quota_root, artifact):
    socket_dir = directory / "socket"
    socket_dir.mkdir()
    os.chown(socket_dir, 0, APP_GID)
    socket_dir.chmod(0o750)
    address = socket_dir / "store.sock"
    stopped = threading.Event()
    with listen(address, STORE_UID, APP_GID) as listener, listen(quota_root / "quotaTrimRead.sock", 0, STORE_GID) as quota:
        pid = start_store(listener, address, quota_root, artifact)
        thread = threading.Thread(target=provide_quota, args=(quota, stopped), daemon=True)
        thread.start()
        try:
            yield TrimStore(address)
        finally:
            with suppress(ProcessLookupError):
                os.kill(pid, signal.SIGKILL)
            os.waitpid(pid, 0)
            stopped.set()
            thread.join(timeout=2)


class TestTrimStoreQuota(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.geteuid() != 0:
            raise RuntimeError("The trim store quota test requires a disposable Linux mount namespace as root")
        filesystem = subprocess.check_output(
            ["findmnt", "--mountpoint", TEST_MOUNT, "--noheadings", "--output", "FSTYPE"],
            text=True,
            timeout=10,
        ).strip()
        if filesystem != "tmpfs":
            raise RuntimeError(f"{TEST_MOUNT} must be a dedicated tmpfs")
        cls.scratch = Path(cls.enterClassContext(tempfile.TemporaryDirectory(dir=TEST_MOUNT)))
        cls.scratch.chmod(0o755)
        cls.artifact = cls.scratch / "trimStore.js"
        command("bun", "build", STORE_ENTRY, "--target", "bun", "--outfile", cls.artifact)

    def scenario(self, name, size):
        directory = self.scratch / name
        directory.mkdir()
        return self.enterContext(quota_volume(directory, size)), directory

    def test_fitting_account_can_save_but_account_overflow_leaves_no_result(self):
        (root, results), directory = self.scenario("account", 4 * GIB)
        self.assertGreater(free_bytes(root), 2 * GIB)
        self.assertGreater(free_bytes(results), 4 * MIB)
        self.assertLess(free_bytes(results), 9 * MIB)
        with trim_store(directory, root, self.artifact) as store:
            fitting = str(uuid.uuid4())
            media = b"trim storage quota regression"
            self.assertEqual(store.request("POST", fitting, media)[0], 201)
            self.assertEqual(store.request("GET", fitting), (200, media))

            overflow = str(uuid.uuid4())
            self.assertEqual(store.request("POST", overflow, announced_size=9 * MIB)[0], 507)
            self.assertEqual(store.request("GET", overflow)[0], 404)
            self.assertEqual(store.request("GET", fitting), (200, media))
            self.assertEqual(sorted(path.name for path in (results / WORKSPACE).iterdir()), [f"{fitting}.mp4"])

    def test_physical_reserve_rejects_even_though_account_can_fit(self):
        (root, results), directory = self.scenario("volume", 2 * GIB)
        self.assertLess(free_bytes(root), 2 * GIB)
        self.assertGreater(free_bytes(results), 4 * MIB)
        with trim_store(directory, root, self.artifact) as store:
            operation = str(uuid.uuid4())
            self.assertEqual(store.request("POST", operation, b"trim storage quota regression")[0], 507)
            self.assertEqual(store.request("GET", operation)[0], 404)
            self.assertFalse((results / WORKSPACE).exists())


if __name__ == "__main__":
    unittest.main()
