import asyncio
from contextlib import contextmanager
from http.client import HTTPConnection, IncompleteRead
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import hashlib
from io import BytesIO
import json
import os
from pathlib import Path
import re
import shutil
import struct
import subprocess
import tarfile
import time
from threading import Event, Thread
from urllib.parse import parse_qs, urlsplit

from playwright.async_api import async_playwright
import pytest


EMPTY_CANVAS = {
    "toonflowCanvas": True,
    "nodes": [],
    "edges": [],
    "viewport": {"x": 0, "y": 0, "zoom": 1},
}
SERVER = """
import { createApp } from "./src/app";
const app = await createApp({
  webRoot: process.env.TOONFLOW_WITNESS_WEB!,
  dataDirectory: process.env.TOONFLOW_DATA_DIR!,
  nodesRoot: process.env.TOONFLOW_WITNESS_NODES!,
});
const server = app.listen(0, "127.0.0.1", () => {
  console.log("WITNESS_URL=http://127.0.0.1:" + (server.address() as {port: number}).port);
});
"""


def run(args, path, *, input=None, timeout=300, env=None):
    command = subprocess.run(
        args, cwd=path, input=input, capture_output=True, timeout=timeout, env=env
    )
    if command.returncode:
        raise RuntimeError(
            f"{' '.join(map(str, args))}: {command.returncode}\n"
            f"{command.stdout.decode(errors='replace')[-9000:]}\n"
            f"{command.stderr.decode(errors='replace')[-9000:]}"
        )
    return command.stdout


@pytest.fixture(scope="session")
def app(tmp_path_factory):
    checkout = Path(__file__).resolve().parents[3]
    repo = Path(os.environ.get("TOONFLOW_WITNESS_REPO", checkout)).resolve()
    ref = os.environ.get("TOONFLOW_WITNESS_REF", "HEAD")
    with_index = os.environ.get("TOONFLOW_WITNESS_INDEX") == "1"
    fixture = tmp_path_factory.mktemp("toonflowUpload")
    source = fixture / "source"
    source.mkdir()
    commit = run(["git", "rev-parse", "--verify", f"{ref}^{{commit}}"], repo).decode().strip()
    archive = run(["git", "archive", "--format=tar", commit], repo)
    with tarfile.open(fileobj=BytesIO(archive), mode="r:") as bundle:
        bundle.extractall(path=source, filter="data")
    env = {key: value for key, value in os.environ.items() if not key.startswith("TOONFLOW_")}
    mode = "commit"
    if with_index:
        delta = run(["git", "diff", "--cached", "--binary", commit, "--"], repo)
        if not delta:
            raise RuntimeError("TOONFLOW_WITNESS_INDEX=1 requires a staged delta")
        run(["git", "apply", "--binary", "-"], source, input=delta)
        tree = run(["git", "write-tree"], repo).decode().strip()
        mode = f"index:{tree}"
    print(f"source={commit} mode={mode}", flush=True)

    run(["bun", "install", "--frozen-lockfile", "--ignore-scripts"], source, env=env)
    run(["bun", "run", "--cwd", "packages/nodes/videoNode", "build"], source, env=env)
    run(["bun", "run", "--cwd", "apps/web", "build"], source, env=env)
    assert (source / "build/nodes/videoNode.umd.js").is_file()
    assert (source / "build/web/index.html").is_file()

    data = fixture / "data"
    data.mkdir()
    movie = fixture / "witness.mp4"
    run([
        "ffmpeg", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i",
        "color=c=green:s=160x96:d=0.5", "-c:v", "libx264", "-pix_fmt", "yuv420p", str(movie),
    ], source, env=env)
    second_movie = fixture / "second.mp4"
    second_movie.write_bytes(movie.read_bytes())

    launcher = source / "apps/server/uploadWitness.ts"
    launcher.write_text(SERVER)
    env.update(
        NODE_ENV="production",
        TOONFLOW_DATA_DIR=str(data),
        TOONFLOW_WITNESS_WEB=str(source / "build/web"),
        TOONFLOW_WITNESS_NODES=str(source / "build/nodes"),
        TOONFLOW_WEB_MEDIA_STREAMING="1",
        TOONFLOW_RELEASE_SHA=commit,
        TOONFLOW_RELEASE_IMAGE="ghcr.io/perfectuser21/zenithjoy-toonflow@sha256:" + "0" * 64,
    )
    log = fixture / "server.log"
    with log.open("wb") as output:
        server = subprocess.Popen(
            ["bun", str(launcher)], cwd=source / "apps/server",
            env=env, stdout=output, stderr=subprocess.STDOUT,
        )
    try:
        for _ in range(300):
            lines = log.read_text(errors="replace")
            if match := re.search(r"^WITNESS_URL=(\S+)$", lines, re.M):
                yield match[1], data, movie, second_movie
                break
            if server.poll() is not None:
                raise RuntimeError(f"Isolated server exited:\n{lines}")
            time.sleep(0.1)
        else:
            raise RuntimeError(f"Isolated server did not listen:\n{log.read_text(errors='replace')}")
    finally:
        server.terminate()
        try:
            server.wait(timeout=10)
        except subprocess.TimeoutExpired:
            server.kill()
            server.wait(timeout=10)


