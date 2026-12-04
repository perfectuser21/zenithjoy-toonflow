"""Browser regression adapted from Cecelia #7120 at 4dcd2bf5b191475ca2f0e0fc53ee11b4dd371c2f."""

import asyncio
from io import BytesIO
import json
import os
from pathlib import Path
import re
import subprocess
import tarfile
import time
from urllib.parse import parse_qs, urlencode, urlsplit

from playwright.async_api import async_playwright, expect
import pytest


launcherSource = """
import express from "express";
import { join } from "node:path";
import { mkdir, writeFile } from "@toonflow/file";
import { createMultiTenant } from "@toonflow/multi-tenant-auth";
import { createApp } from "./src/app";

const dataDirectory = process.env.TOONFLOW_DATA_DIR!;
const auth = createMultiTenant(dataDirectory);
const password = "shared-assets-test-password";
await auth.setup("root-fixture", password);
const accounts: Record<string, { userId: string; path: string }> = {};
for (const role of ["organizer", "reviewer", "outsider"]) {
  const user = await auth.createUser(role, password);
  const directory = join(dataDirectory, "multiTenant", "workspaces", user.id, role);
  const project = { directory, name: role, lastOpenedAt: Date.now() };
  const generationNode = {
    id: "generation",
    type: "remote-videoGenerationNode",
    position: { x: 430, y: 250 },
    data: { label: "共享素材引用" },
  };
  const canvas = {
    toonflowCanvas: true, nodes: role === "organizer" ? [] : [generationNode],
    edges: [], viewport: { x: 0, y: 0, zoom: 1 },
  };
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "proof.json"), JSON.stringify(canvas));
  if (role === "reviewer") {
    await writeFile(join(directory, "keep.json"), JSON.stringify({ ...canvas, nodes: [] }));
  }
  await auth.writeUserSettings(user.id, {
    ui: { language: "zhCn", startupAnimation: false },
    stores: { "toonflow.projectList": { project, projectList: [project] } },
  }, 0);
  accounts[role] = { userId: user.id, path: directory };
}
process.env.TOONFLOW_PLATFORM_ADMIN_USER_IDS = [
  accounts.organizer!.userId, accounts.reviewer!.userId,
].join(",");
const { default: conf } = await import("./src/utils/conf");
conf.set("settings.multiTenantEnabled", true);
const app = await createApp({
  webRoot: process.env.TOONFLOW_WITNESS_WEB!,
  dataDirectory, nodesRoot: process.env.TOONFLOW_WITNESS_NODES!,
});
const host = express();
host.use((_req, res, next) => { res.locals.multiTenantWeb = true; next(); });
host.use(app);
const server = host.listen(0, "127.0.0.1", () => {
  const address = server.address();
  if (!address || typeof address === "string") throw Error("isolated loopback port missing");
  console.log("WITNESS=" + JSON.stringify({ origin: "http://127.0.0.1:" + address.port, accounts }));
});
"""


def run(argv, directory, *, env=None, timeout=300):
    result = subprocess.run(argv, cwd=directory, capture_output=True, env=env, timeout=timeout)
    if result.returncode:
        raise RuntimeError(
            f"{' '.join(map(str, argv))} exited {result.returncode}\n"
            f"{result.stdout[-10000:].decode(errors='replace')}\n"
            f"{result.stderr[-10000:].decode(errors='replace')}"
        )
    return result.stdout