def new_workspace(data, name, *canvases):
    workspace = data / "workspaces" / name
    workspace.mkdir(parents=True)
    for canvas in canvases:
        (workspace / canvas).write_text(json.dumps(EMPTY_CANVAS))
    return workspace


async def create_page(browser, origin, workspace, first_canvas):
    context = await browser.new_context(locale="en-US", viewport={"width": 1440, "height": 1000})
    page = await context.new_page()
    project = {"directory": str(workspace), "name": workspace.name, "lastOpenedAt": 1796200000000}
    await page.add_init_script(
        "localStorage.setItem("
        f"{json.dumps(f'toonflow.lastCanvas:{workspace}')},{json.dumps(first_canvas)});"
    )

    async def only_local_network(route):
        if urlsplit(route.request.url).netloc != urlsplit(origin).netloc:
            return await route.abort()
        await route.continue_()

    async def seed_current_project(route):
        response = await route.fetch()
        payload = await response.json()
        payload["data"]["ui"] = {"language": "en"}
        payload["data"].setdefault("stores", {})["toonflow.projectList"] = {
            "project": project,
            "projectList": [project],
        }
        await route.fulfill(response=response, json=payload)

    await context.route("**/*", only_local_network)
    await page.route("**/api/settings/get", seed_current_project)
    await page.goto(f"{origin}/#/workspace", wait_until="domcontentloaded")
    pane = page.locator(".vue-flow__pane:visible").first
    await pane.wait_for(timeout=45000)
    await page.get_by_role("button", name="Add node").wait_for(timeout=15000)
    return page, pane


async def upload_files(page, pane, *files):
    for _ in range(50):
        await pane.click(button="right", position={"x": 350, "y": 180})
        upload = page.get_by_text("Upload", exact=True).last
        if await upload.is_visible():
            break
        await asyncio.sleep(0.25)
    else:
        raise AssertionError(f"Upload menu not available: {(await page.locator('body').inner_text())[:1600]}")
    async with page.expect_file_chooser() as chosen:
        await upload.click()
    await (await chosen.value).set_files([str(file) for file in files])


def path_of(route):
    return parse_qs(urlsplit(route.request.url).query).get("path", [""])[0]


def is_asset(path):
    return path.startswith("assets/") and path.endswith(".mp4")


def video_path(node):
    return node.get("data", {}).get("outputs", {}).get("video", {}).get("value", {}).get("url")


def nodes_at(workspace, canvas):
    return json.loads((workspace / canvas).read_text())["nodes"]


async def wait_nodes(workspace, canvas, count, timeout=20):
    async with asyncio.timeout(timeout):
        while True:
            nodes = nodes_at(workspace, canvas)
            if len(nodes) == count:
                return nodes
            await asyncio.sleep(0.05)


async def launch_case(app, body):
    async with async_playwright() as driver:
        executable = os.environ.get("TOONFLOW_WITNESS_CHROMIUM")
        browser = await driver.chromium.launch(**({"executable_path": executable} if executable else {}))
        try:
            await body(browser, *app)
        finally:
            await browser.close()


@contextmanager
def relay(backend, after_response):
    port = urlsplit(backend).port
    transport_headers = {"connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
                         "te", "trailer", "transfer-encoding", "upgrade"}

    class RelayHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def forward(self):
            payload = self.rfile.read(int(self.headers.get("Content-Length", 0)))
            headers = {key: value for key, value in self.headers.items()
                       if key.lower() not in transport_headers}
            upstream = HTTPConnection("127.0.0.1", port, timeout=30)
            try:
                upstream.request(self.command, self.path, body=payload or None, headers=headers)
                response = upstream.getresponse()
                stream_file = self.command == "GET" and urlsplit(self.path).path == "/api/workspaces/files/read" and response.getheader("Content-Length")
                body = b"" if stream_file else response.read()
                if after_response(self.command, self.path, payload, response.status) is False:
                    self.close_connection = True
                    return
                self.send_response_only(response.status, response.reason)
                for key, value in response.getheaders():
                    if key.lower() not in transport_headers | {"content-length"}:
                        self.send_header(key, value)
                content_length = (response.getheader("Content-Length", "0")
                                  if self.command == "HEAD" or stream_file else str(len(body)))
                self.send_header("Content-Length", content_length)
                self.end_headers()
                if stream_file:
                    shutil.copyfileobj(response, self.wfile, length=128 * 1024)
                elif self.command != "HEAD":
                    self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError, IncompleteRead):
                # Browser navigation or teardown can close ancillary in-flight streams.
                pass
            finally:
                upstream.close()

        do_GET = do_HEAD = do_POST = do_PUT = do_DELETE = do_OPTIONS = forward

        def log_message(self, *_arguments):
            return

    with ThreadingHTTPServer(("127.0.0.1", 0), RelayHandler) as server:
        worker = Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}"
        finally:
            server.shutdown()
            worker.join()


def test_reload_protects_committed_upload_until_canvas_save(app):
    async def case(browser, backend, data, movie, _second_movie):
        canvas = "proof.json"
        workspace = new_workspace(data, "reload", canvas)
        committed, asset_ack, saved, save_ack = Event(), Event(), Event(), Event()
        asset = None

        def delay_acknowledgement(method, request_path, body, status):
            nonlocal asset
            if method != "PUT" or status != 200:
                return
            path = parse_qs(urlsplit(request_path).query).get("path", [""])[0]
            if is_asset(path):
                assert body == movie.read_bytes()
                asset = path
                committed.set()
                assert asset_ack.wait(30)
            elif path == canvas and asset:
                snapshot = json.loads(body)
                if any(video_path(node) == asset for node in snapshot.get("nodes", [])):
                    saved.set()
                    assert save_ack.wait(30)

        with relay(backend, delay_acknowledgement) as origin:
            page, pane = await create_page(browser, origin, workspace, canvas)
            try:
                await pane.hover(position={"x": 350, "y": 180})
                await page.mouse.wheel(0, -300)
                await page.wait_for_function(
                    "window.dispatchEvent(new Event('beforeunload',{cancelable:true}))", timeout=10000
                )
                await upload_files(page, pane, movie)
                assert await asyncio.to_thread(committed.wait, 15)
                assert asset and (workspace / asset).read_bytes() == movie.read_bytes()
                assert nodes_at(workspace, canvas) == []
                dialogs = []

                async def dismiss_reload(dialog):
                    dialogs.append(dialog.type)
                    await dialog.dismiss()

                page.on("dialog", dismiss_reload)
                try:
                    await page.reload(wait_until="domcontentloaded", timeout=10000)
                except Exception:
                    if not dialogs:
                        raise
                observed_reload = {
                    "assetPersisted": (workspace / asset).is_file(),
                    "actualAssetBytes": (workspace / asset).stat().st_size,
                    "canvasNodeCount": len(nodes_at(workspace, canvas)),
                    "beforeUnloadPrompts": dialogs,
                }
                print(json.dumps(observed_reload), flush=True)
                assert dialogs == ["beforeunload"], json.dumps(observed_reload)

                async def request_exit():
                    buttons = page.get_by_role("button", name="Exit project")
                    if await buttons.count() == 1:
                        await buttons.first.click()
                    await buttons.last.click()

                await request_exit()
                await page.locator(".el-message--warning").last.wait_for(timeout=5000)
                assert page.url.endswith("/workspace")
                asset_ack.set()
                assert await asyncio.to_thread(saved.wait, 15)
                node, = nodes_at(workspace, canvas)
                assert node["id"] == asset.split("/")[1] and video_path(node) == asset
                await request_exit()
                assert page.url.endswith("/workspace")
                save_ack.set()
                await page.wait_for_function(
                    "window.dispatchEvent(new Event('beforeunload',{cancelable:true}))", timeout=10000
                )
                await request_exit()
                await page.wait_for_url(f"{origin}/#/home", timeout=10000)
                await page.goto(f"{origin}/#/workspace", wait_until="domcontentloaded")
                await page.locator(".vue-flow__node").wait_for(timeout=15000)
                assert await page.locator(".vue-flow__node").count() == 1
                assert (workspace / asset).read_bytes() == movie.read_bytes()
                print(json.dumps({
                    "assetPersisted": True, "canvasNodeId": node["id"],
                    "beforeUnloadPrompts": dialogs, "exitAllowedAfterSaveAcknowledgement": True,
                }), flush=True)
            finally:
                asset_ack.set()
                save_ack.set()
                await page.unroute_all(behavior="ignoreErrors")
                await page.context.close()
    asyncio.run(launch_case(app, case))