@pytest.fixture(scope="session")
def app(tmp_path_factory):
    checkout = os.environ.get("TOONFLOW_WITNESS_REPO")
    repo = Path(checkout).resolve() if checkout else Path(__file__).resolve().parents[3]
    requested = os.environ.get("TOONFLOW_WITNESS_REF") or os.environ.get("SOURCE_SHA")
    if requested is not None and not re.fullmatch(r"[0-9a-f]{40}", requested):
        raise RuntimeError("TOONFLOW_WITNESS_REF must name one complete Git commit")
    commit = run(["git", "rev-parse", "--verify", f"{requested or 'HEAD'}^{{commit}}"], repo).decode().strip()
    if not re.fullmatch(r"[0-9a-f]{40}", commit) or (requested is not None and commit != requested):
        raise RuntimeError("product Git commit identity mismatch")
    fixture = tmp_path_factory.mktemp("toonflowCreativeSharedAssets").resolve()
    source = fixture / "source"
    source.mkdir()
    archive = run(["git", "archive", "--format=tar", commit], repo)
    with tarfile.open(fileobj=BytesIO(archive), mode="r:") as bundle:
        bundle.extractall(path=source, filter="data")
    print(f"product_source={commit}", flush=True)

    env = {key: os.environ[key] for key in ("PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "CI") if key in os.environ}
    run(["bun", "install", "--frozen-lockfile", "--ignore-scripts"], source, env=env)
    for package in ("packages/nodes/videoNode", "packages/nodes/videoGenerationNode", "apps/web"):
        run(["bun", "run", "--cwd", package, "build"], source, env=env)
    video = fixture / "witness-shared.mp4"
    run([
        "ffmpeg", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i",
        "color=c=green:s=160x96:d=0.5", "-c:v", "libx264", "-pix_fmt", "yuv420p", str(video),
    ], source, env=env)

    data_directory = fixture / "data"
    data_directory.mkdir()
    launcher = source / "apps/server/creativeSharedAssetsWitness.ts"
    launcher.write_text(launcherSource)
    env.update(
        NODE_ENV="dev",
        TOONFLOW_DATA_DIR=str(data_directory),
        TOONFLOW_WITNESS_WEB=str(source / "build/web"),
        TOONFLOW_WITNESS_NODES=str(source / "build/nodes"),
    )
    log = fixture / "server.log"
    with log.open("wb") as output:
        server = subprocess.Popen(
            ["bun", str(launcher)], cwd=source / "apps/server", env=env,
            stdout=output, stderr=subprocess.STDOUT,
        )
    try:
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            lines = log.read_text(errors="replace")
            if match := re.search(r"^WITNESS=(\{.*\})$", lines, re.M):
                yield json.loads(match[1]), data_directory, video
                break
            if server.poll() is not None:
                raise RuntimeError(f"Isolated Toonflow exited:\n{lines[-10000:]}")
            time.sleep(0.1)
        else:
            raise RuntimeError(f"Isolated Toonflow did not listen:\n{log.read_text(errors='replace')[-10000:]}")
    finally:
        if server.poll() is None:
            server.terminate()
            try:
                server.wait(timeout=10)
            except subprocess.TimeoutExpired:
                server.kill()
                server.wait(timeout=10)


async def enter(browser, origin, user):
    context = await browser.new_context(base_url=origin, locale="zh-CN", viewport={"width": 1440, "height": 1000})

    async def only_loopback(route):
        if urlsplit(route.request.url).netloc != urlsplit(origin).netloc:
            return await route.abort()
        await route.continue_()

    await context.route("**/*", only_loopback)
    page = await context.new_page()
    await page.goto(origin + "/#/home", wait_until="domcontentloaded")
    await page.locator('input[name="username"]').fill(user)
    await page.locator('input[name="password"]').fill("shared-assets-test-password")
    async with page.expect_response(lambda response: urlsplit(response.url).path == "/api/multiTenant/user/login") as login:
        await page.locator('form button[type="submit"]').click()
    assert (await login.value).ok
    await page.wait_for_url("**/#/home")
    await page.get_by_role("heading", name="今天要做点什么？").wait_for()
    return page


def endpoint(response, path, method):
    return urlsplit(response.url).path == path and response.request.method == method


async def session(page):
    origin = urlsplit(page.url)
    response = await page.request.get(
        "/api/multiTenant/user/session", headers={
            "Referer": f"{origin.scheme}://{origin.netloc}/", "X-Toonflow-Workspace": "1",
        },
    )
    assert response.ok, await response.text()
    return (await response.json())["data"]


async def switch_canvas(page, name):
    picker = page.get_by_role("button", name="切换画布")
    await picker.click()
    await page.locator(f'.canvasEntry[title="{name}.json"]').get_by_text(name, exact=True).click()
    await expect(picker).to_have_text(name)


async def canvas_page(page):
    await page.goto("#/workspace", wait_until="domcontentloaded")
    pane = page.locator(".vue-flow__pane:visible").first
    await pane.wait_for(timeout=20000)
    await switch_canvas(page, "proof")
    return pane


async def saved_canvas(path, match):
    deadline = time.monotonic() + 12
    document = None
    while time.monotonic() < deadline:
        document = json.loads((path / "proof.json").read_text())
        if match(document):
            return document
        await asyncio.sleep(0.1)
    raise AssertionError(f"canvas never saved the expected change: {document}")


def media_path(node):
    return node["data"]["outputs"]["video"]["value"]["url"]


async def delete_canvas(page, name):
    await page.get_by_role("button", name="切换画布").click()
    await page.get_by_role("button", name=f"更多 {name}", exact=True).click()
    await page.locator(".canvasActionMenu:visible").get_by_text("删除", exact=True).click()
    dialog = page.get_by_role("dialog", name="删除画布")
    async with page.expect_response(lambda response: endpoint(response, "/api/workspaces/files/remove", "DELETE")
            and response.request.post_data_json.get("path") == f"{name}.json") as deletion:
        await dialog.get_by_role("button", name="删除", exact=True).click()
    response = await deletion.value
    assert response.ok, await response.text()
    await expect(page.get_by_text("画布已删除", exact=True)).to_be_visible()
    await expect(page.get_by_text("画布已删除", exact=True)).to_have_count(0)


async def shared_asset_journeys(app):
    service, data_directory, video = app
    origin, accounts = service["origin"], service["accounts"]
    async with async_playwright() as driver:
        executable = os.environ.get("TOONFLOW_WITNESS_CHROMIUM")
        browser = await driver.chromium.launch(executable_path=executable, args=["--no-sandbox"])
        try:
            organizer = await enter(browser, origin, "organizer")
            organizer_session = await session(organizer)
            assert organizer_session["user"]["role"] == "user"
            assert organizer_session.get("sharedAssetLibraryEnabled") is True, "creative organizer cannot access shared assets"
            await organizer.get_by_role("button", name="素材库", exact=True).click()
            library = organizer.get_by_role("dialog", name="素材库", exact=True)
            async with organizer.expect_response(lambda response: endpoint(response, "/api/assets/save", "PUT")) as upload:
                async with organizer.expect_file_chooser() as picker:
                    await library.get_by_role("button", name="本地上传").click()
                await (await picker.value).set_files(str(video))
            assert (await upload.value).ok, await (await upload.value).text()
            assert (data_directory / "assets" / video.name).read_bytes() == video.read_bytes()
            await expect(library.get_by_role("button", name=f"更多 {video.name}")).to_have_count(0)

            reviewer = await enter(browser, origin, "reviewer")
            reviewer_session = await session(reviewer)
            assert reviewer_session["user"]["role"] == "user"
            assert reviewer_session.get("sharedAssetLibraryEnabled") is True
            await reviewer.get_by_role("button", name="素材库", exact=True).click()
            review_library = reviewer.get_by_role("dialog", name="素材库", exact=True)
            await review_library.get_by_role("button", name=f"预览素材 {video.name}").click()
            await expect(reviewer.get_by_role("dialog", name=video.name).locator("video")).to_be_visible()

            review_path = Path(accounts["reviewer"]["path"])
            pane = await canvas_page(reviewer)
            await reviewer.get_by_role("button", name="素材库", exact=True).click()
            entry = reviewer.locator(".assetEntry").filter(has_text=video.name)
            drag = await reviewer.evaluate_handle("new DataTransfer()")
            await entry.dispatch_event("dragstart", {"dataTransfer": drag})
            async with reviewer.expect_response(lambda response: endpoint(response, "/api/workspaces/files/write", "PUT")
                and parse_qs(urlsplit(response.url).query).get("path", [""])[0].startswith("assets/")) as copied:
                await pane.dispatch_event("drop", {"dataTransfer": drag, "clientX": 670, "clientY": 240})
            assert (await copied.value).ok
            before_picker = await saved_canvas(review_path, lambda doc: len(doc["nodes"]) == 2)
            imported = next(node for node in before_picker["nodes"] if node["id"] != "generation")
            assert (review_path / media_path(imported)).read_bytes() == video.read_bytes()

            target = reviewer.locator('.vue-flow__node[data-id="generation"]')
            await target.click()
            prompt = target.locator("[contenteditable]").first
            await prompt.click()
            await prompt.press("@")
            await reviewer.get_by_role("dialog", name="引用素材").get_by_text("全局素材库", exact=True).click()
            picker = reviewer.get_by_role("dialog", name="全局素材库", exact=True)
            await picker.get_by_role("button", name=f"引用素材 {video.name}", exact=True).click()
            after_picker = await saved_canvas(review_path, lambda doc: len(doc["nodes"]) == 3 and len(doc["edges"]) == 1)
            linked = next(node for node in after_picker["nodes"] if node["id"] == after_picker["edges"][0]["source"])
            assert after_picker["edges"][0]["target"] == "generation"
            assert linked["id"] != imported["id"]
            assert (review_path / media_path(linked)).read_bytes() == video.read_bytes()
            await reviewer.reload(wait_until="domcontentloaded")
            await expect(reviewer.locator(f'.vue-flow__node[data-id="{linked["id"]}"]')).to_be_visible()
            await expect(reviewer.locator(".vue-flow__edge")).to_have_count(1)

            customer = await enter(browser, origin, "outsider")
            assert (await session(customer)).get("sharedAssetLibraryEnabled") is False
            await expect(customer.get_by_role("button", name="素材库", exact=True)).to_have_count(0)
            assert (await customer.request.get("/api/assets/list")).status == 403
            private_query = urlencode({"directory": str(review_path), "path": "proof.json"})
            assert (await customer.request.get(f"/api/workspaces/files/read?{private_query}")).status == 403
            rename = await reviewer.request.post("/api/assets/rename", data={"path": video.name, "target": "renamed.mp4"},
                headers={"Referer": origin + "/"})
            assert rename.status == 403

            headers = {"Referer": origin + "/", "X-Toonflow-Workspace": "1"}
            copy = await reviewer.request.post("/api/workspaces/files/copy", headers=headers, data={
                "directory": str(review_path), "path": "proof.json", "target": "reference.json",
            })
            assert copy.ok, await copy.text()
            await reviewer.reload(wait_until="domcontentloaded")
            await expect(reviewer.locator(f'.vue-flow__node[data-id="{linked["id"]}"]')).to_be_visible()
            await delete_canvas(reviewer, "proof")
            assert not (review_path / "proof.json").exists()
            for node in (imported, linked):
                assert (review_path / media_path(node)).read_bytes() == video.read_bytes()
            await switch_canvas(reviewer, "reference")
            await expect(reviewer.locator(f'.vue-flow__node[data-id="{linked["id"]}"]')).to_be_visible()
            await delete_canvas(reviewer, "reference")
            assert not (review_path / "reference.json").exists()
            for node in (imported, linked):
                assert not (review_path / media_path(node)).exists()
            assert (data_directory / "assets" / video.name).read_bytes() == video.read_bytes()
        finally:
            await browser.close()


def test_named_creators_share_media_and_preserve_workspace_isolation(app):
    asyncio.run(shared_asset_journeys(app))