def test_switching_during_upload_keeps_node_on_origin_canvas(app):
    async def case(browser, backend, data, movie, _second_movie):
        source_canvas, other_canvas = "aProof.json", "zOther.json"
        workspace = new_workspace(data, "switch", source_canvas, other_canvas)
        committed, acknowledgement = Event(), Event()
        asset = None

        def delay_asset_acknowledgement(method, request_path, body, status):
            nonlocal asset
            path = parse_qs(urlsplit(request_path).query).get("path", [""])[0]
            if method == "PUT" and status == 200 and is_asset(path):
                assert body == movie.read_bytes()
                asset = path
                committed.set()
                assert acknowledgement.wait(30)

        with relay(backend, delay_asset_acknowledgement) as origin:
            page, pane = await create_page(browser, origin, workspace, source_canvas)
            try:
                await upload_files(page, pane, movie)
                assert await asyncio.to_thread(committed.wait, 15)
                await page.get_by_role("button", name="Switch canvas").click()
                await page.locator('.canvasEntry[title="zOther.json"]').click()
                await page.get_by_role("button", name="Switch canvas").filter(has_text="zOther").wait_for(timeout=8000)
                acknowledgement.set()
                saved, = await wait_nodes(workspace, source_canvas, 1)
                assert video_path(saved) == asset
                assert nodes_at(workspace, other_canvas) == []
                assert (workspace / asset).read_bytes() == movie.read_bytes()
                print(json.dumps({"originCanvasNodes": 1, "destinationCanvasNodes": 0}), flush=True)
            finally:
                acknowledgement.set()
                await page.unroute_all(behavior="ignoreErrors")
                await page.context.close()
    asyncio.run(launch_case(app, case))


def test_multiple_imports_survive_failed_save_and_manual_retry(app):
    async def case(browser, origin, data, movie, second_movie):
        canvas = "aProof.json"
        workspace = new_workspace(data, "retry", canvas)
        page, pane = await create_page(browser, origin, workspace, canvas)
        refused = asyncio.Event()
        error_text = "isolated canvas write error"
        write_counts = []

        async def intercept(route):
            if path_of(route) == canvas:
                payload = json.loads(route.request.post_data or "{}")
                if nodes := payload.get("nodes"):
                    write_counts.append(len(nodes))
                    if not refused.is_set():
                        await route.fulfill(status=507, json={"code": 507, "message": error_text, "data": None})
                        refused.set()
                        return
            await route.continue_()

        try:
            await page.route("**/api/workspaces/files/write?*", intercept)
            await upload_files(page, pane, movie, second_movie)
            await asyncio.wait_for(refused.wait(), 15)
            await page.get_by_text(error_text, exact=False).first.wait_for(timeout=10000)
            await page.get_by_text(re.compile("Save canvas|保存画布")).first.click()
            nodes = await wait_nodes(workspace, canvas, 2)
            assert all((workspace / video_path(node)).read_bytes() == movie.read_bytes() for node in nodes)
            await page.reload(wait_until="domcontentloaded")
            await page.locator(".vue-flow__node").nth(1).wait_for(timeout=15000)
            print(json.dumps({"visibleSaveFailure": True, "retryPersistedNodeCount": len(nodes),
                              "bothAssetFilesPresent": True, "observedNonemptySaveNodeCounts": write_counts}),
                  flush=True)
        finally:
            await page.unroute_all(behavior="ignoreErrors")
            await page.context.close()
    asyncio.run(launch_case(app, case))


@pytest.mark.parametrize("entry", ["canvas", "video"])
def test_failed_upload_stays_visible_after_toast_and_can_retry(app, entry):
    async def case(browser, origin, data, movie, _second_movie):
        canvas = "failure.json"
        workspace = new_workspace(data, f"uploadFailure-{entry}", canvas)
        if entry == "video":
            node = {"id": "uploadVideo", "type": "remote-videoNode", "position": {"x": 400, "y": 180}, "data": {}}
            (workspace / canvas).write_text(json.dumps({**EMPTY_CANVAS, "nodes": [node]}))
        page, pane = await create_page(browser, origin, workspace, canvas)
        error_text = "isolated upload storage failure"
        rejected = False

        async def reject_first_upload(route):
            nonlocal rejected
            if not rejected and is_asset(path_of(route)):
                rejected = True
                await route.fulfill(status=507, json={"code": 507, "message": error_text, "data": None})
                return
            await route.continue_()

        async def select_video():
            if entry == "canvas":
                await upload_files(page, pane, movie)
            else:
                async with page.expect_file_chooser() as chosen:
                    await page.get_by_role("button", name="上传视频").click()
                await (await chosen.value).set_files(str(movie))

        try:
            await page.route("**/api/workspaces/files/write?*", reject_first_upload)
            await select_video()
            toast = page.locator(".el-message--error").filter(has_text=error_text)
            await toast.wait_for(timeout=10000)
            await toast.wait_for(state="hidden", timeout=10000)
            failure = page.get_by_role("alert").filter(has_text=error_text)
            await failure.wait_for(timeout=5000)
            assert all(not video_path(node) for node in nodes_at(workspace, canvas))

            if entry == "canvas":
                await page.get_by_role("button", name="关闭上传失败提示").click()
                await failure.wait_for(state="hidden")
            await select_video()
            await failure.wait_for(state="hidden")
            await page.locator(".vue-flow__node video").wait_for(timeout=15000)
            async with asyncio.timeout(15):
                while not (saved := next((video_path(node) for node in nodes_at(workspace, canvas) if video_path(node)), None)):
                    await asyncio.sleep(0.05)
            assert (workspace / saved).read_bytes() == movie.read_bytes()
            print(json.dumps({"entry": entry, "failureVisibleAfterToast": True, "retryPersistedVideo": True}), flush=True)
        finally:
            await page.unroute_all(behavior="ignoreErrors")
            await page.context.close()
    asyncio.run(launch_case(app, case))


def test_long_original_survives_lost_chunk_acknowledgement(app):
    async def case(browser, backend, data, movie, _second_movie):
        original = movie.with_name("longOriginal.mov")
        run([
            "ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i",
            "testsrc2=s=160x96:r=10", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
            "-t", "300", "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac",
            "-movflags", "+faststart", str(original),
        ], original.parent)
        # A valid trailing MOV box keeps the upload heavy while keeping CI encoding small.
        total = 500_000_000
        padding = total - original.stat().st_size
        with original.open("ab") as output:
            output.write(struct.pack(">I4s", padding, b"free"))
            output.truncate(total)

        canvas = "proof.json"
        workspace = new_workspace(data, "longVideo", canvas)
        interrupted = Event()
        reconnected = Event()
        replayed = Event()
        chunks = []
        lost_chunk = None

        def lose_committed_ack(method, request_path, _body, status):
            nonlocal lost_chunk
            params = parse_qs(urlsplit(request_path).query)
            if method != "PUT" or not params.get("uploadId"):
                return
            upload_id, offset = params["uploadId"][0], int(params["offset"][0])
            chunks.append((offset, status))
            if status == 200 and offset > 0 and not interrupted.is_set():
                lost_chunk = (upload_id, offset)
                interrupted.set()
            if interrupted.is_set() and not reconnected.is_set():
                return False
            if status == 200 and (upload_id, offset) == lost_chunk:
                replayed.set()

        with relay(backend, lose_committed_ack) as origin:
            page, pane = await create_page(browser, origin, workspace, canvas)
            try:
                await upload_files(page, pane, original)
                assert await asyncio.to_thread(interrupted.wait, 15), await page.locator(".el-message").all_text_contents()
                upload_status = page.get_by_role("status", name="画布上传进度")
                await upload_status.get_by_text(re.compile("正在重新连接")).wait_for(timeout=10000)
                reconnected.set()
                try:
                    saved, = await wait_nodes(workspace, canvas, 1, timeout=180)
                except TimeoutError:
                    alerts = await page.locator(".el-message").all_text_contents()
                    pytest.fail(f"Upload did not persist. Chunk offsets/statuses: {chunks}. Alerts: {alerts}")
                assert replayed.is_set(), chunks
                asset = workspace / video_path(saved)
                assert asset.stat().st_size == total
                await page.reload(wait_until="domcontentloaded")
                preview = page.locator(".vue-flow__node video").first
                await preview.wait_for(timeout=15000)
                await page.wait_for_function("video => Math.abs(video.duration - 300) < 0.1", arg=await preview.element_handle(), timeout=30000)
                await preview.evaluate("video => { video.currentTime = 285; }")
                await page.wait_for_function("video => !video.seeking && Math.abs(video.currentTime - 285) < 0.1", arg=await preview.element_handle(), timeout=30000)

                source_node = page.locator(".vue-flow__node").first
                await source_node.click(position={"x": 10, "y": 10}, force=True)
                await source_node.get_by_role("button", name="截取片段", exact=True).click()
                dialog = page.get_by_role("dialog", name="截取片段")
                await dialog.get_by_label("片段开始时间", exact=True).fill("250", timeout=30000)
                await dialog.get_by_label("片段结束时间", exact=True).fill("280")
                await dialog.get_by_role("button", name="截取片段", exact=True).click()
                nodes = await wait_nodes(workspace, canvas, 2, timeout=75)
                clip, = [workspace / video_path(node) for node in nodes if node["id"] != saved["id"]]
                probe = json.loads(run([
                    "ffprobe", "-v", "error", "-show_entries", "format=duration:stream=codec_type",
                    "-of", "json", str(clip),
                ], workspace))
                assert abs(float(probe["format"]["duration"]) - 30) < 0.15
                assert {stream["codec_type"] for stream in probe["streams"]} == {"video", "audio"}
                await page.reload(wait_until="domcontentloaded")
                await page.locator(".vue-flow__node video").nth(1).wait_for(timeout=30000)
                assert sorted(video_path(node) for node in nodes_at(workspace, canvas)) == sorted(video_path(node) for node in nodes)
                with asset.open("rb") as uploaded, original.open("rb") as source:
                    assert hashlib.file_digest(uploaded, "sha256").digest() == hashlib.file_digest(source, "sha256").digest()

                download_ranges = []

                async def interrupt_first_download_range(route):
                    byte_range = route.request.headers.get("range", "")
                    if path_of(route) == clip.relative_to(workspace).as_posix() and byte_range == "bytes=0-4194303":
                        download_ranges.append(byte_range)
                        if len(download_ranges) == 1:
                            return await route.abort("failed")
                    await route.continue_()

                await page.route("**/api/workspaces/files/read?*", interrupt_first_download_range)
                await page.set_viewport_size({"width": 2440, "height": 1350})
                output_node, = [node for node in nodes if node["id"] != saved["id"]]
                output = page.locator(f'.vue-flow__node[data-id="{output_node["id"]}"]')
                await output.click(position={"x": 10, "y": 10}, force=True)
                async with page.expect_download() as result:
                    await output.get_by_role("link", name="下载", exact=True).click()
                downloaded = Path(await (await result.value).path())
                assert len(download_ranges) >= 2, download_ranges
                assert downloaded.read_bytes() == clip.read_bytes()
            finally:
                await page.unroute_all(behavior="ignoreErrors")
                await page.context.close()
    asyncio.run(launch_case(app, case))
