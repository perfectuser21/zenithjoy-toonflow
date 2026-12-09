import { expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, stat, writeFile } from "@toonflow/file";
import type { ModelMap, ModelType } from "@toonflow/multi-tenant-gateway";
import express from "express";
import { unzipSync } from "fflate";
import { z } from "zod";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:https";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { remakeMovieOptions } from "../../../../../packages/nodes/frameAnalysisNode/src/remakeMovieOptions";
import { createSceneDetector } from "../../../../../packages/nodes/frameAnalysisNode/src/sceneDetector";
import { combinationCount, combinationAt, renderBatch, type MashupClip } from "../../../../../packages/nodes/mashupNode/src/mashupBatch";
import { initializeHostedSharedCanvasNodes, initializeTrustedNodes, trustedNodeNames } from "./initialize";
import { canvasRelease } from "../../../../../canvasRelease";
import { aliyunImageFailure, browserCanvasDiagnosticSchema, workspaceErrorDiagnostic } from "../../lib/diagnosticReport";
import toApis from "@toonflow/providers/media/toApis";

type ToApisContext = ThisParameterType<NonNullable<typeof toApis.generateVideo>>;
function toApisContext(fetchRequest: typeof fetch, saves: Record<string, unknown>[] = []) {
  const tool = new Proxy({
    fetch: fetchRequest,
    errorMessage: (value: unknown) => value instanceof Error ? value.message : "",
  }, { get(target, property, receiver) {
    if (Reflect.has(target, property)) return Reflect.get(target, property, receiver);
    throw new Error(`ToAPIs 回归调用了未配置的供应商工具 ${String(property)}`);
  } }) as ToApisContext["tool"];
  return {
    config: { apiKey: "fixture-toapis-key" },
    saveTaskData: async (data: Record<string, unknown>) => { saves.push(data); },
    tool,
  } satisfies ToApisContext;
}

const toApisUrl = (name: string, mimeType: string) => ({ type: "url" as const, url: `https://assets.example/${name}`, mimeType });

test("ToAPIs Seedance 2 maps frame and reference modes without retrying unknown submissions", async () => {
  const requests: { url: string; method: string; body?: Record<string, unknown> }[] = [];
  const saves: Record<string, unknown>[] = [];
  let taskNumber = 0;
  const fetchRequest = Object.assign(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    requests.push({ url, method, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
    if (method === "POST") return Response.json({ id: `task_${++taskNumber}` });
    return Response.json({ id: url.endsWith("task_1") ? "task_1" : "task_2", status: "completed",
      result: { data: [{ url: "https://files.toapis.com/result.mp4" }] } });
  }, { preconnect: fetch.preconnect }) as typeof fetch;
  const context = toApisContext(fetchRequest, saves);
  const common = { model: "seedance-2", prompt: "镜头缓慢推进", duration: 5, ratio: "16:9", resolution: "720p" };
  await toApis.generateVideo.call(context, {
    ...common,
    firstFrame: toApisUrl("first.png", "image/png"),
    lastFrame: toApisUrl("last.png", "image/png"),
  });
  expect(requests[0]?.body).toMatchObject({
    model: "seedance-2", duration: 5, aspect_ratio: "16:9",
    image_with_roles: [
      { url: "https://assets.example/first.png", role: "first_frame" },
      { url: "https://assets.example/last.png", role: "last_frame" },
    ],
  });
  expect(requests[0]?.body).not.toHaveProperty("video_with_roles");
  await toApis.generateVideo.call(context, {
    ...common,
    prompt: "保持{{ref 1}}到{{ref 4}}的主体一致",
    images: [1, 2, 3, 4].map(index => toApisUrl(`reference${index}.png`, "image/png")),
    referenceOrder: [0, 1, 2, 3].map(index => ({ type: "image" as const, index })),
  });
  expect(requests[2]?.body).toMatchObject({
    prompt: "保持图片1到图片4的主体一致",
    image_with_roles: [1, 2, 3, 4].map(index => ({ url: `https://assets.example/reference${index}.png`, role: "reference_image" })),
  });
  expect(saves).toEqual([
    { kind: "toApis", state: "submitting" },
    { kind: "toApis", state: "accepted", taskId: "task_1", deadline: expect.any(Number) },
    { kind: "toApis", state: "submitting" },
    { kind: "toApis", state: "accepted", taskId: "task_2", deadline: expect.any(Number) },
  ]);

  for (const invalid of [
    { ...common, duration: 3 },
    { ...common, duration: 16 },
    { ...common, images: Array.from({ length: 10 }, (_, index) => toApisUrl(`${index}.png`, "image/png")) },
    { ...common, audios: [toApisUrl("only.mp3", "audio/mpeg")] },
    { ...common, firstFrame: toApisUrl("first.png", "image/png"), images: [toApisUrl("reference.png", "image/png")] },
    { ...common, mode: "text" as const, images: [toApisUrl("reference.png", "image/png")] },
    { ...common, firstFrame: { type: "base64" as const, data: "AA==", mimeType: "image/png" } },
  ]) await expect(toApis.generateVideo.call(context, invalid)).rejects.toMatchObject({ code: "MEDIA_TASK_FAILED" });

  let unknownSubmissions = 0;
  const unknownFetch = Object.assign(async () => { unknownSubmissions++; throw new Error("提交响应丢失"); },
    { preconnect: fetch.preconnect }) as typeof fetch;
  const unknownSaves: Record<string, unknown>[] = [];
  const unknownContext = toApisContext(unknownFetch, unknownSaves);
  await expect(toApis.generateVideo.call(unknownContext, common)).rejects.toThrow("提交响应丢失");
  await expect(toApis.resumeTask.call(unknownContext, { kind: "toApis", state: "submitting" })).rejects.toThrow("不能重新提交");
  expect(unknownSubmissions).toBe(1);
  expect(unknownSaves).toEqual([{ kind: "toApis", state: "submitting" }]);

  const unavailableSaves: Record<string, unknown>[] = [];
  const unavailableFetch = Object.assign(async () => Response.json({ error: { message: "上游暂不可用" } }, { status: 503 }),
    { preconnect: fetch.preconnect }) as typeof fetch;
  const unavailable = toApis.generateVideo.call(toApisContext(unavailableFetch, unavailableSaves), common);
  await expect(unavailable).rejects.toThrow("提交结果未知");
  await expect(unavailable).rejects.not.toMatchObject({ code: "MEDIA_TASK_FAILED" });
  expect(unavailableSaves).toEqual([{ kind: "toApis", state: "submitting" }]);
});

test("ToAPIs Seedance 2 resumes an accepted task with one GET and safe fallback output", async () => {
  const requests: { url: string; method?: string }[] = [];
  const fetchRequest = Object.assign(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    requests.push({ url: String(input), method: init?.method });
    return Response.json({ id: "task_accepted", status: "completed",
      result: { data: [{ url: "http://unsafe.example/result.mp4", fallback_url: "https://files.toapis.com/safe.mp4" }] } });
  }, { preconnect: fetch.preconnect }) as typeof fetch;
  const saves: Record<string, unknown>[] = [];
  const result = await toApis.resumeTask.call(toApisContext(fetchRequest, saves), {
    kind: "toApis", state: "accepted", taskId: "task_accepted", deadline: Date.now() + 60_000,
  });
  expect(requests).toEqual([{ url: "https://api.toapis.cn/v1/videos/generations/task_accepted", method: undefined }]);
  expect(result).toEqual([{ type: "url", mediaType: "video", mimeType: "video/mp4", url: "https://files.toapis.com/safe.mp4" }]);
  expect(saves).toEqual([]);
});

test("workspace Agent admits only named pilot accounts with the shared beta disabled", async () => {
  const { canUseWorkspaceAgent } = await import("../multiTenant/workspaceAgentAccess");
  const beta = process.env.TOONFLOW_TRUSTED_CANVAS_BETA;
  const pilots = process.env.TOONFLOW_WORKSPACE_AGENT_USER_IDS;
  const first = { id: randomUUID(), userName: "first", role: "user" as const };
  const second = { id: randomUUID(), userName: "second", role: "user" as const };
  const other = { id: randomUUID(), userName: first.userName, role: "user" as const };
  try {
    delete process.env.TOONFLOW_TRUSTED_CANVAS_BETA;
    process.env.TOONFLOW_WORKSPACE_AGENT_USER_IDS = `  ${first.id}, ${second.id} `;
    expect(canUseWorkspaceAgent(first)).toBe(true);
    expect(canUseWorkspaceAgent(second)).toBe(true);
    expect(canUseWorkspaceAgent(other)).toBe(false);
    expect(canUseWorkspaceAgent(null)).toBe(false);
    expect(canUseWorkspaceAgent({ id: "admin", userName: "admin", role: "admin" })).toBe(true);
    process.env.TOONFLOW_TRUSTED_CANVAS_BETA = "1";
    expect(canUseWorkspaceAgent(other)).toBe(true);
  } finally {
    if (beta === undefined) delete process.env.TOONFLOW_TRUSTED_CANVAS_BETA;
    else process.env.TOONFLOW_TRUSTED_CANVAS_BETA = beta;
    if (pilots === undefined) delete process.env.TOONFLOW_WORKSPACE_AGENT_USER_IDS;
    else process.env.TOONFLOW_WORKSPACE_AGENT_USER_IDS = pilots;
  }
});

test("the workspace assistant lists Skills and reads the canvas bound to the conversation", async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "toonflowWorkspaceAgent"));
  const serverDirectory = fileURLToPath(new URL("../../../", import.meta.url));
  try {
    execFileSync(process.execPath, ["-e", String.raw`
      import assert from "node:assert/strict";
      import { createAgentTools } from "@/agent/tools";
      import { runWithIdentity } from "@/utils/multiTenant/context";
      const root = process.env.TOONFLOW_DATA_DIR;
      const pilot = { id: crypto.randomUUID(), userName: "pilot", role: "user" };
      process.env.TOONFLOW_WORKSPACE_AGENT_USER_IDS = pilot.id;
      const canvasId = "当前画布.json";
      await runWithIdentity(pilot, async () => {
        const tools = await createAgentTools(root, { id: canvasId, tools: [], async call(request) { return request; } });
        const skill = tools.find(tool => tool.name === "skillOperator");
        const listed = await skill.execute("list", { action: "list", name: "canvas", path: "SKILL.md", content: " " });
        assert.deepEqual(listed.details, []);
        const content = ["---", "name: pain-points", "description: Split into pain points.", "metadata:",
          "  canvasOutputCards: [痛点一, 痛点二, 痛点三]", "---", "Read the source text."].join("\n");
        await skill.execute("create", { action: "create", name: "pain-points", content });
        const read = await skill.execute("read", { action: "read", name: "pain-points", content: " " });
        assert.equal(read.details.content, content);
        await assert.rejects(() => skill.execute("create", { action: "create", name: "absent" }));
        const workflow = tools.find(tool => tool.name === "addSkillWorkflow");
        const loaded = await workflow.execute("workflow", { skillName: "pain-points", sourceText: "验收样稿" });
        assert.deepEqual(loaded.details, {
          name: "addSkillWorkflow", args: { skillName: "pain-points", sourceText: "验收样稿",
            instructions: "Read the source text.", outputTitles: ["痛点一", "痛点二", "痛点三"] },
        });
        await assert.rejects(() => workflow.execute("missing", { skillName: "another-project", sourceText: "验收样稿" }), /技能不存在|Skill does not exist/);
        const overview = tools.find(tool => tool.name === "getCanvas");
        assert.deepEqual(overview.parameters.properties, {});
        const result = await overview.execute("overview", {});
        assert.deepEqual(result.details, { name: "getCanvas", args: { canvasId, include: ["nodeTypes"], limit: 100 } });
        await assert.rejects(() => overview.execute("other", { canvasId: "another.json" }));
      });
    `], { cwd: serverDirectory, timeout: 10000, env: { ...process.env, TOONFLOW_DATA_DIR: root } });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("workspace errors identify the route and reason without retaining paths or error messages", () => {
  const failure = Object.assign(new Error("user-project.txt"), { code: "WORKSPACE_NOT_FOUND" });
  expect(workspaceErrorDiagnostic("/api/workspaces/files/list", 404, failure)).toEqual({
    event: "canvasWorkspaceError", operation: "list", status: 404, reason: "WORKSPACE_NOT_FOUND",
  });
  expect(workspaceErrorDiagnostic("/api/workspaces/files/read", 404, { code: "ENOENT" })?.reason).toBe("ENOENT");
  expect(workspaceErrorDiagnostic("/api/workspaces/files/write", 507, { code: "ENOSPC" })?.reason).toBe("ENOSPC");
  expect(workspaceErrorDiagnostic("/api/workspaces/files/read", 403, failure)).toBeUndefined();
  expect(workspaceErrorDiagnostic("/api/workspaces/files/mkdir", 409, { code: "EEXIST" })).toBeUndefined();
  expect(workspaceErrorDiagnostic("/api/workspaces/files/private-project.txt", 500, failure)).toBeUndefined();
});

test("a truncated upload logs its transfer failure and leaves its chunk safe to retry", async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "toonflowUploadInterrupted"));
  const server = fileURLToPath(new URL("../../../", import.meta.url));
  try {
    await mkdir(join(root, "workspaces", "upload"), { recursive: true });
    const output = execFileSync(process.execPath, ["-e", `
      import assert from "node:assert/strict";
      import { randomUUID } from "node:crypto";
      import { once } from "node:events";
      import { request } from "node:http";
      import { join } from "node:path";
      import { createApp } from "@/app";
      const root = process.env.TOONFLOW_DATA_DIR;
      const app = await createApp({ webRoot: join(root, "web"), dataDirectory: root });
      const server = app.listen(0, "127.0.0.1");
      try {
        await once(server, "listening");
        const origin = "http://127.0.0.1:" + server.address().port;
        const path = "retry.mp4";
        const directory = join(root, "workspaces", "upload");
        const query = new URLSearchParams({ directory, path, exclusive: "true", uploadId: randomUUID(), offset: "0", total: "4" });
        const url = origin + "/api/workspaces/files/write?" + query;
        const headers = { "x-toonflow-workspace": "1", "content-type": "application/octet-stream" };
        const put = body => fetch(url, { method: "PUT", headers, body });
        assert.equal((await put("ab")).status, 200);
        query.set("offset", "2");
        const incomplete = request(origin + "/api/workspaces/files/write?" + query, {
          method: "PUT", headers: { ...headers, "content-length": "2" },
        });
        incomplete.on("error", () => {});
        await new Promise(resolve => incomplete.write("c", resolve));
        await Bun.sleep(80);
        incomplete.destroy();
        await Bun.sleep(80);
        const retry = await fetch(origin + "/api/workspaces/files/write?" + query, { method: "PUT", headers, body: "cd" });
        assert.equal(retry.status, 200);
        const saved = await fetch(origin + "/api/workspaces/files/read?" + new URLSearchParams({ directory, path }), { headers });
        assert.equal(await saved.text(), "abcd");
      } finally { server.closeAllConnections(); server.close(); }
    `], { cwd: server, encoding: "utf8", timeout: 20000,
      env: { ...process.env, TOONFLOW_DATA_DIR: root, NODE_ENV: "production", TOONFLOW_PROJECT_QUOTA_ROOT: "" } });
    expect(output).toContain('"event":"canvasWorkspaceError","operation":"write","status":400,"reason":"EUPLOADINTERRUPTED"');
    expect(output).not.toContain('"path":"retry.mp4"');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("browser reports accept only a predefined canvas failure stage", () => {
  for (const stage of ["load", "render", "save"]) {
    expect(browserCanvasDiagnosticSchema.safeParse({ stage }).success).toBe(true);
  }
  expect(browserCanvasDiagnosticSchema.safeParse({ stage: "render", message: "project contents" }).success).toBe(false);
  expect(browserCanvasDiagnosticSchema.safeParse({ stage: "private-path" }).success).toBe(false);
});

test("Aliyun terminal image failures retain only the status, safe code and a valid request ID", () => {
  const requestId = "9526edbf-b95f-4dea-bc9c-129c349eaef1";
  expect(aliyunImageFailure({
    request_id: requestId, output: { task_status: "FAILED", code: "DataInspectionFailed", message: "private prompt" },
  })).toEqual({ upstreamStatus: "FAILED", upstreamCode: "DataInspectionFailed", upstreamRequestId: requestId });
  expect(aliyunImageFailure({
    request_id: "Bearer secret", output: { task_status: "CANCELED", code: "invalid token", message: "private prompt" },
  })).toEqual({ upstreamStatus: "CANCELED" });
  expect(aliyunImageFailure({ output: { task_status: "RUNNING" } })).toBeUndefined();
});

test("delivery identity includes a Canvas product version distinct from the platform version", async () => {
  const sourceSha = "a".repeat(40);
  const image = `ghcr.io/perfectuser21/zenithjoy-toonflow@sha256:${"b".repeat(64)}`;
  const previousSha = process.env.TOONFLOW_RELEASE_SHA;
  const previousImage = process.env.TOONFLOW_RELEASE_IMAGE;
  const app = express();
  app.locals.appVersion = "2.0.0";
  app.use("/api/delivery/identity", (await import("../../routes/delivery/identity")).default);
  const server = app.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    process.env.TOONFLOW_RELEASE_SHA = sourceSha;
    process.env.TOONFLOW_RELEASE_IMAGE = image;
    const address = server.address();
    if (!address || typeof address === "string") throw Error("缺少验收端口");
    const response = await fetch(`http://127.0.0.1:${address.port}/api/delivery/identity`);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({ data: { sourceSha, image, product: canvasRelease, platformVersion: "2.0.0" } });
    expect(canvasRelease.version).toMatch(/^\d+\.\d+\.\d+$/);
  } finally {
    if (previousSha === undefined) delete process.env.TOONFLOW_RELEASE_SHA;
    else process.env.TOONFLOW_RELEASE_SHA = previousSha;
    if (previousImage === undefined) delete process.env.TOONFLOW_RELEASE_IMAGE;
    else process.env.TOONFLOW_RELEASE_IMAGE = previousImage;
    server.close();
  }
});

test("browser assets cache by content hash while HTML and unversioned files revalidate", async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "toonflowWebAssetCache"));
  const server = fileURLToPath(new URL("../../../", import.meta.url));
  try {
    const webRoot = join(root, "web");
    await mkdir(join(webRoot, "assets"), { recursive: true });
    const modulePath = "/assets/workspace-slqBDXFH.js";
    await writeFile(join(webRoot, "index.html"), `<script type="module" src="${modulePath}"></script>`);
    await writeFile(join(webRoot, modulePath), "export const workspace = true;");
    await writeFile(join(webRoot, "assets", "manifest.json"), "{}");
    execFileSync(process.execPath, ["-e", `
      import assert from "node:assert/strict";
      import { once } from "node:events";
      import { join } from "node:path";
      import { createApp } from "@/app";
      const root = process.env.TOONFLOW_DATA_DIR;
      const app = await createApp({ webRoot: join(root, "web"), dataDirectory: root });
      const server = app.listen(0, "127.0.0.1");
      try {
        await once(server, "listening");
        const origin = "http://127.0.0.1:" + server.address().port;
        const module = await fetch(origin + ${JSON.stringify(modulePath)});
        assert.equal(module.status, 200);
        assert.match(module.headers.get("content-type"), /javascript/);
        assert.equal(module.headers.get("cache-control"), "public, max-age=31536000, immutable");
        assert.equal(await module.text(), "export const workspace = true;");
        for (const path of ["/", "/index.html", "/assets/manifest.json"]) {
          const response = await fetch(origin + path);
          assert.equal(response.status, 200);
          assert.match(response.headers.get("cache-control"), /max-age=0|no-cache|no-store/);
        }
        const missing = await fetch(origin + "/assets/absent-1AaBbCcD.js");
        assert.equal(missing.status, 404);
        assert(!missing.headers.get("cache-control")?.includes("immutable"));
      } finally { server.closeAllConnections(); server.close(); }
    `], { cwd: server, encoding: "utf8", env: { ...process.env, TOONFLOW_DATA_DIR: root, NODE_ENV: "dev" } });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("existing workspaces receive trusted nodes from each release", async () => {
  const root = await mkdtemp(join(tmpdir(), "toonflowTrustedNodes"));
  try {
    const source = join(root, "build");
    const target = join(root, "nodes");
    await mkdir(source);
    await mkdir(target);
    const nodeFiles = Object.keys(trustedNodeNames).map(name => `${name}.umd.js`);
    expect(trustedNodeNames.videoConcatNode).toBe("合成成片");
    expect(trustedNodeNames.frameAnalysisNode).toBe("逐帧拉片");
    expect(trustedNodeNames.skillNode).toBe("Skill");
    expect(trustedNodeNames.audioGenerationNode).toBe("音频生成");
    expect(trustedNodeNames.scriptEditorNode).toBe("文案编辑");
    for (const file of nodeFiles) {
      await writeFile(join(source, file), `candidate:${file}`);
      await writeFile(join(target, file), `old:${file}`);
    }
    await writeFile(join(target, "initialized"), "existing workspace");
    await writeFile(join(target, "textNode.disabled"), "");
    await writeFile(join(source, "customNode.umd.js"), "bundled");
    await writeFile(join(target, "customNode.umd.js"), "customized");
    await initializeTrustedNodes(target, source);
    for (const file of nodeFiles) {
      expect(await readFile(join(target, file), "utf8")).toBe(`candidate:${file}`);
    }
    await writeFile(join(source, "videoNode.umd.js"), "next release");
    await initializeTrustedNodes(target, source);
    expect(await readFile(join(target, "videoNode.umd.js"), "utf8")).toBe("next release");
    expect(await readFile(join(target, "customNode.umd.js"), "utf8")).toBe("customized");
    await writeFile(join(source, "frameAnalysisNode.umd.js"), "candidate:frameAnalysis");
    await writeFile(join(target, "frameAnalysisNode.umd.js"), "old:frameAnalysis");
    await writeFile(join(target, "videoNode.umd.js"), "old:video");
    const updatedNodes = ["textNode", "videoGenerationNode", "mashupNode", "videoConcatNode", "ipCardNode", "ipWorkflowNode", "skillNode", "audioGenerationNode"];
    for (const node of updatedNodes) await writeFile(join(target, node + ".umd.js"), "old");
    await initializeHostedSharedCanvasNodes(target, source);
    for (const node of updatedNodes) expect(await readFile(join(target, node + ".umd.js"), "utf8")).toBe(`candidate:${node}.umd.js`);
    expect(await readFile(join(target, "frameAnalysisNode.umd.js"), "utf8")).toBe("candidate:frameAnalysis");
    expect(await readFile(join(target, "videoNode.umd.js"), "utf8")).toBe("next release");
    expect(await readFile(join(target, "customNode.umd.js"), "utf8")).toBe("customized");
    expect(await readFile(join(target, "initialized"), "utf8")).toBe("existing workspace");
    expect(await readFile(join(target, "textNode.disabled"), "utf8")).toBe("");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});


function group(prefix: string, count: number): MashupClip[] {
  return Array.from({ length: count }, (_, index) => ({ name: prefix + index, url: prefix + index, mimeType: "video/mp4" }));
}

test("five ordered groups produce 108 distinct combinations and can stop after 102", async () => {
  const groups = [group("A", 3), group("B", 3), group("C", 3), group("D", 2), group("eval", 2)];
  expect(combinationCount(groups)).toBe(108);
  const rendered: string[] = [];
  await renderBatch(groups, 102, 0, async (clips) => { rendered.push(clips.map(clip => clip.name).join("-")); });
  expect(new Set(rendered).size).toBe(102);
  expect(rendered[0]).toBe("A0-B0-C0-D0-eval0");
  expect(combinationAt(groups, 107).map(clip => clip.name)).toEqual(["A2", "B2", "C2", "D1", "eval1"]);
});

test("resumes after the last persisted result, and refuses empty groups or an invalid limit", async () => {
  const groups = [group("A", 2), group("B", 2)];
  const completed: string[] = [];
  const record = async (clips: MashupClip[], index: number) => {
    if (index === 2 && completed.length === 2) throw Error("save failed");
    completed.push(clips.map(clip => clip.name).join("-"));
  };
  await expect(renderBatch(groups, 4, 0, record)).rejects.toThrow("save failed");
  await renderBatch(groups, 4, completed.length, async clips => { completed.push(clips.map(clip => clip.name).join("-")); });
  expect(completed).toEqual(["A0-B0", "A0-B1", "A1-B0", "A1-B1"]);
  expect(combinationCount([[], groups[1]])).toBe(0);
  await expect(renderBatch(groups, 5, 0, record)).rejects.toThrow();
});

test("scene detection keeps both edges of a distinct single-frame shot in zero-minimum mode", () => {
  const cuts = (colors: number[][], minSceneSeconds: number) => {
    const detector = createSceneDetector({ method: "content", threshold: 22, minSceneSeconds });
    const boundaries = colors.flatMap((color, index) =>
      detector.processFrame(new Uint8Array(color), index / 30));
    return [...boundaries, ...detector.finish()].map(seconds => Math.round(seconds * 30));
  };
  const red = [255, 0, 0];
  const blue = [0, 0, 255];
  const green = [0, 255, 0];
  const quickCut = [red, red, blue, green, green, green];
  const dark = [30, 30, 30];
  const bright = [230, 230, 230];
  expect(cuts([dark, dark, bright, dark, dark, dark], 0)).toEqual([]);
  expect(cuts(quickCut, 0.06)).toEqual([2]);
  expect(cuts(quickCut, 0)).toEqual([2, 3]);
});

test("background review keeps original scenes and discards invalid saved assignments", async () => {
  const { restoreBackgroundReview } = await import("../../../../../packages/nodes/frameAnalysisNode/src/backgroundAssignments");
  const scenes = Array.from({ length: 3 }, (_, index) => ({ index: index + 1, start: index, end: index + 1 }));
  const anchors = [1, null, 1].map((referenceShot, index) => ({ shot: index + 1, referenceShot, evidence: "验收背景" }));
  const backgroundReview = { providerId: "fixture", modelId: "offline", reviewedAt: "2026-11-23T00:00:00.000Z", assignments: anchors };
  const original = { duration: 3, width: 64, height: 64, scenes, manifest: "assets/scenes.json", backgroundReview };
  expect(restoreBackgroundReview(original)).toEqual(original);
  for (const assignments of [
    anchors.slice(1),
    [anchors[0]!, anchors[0]!, anchors[2]!],
    [...anchors.slice(0, 2), { ...anchors[2]!, shot: 4 }],
    [{ ...anchors[0]!, referenceShot: 3 }, ...anchors.slice(1)],
    [...anchors.slice(0, 2), { ...anchors[2]!, referenceShot: 2 }],
    [anchors[0]!, { ...anchors[1]!, referenceShot: 1 }, { ...anchors[2]!, referenceShot: 2 }],
  ]) {
    const restored = restoreBackgroundReview({ ...original, backgroundReview: { ...backgroundReview, assignments } });
    expect(restored.backgroundReview).toBeUndefined();
    expect(restored.scenes).toBe(scenes);
  }
});

test("compact background groups expand to exactly one ordered assignment per original shot", async () => {
  const { expandBackgroundGroups } = await import("../../../../../packages/nodes/frameAnalysisNode/src/backgroundAssignments");
  const group = { shots: [3, 1], evidence: "红色墙面" };
  expect(expandBackgroundGroups({ groups: [group], uncertain: [2] }, 3)).toEqual([
    { shot: 1, referenceShot: 1, evidence: "红色墙面" },
    { shot: 2, referenceShot: null, evidence: "可见信息不足" },
    { shot: 3, referenceShot: 1, evidence: "红色墙面" },
  ]);
  expect(expandBackgroundGroups({ groups: [], uncertain: [2, 1] }, 2).map(row => row.referenceShot)).toEqual([null, null]);
  for (const invalid of [
    { groups: [group], uncertain: [] },
    { groups: [{ ...group, shots: [3, 1, 1] }], uncertain: [2] },
    { groups: [group, { ...group, shots: [1] }], uncertain: [2] },
    { groups: [group], uncertain: [2, 3] },
    { groups: [group], uncertain: [2, 2] },
    { groups: [group], uncertain: [4] },
    { groups: [{ ...group, shots: [0, 1] }], uncertain: [2] },
    { groups: [{ ...group, shots: [1.5, 1] }], uncertain: [2] },
    { groups: [{ ...group, shots: [] }], uncertain: [1, 2, 3] },
    { groups: [{ ...group, evidence: "长".repeat(21) }], uncertain: [2] },
  ]) expect(() => expandBackgroundGroups(invalid, 3)).toThrow();
});

test("the four exported MP4s contain the selected pictures and original audio in playback order", async () => {
  const { concatVideo } = await import("../../../../../packages/nodeShared/src/concatVideo");
  const root = await mkdtemp(join(tmpdir(), "toonflowMashupMedia"));
  const colors = ["red", "lime", "blue", "yellow"];
  const tones = [330, 440, 550, 660];
  const ffmpeg = (...args: string[]) => execFileSync("ffmpeg", ["-nostdin", "-loglevel", "error", ...args]);
  try {
    const sources: Blob[] = [];
    const pixels: Buffer[] = [];
    const samplePicture = (path: string, seconds: number) => ffmpeg("-ss", String(seconds), "-i", path, "-frames:v", "1",
      "-vf", "scale=1:1", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1");
    for (const [index, color] of colors.entries()) {
      const path = join(root, `source${index}.mp4`);
      ffmpeg("-f", "lavfi", "-i", `color=${color}:size=64x64:rate=12`, "-f", "lavfi", "-i",
        `sine=frequency=${tones[index]}:sample_rate=48000`, "-t", "1", "-c:v", "libx264", "-c:a", "aac", path);
      sources.push(new Blob([new Uint8Array(await readFile(path))], { type: "video/mp4" }));
      pixels.push(samplePicture(path, 0.3));
    }
    for (const a of [0, 1]) for (const b of [2, 3]) {
      const merged = await concatVideo([sources[a]!, sources[b]!]);
      const path = join(root, `output${a}${b}.mp4`);
      await writeFile(path, new Uint8Array(await merged.arrayBuffer()));
      const duration = Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration",
        "-of", "default=nw=1:nk=1", path], { encoding: "utf8" }).trim());
      expect(Math.abs(duration - 2)).toBeLessThan(0.15);
      for (const [segment, input] of [a, b].entries()) {
        const time = segment + 0.3;
        expect(samplePicture(path, time).equals(pixels[input]!)).toBe(true);
        const samples = ffmpeg("-ss", String(time), "-i", path, "-t", "0.25", "-vn", "-ac", "1",
          "-ar", "8000", "-f", "s16le", "pipe:1");
        expect(samples.length).toBe(4000);
        let crossings = 0;
        for (let offset = 2; offset < samples.length; offset += 2) {
          if (samples.readInt16LE(offset - 2) < 0 && samples.readInt16LE(offset) >= 0) crossings++;
        }
        expect(Math.abs(crossings / 0.25 - tones[input]!)).toBeLessThan(10);
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30000);

test("compatible clip groups can export an MP4 between 100 and 200 MiB", async () => {
  const { concatVideo } = await import("../../../../../packages/nodeShared/src/concatVideo");
  const root = await mkdtemp(join(tmpdir(), "toonflowLargeMashup"));
  const source = join(root, "source.mp4");
  try {
    execFileSync("ffmpeg", ["-nostdin", "-loglevel", "error", "-f", "lavfi", "-i",
      "testsrc2=s=640x360:r=30,noise=alls=100:allf=t+u:all_seed=42", "-t", "6", "-c:v", "libx264",
      "-preset", "ultrafast", "-crf", "0", "-g", "30", "-bf", "0", "-threads", "2", "-pix_fmt", "yuv420p", source]);
    const clip = new Blob([new Uint8Array(await readFile(source))], { type: "video/mp4" });
    const joined = await concatVideo([clip, clip]);
    expect(joined.size).toBeGreaterThan(100 * 1024 * 1024);
    expect(joined.size).toBeLessThanOrEqual(200 * 1024 * 1024);
    const output = join(root, "joined.mp4");
    await writeFile(output, new Uint8Array(await joined.arrayBuffer()));
    const duration = Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration",
      "-of", "default=nw=1:nk=1", output], { encoding: "utf8" }));
    expect(Math.abs(duration - 12)).toBeLessThan(0.15);
    await expect(concatVideo([clip, clip, clip])).rejects.toThrow("单文件 200 MB 限制");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30000);

test("ordinary creator sessions survive eight hours and still honor revocation", async () => {
  const { createMultiTenant } = await import("@toonflow/multi-tenant-auth");
  const { openDatabase } = await import("@toonflow/multi-tenant-db");
  const root = await mkdtemp(join(tmpdir(), "toonflowCreatorSessions"));
  let now = Date.now();
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  try {
    const auth = createMultiTenant(root);
    const password = "fixture-password";
    await auth.setup("session-admin", password);
    const registered = await auth.register("session-creator", password);
    const signedIn = await auth.loginWeb(registered.user.userName, password);
    const signedOut = await auth.loginWeb(registered.user.userName, password);
    const admin = await auth.loginWeb("session-admin", password);
    const host = await auth.loginHostWeb();

    const legacy = randomBytes(32).toString("hex");
    const db = await openDatabase(root);
    if (!db) throw Error("会话验收缺少数据库");
    const eightHours = 8 * 60 * 60 * 1000;
    await db.createWebSession({ tokenHash: createHash("sha256").update(legacy).digest("hex"), userId: registered.user.id,
      role: "user", expiresAt: now + eightHours, authVersion: 0 });

    now += eightHours - 1;
    expect(await auth.authenticateWeb(legacy)).toEqual(registered.user);
    expect(await auth.authenticateWeb(admin.token)).toEqual(admin.user);
    expect(await auth.authenticateWeb(host.token)).toEqual(host.user);

    now += 1;
    expect(await auth.authenticateWeb(signedIn.token)).toEqual(signedIn.user);
    expect(await auth.authenticateWeb(registered.token)).toEqual(registered.user);
    expect(await auth.authenticateWeb(legacy)).toBeNull();
    expect(await auth.authenticateWeb(admin.token)).toBeNull();
    expect(await auth.authenticateWeb(host.token)).toBeNull();

    await auth.logoutWeb(signedOut.token);
    expect(await auth.authenticateWeb(signedOut.token)).toBeNull();
    await auth.setUserDisabled(registered.user.id, true);
    expect(await auth.authenticateWeb(signedIn.token)).toBeNull();
    await auth.setUserDisabled(registered.user.id, false);
    expect(await auth.authenticateWeb(signedIn.token)).toBeNull();
    const afterEnable = await auth.loginWeb(registered.user.userName, password);
    expect(await auth.authenticateWeb(afterEnable.token)).toEqual(registered.user);
    await auth.resetUserPassword(registered.user.id, "fixture-reset-password");
    expect(await auth.authenticateWeb(afterEnable.token)).toBeNull();
  } finally {
    clock.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

test("mashup runs keep a tenant-scoped material snapshot", async () => {
  const { openDatabase } = await import("@toonflow/multi-tenant-db");
  const root = await mkdtemp(join(tmpdir(), "toonflowMashupScope"));
  const selected = randomUUID();
  const betterButUnselected = randomUUID();
  const unrecognized = randomUUID();
  const outsider = randomUUID();
  const scopedRun = randomUUID();
  const unrestrictedRun = randomUUID();
  try {
    const database = await openDatabase(root, true);
    if (!database) throw new Error("选材范围验收缺少数据库");
    await database.initializeMashupMaterials();
    for (const material of [
      { id: selected, ownerId: "tenant-a", recognized: true, searchText: "海边 日落", score: 10, payload: { path: "selected.mp4" } },
      { id: betterButUnselected, ownerId: "tenant-a", recognized: true, searchText: "海边 日落", score: 100, payload: { path: "better.mp4" } },
      { id: unrecognized, ownerId: "tenant-a", recognized: false, searchText: "海边 日落", score: 200, payload: { path: "pending.mp4" } },
      { id: outsider, ownerId: "tenant-b", recognized: true, searchText: "海边 日落", score: 300, payload: { path: "outsider.mp4" } },
    ]) expect(await database.writeMaterial(material)).toBe(true);

    expect(await database.createMashupRun({ id: scopedRun, ownerId: "tenant-a", selectedMaterialIds: [selected],
      payload: { reviewStatus: "pending", renderStatus: "idle" }, createdAt: 1 })).toBe("created");
    expect(await database.getMashupRun("tenant-a", scopedRun)).toMatchObject({ selectedMaterialIds: [selected],
      payload: { reviewStatus: "pending", renderStatus: "idle" } });
    expect((await database.listMashupCandidates("tenant-a", scopedRun, "海边", 20)).map(item => item.id)).toEqual([selected]);

    const rejectedRun = randomUUID();
    expect(await database.createMashupRun({ id: rejectedRun, ownerId: "tenant-a", selectedMaterialIds: [selected, outsider], payload: {}, createdAt: 2 }))
      .toBe("invalidMaterialScope");
    expect(await database.getMashupRun("tenant-a", rejectedRun)).toBeUndefined();

    expect(await database.createMashupRun({ id: unrestrictedRun, ownerId: "tenant-a", selectedMaterialIds: null, payload: {}, createdAt: 3 })).toBe("created");
    expect((await database.listMashupCandidates("tenant-a", unrestrictedRun, "海边", 20)).map(item => item.id)).toEqual([betterButUnselected, selected]);
    await database.close();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("product video analysis returns original shot timecodes only in its owner's workspace", async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "toonflowProductShots"));
  const server = fileURLToPath(new URL("../../../", import.meta.url));
  try {
    const output = execFileSync(process.execPath, ["-e", `
      import assert from "node:assert/strict";
      import { once } from "node:events";
      import { join } from "node:path";
      import { mkdir } from "@toonflow/file";
      import { createMultiTenant } from "@toonflow/multi-tenant-auth";
      import { createApp } from "@/app";
      import conf from "@/utils/conf";
      import express from "express";
      const root = process.env.TOONFLOW_DATA_DIR;
      await mkdir(join(root, "web"));
      conf.set("settings.multiTenantEnabled", true);
      conf.set("settings.ffmpeg", { mode: "system" });
      const auth = createMultiTenant(root);
      const password = "fixture-product-shot-password";
      await auth.setup("clip-admin", password);
      const owner = await auth.createUser("clip-owner", password);
      const other = await auth.createUser("clip-other", password);
      const directory = join(root, "multiTenant", "workspaces", owner.id, "project");
      const path = "assets/shots.mp4";
      await mkdir(join(directory, "assets"), { recursive: true });
      const video = Bun.spawnSync(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=red:s=160x96:d=1:r=25",
        "-f", "lavfi", "-i", "color=white:s=160x96:d=1:r=25", "-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0[v]",
        "-map", "[v]", "-c:v", "libx264", join(directory, path)]);
      assert.equal(video.exitCode, 0, video.stderr.toString());
      const gateway = express();
      gateway.use((_req, res, next) => { res.locals.multiTenantWeb = true; next(); });
      gateway.use(await createApp({ webRoot: join(root, "web"), dataDirectory: root }));
      const http = gateway.listen(0, "127.0.0.1");
      try {
        await once(http, "listening");
        const origin = "http://127.0.0.1:" + http.address().port;
        const analyze = async user => {
          const { token } = await auth.loginWeb(user.userName, password);
          return fetch(origin + "/api/workspaces/files/analyzeProductVideo", { method: "POST",
            headers: { "Content-Type": "application/json", Origin: origin, "x-toonflow-workspace": "1", Cookie: "toonflowWebSession=" + token },
            body: JSON.stringify({ directory, path }),
          });
        };
        const response = await analyze(owner);
        assert.equal(response.status, 200, await response.clone().text());
        const result = (await response.json()).data;
        assert.deepEqual(result.shots, [{ startMs: 0, endMs: 1000, sampleMs: 500 }, { startMs: 1000, endMs: 2000, sampleMs: 1500 }]);
        assert.match(result.sourceRevision, /^[a-f0-9]{64}$/);
        assert.equal((await analyze(other)).status, 403);
        console.log("PRODUCT_VIDEO_SHOTS_AUTHORIZED");
      } finally { http.closeAllConnections(); http.close(); }
    `], { cwd: server, encoding: "utf8", env: { ...process.env, TOONFLOW_DATA_DIR: root, NODE_ENV: "dev" } });
    expect(output).toContain("PRODUCT_VIDEO_SHOTS_AUTHORIZED");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("platform image routes charge customer points and exempt administrators", async () => {
  const { createMultiTenant } = await import("@toonflow/multi-tenant-auth");
  const { createModelGateway } = await import("@toonflow/multi-tenant-gateway");
  const { cnyToPoints } = await import("@toonflow/multi-tenant-billing/config");
  const root = await mkdtemp(join(tmpdir(), "toonflowCustomerPoints"));
  try {
    const auth = createMultiTenant(root);
    await auth.setup("points-admin", "fixture-password");
    const user = await auth.createUser("points-customer", "fixture-password");
    const other = await auth.createUser("points-other", "fixture-password");
    const admin = await auth.getAdminIdentity();
    if (!admin) throw Error("积分验收缺少管理员身份");
    const customer = { id: user.id, role: "user" } as const;
    const secret = "fixture-platform-secret";
    const provider = { kind: "media", id: "fixtureImage", label: "内部图片供应商", config: { apiKey: secret } } as const;
    const model = { id: "fixture-upstream", label: "内部图片模型", type: "image" } as const;
    const adapter = {
      sources: {
        backend: {
          async available(type: string) {
            return type === "image" || type === "text" ? [{ target: "backend" as const, providerId: provider.id, providerLabel: provider.label,
              modelId: model.id, label: model.label, type: type as "text" | "image" }] : [];
          },
          async resolve() { return { apiKey: secret }; },
        },
        toonflowCloud: { async available() { return []; }, async resolve() { throw Error("积分验收禁止使用外部服务"); } },
      },
      restore(value: unknown) { return value; },
      publicModel() { return { type: model.type }; },
      validate() {},
      maximumUsage() { return { requests: 1 }; },
    };
    type FixtureCatalog = Record<ModelType, { type: typeof model.type }>;
    const gateway = createModelGateway<ModelMap, FixtureCatalog, Record<string, never>>(root, {
      enabled: () => true,
      formatPrice: () => "平台报价",
      adapters: { text: adapter, image: adapter, video: adapter, audio: adapter },
      cloud: { parse() { throw Error("积分验收禁止读取外部配置"); }, async load() { throw Error("积分验收禁止使用外部服务"); } },
      providers: {
        async legacy() { return [provider]; },
        normalize: providers => providers,
        describe: providers => providers.map(entry => ({ ...entry, models: [model] })),
        inspect() { throw Error("积分验收不读取供应商源码"); },
      },
    });
    const paid = { id: randomUUID(), publicId: "fixture-public", label: "图片生成 · 精细", type: "image", enabled: true,
      target: "backend", providerId: provider.id, upstreamModelId: model.id, costPrice: null,
      salePrice: { currency: "CNY", mode: "perRequest", amount: "1.5" } } as const;
    const scoped = { ...paid, type: "text", upstreamModelId: model.id, id: randomUUID(), publicId: "gpt-6.1-terra",
      allowedUserIds: [user.id] as string[], salePrice: { currency: "CNY", mode: "perMillionTokens", input: "2", output: "10", cacheRead: "0", cacheWrite: "0" } } as const;
    await gateway.save([scoped, paid, { ...paid, id: randomUUID(), publicId: "fixture-free", salePrice: { ...paid.salePrice, amount: "0" } }], 0);
    expect((await gateway.getProviders()).providers[0]?.config.apiKey).toBe(secret);
    const outsider = { id: other.id, role: "user" } as const;
    expect((await gateway.catalog(["text"], customer)).map(route => route.modelId)).toEqual([scoped.publicId]);
    expect(await gateway.catalog(["text"], outsider)).toEqual([]);
    expect(await gateway.catalog(["text"])).toEqual([]);
    await expect(gateway.resolve("text", "multiTenant", scoped.publicId, undefined, {}, { actor: outsider })).rejects.toMatchObject({ status: 403 });
    expect((await gateway.resolve("text", "multiTenant", scoped.publicId, undefined, {}, { actor: customer })).route.id).toBe(scoped.id);
    expect(await gateway.catalog(["image"], customer)).toEqual([{
      type: "image", providerId: "multiTenant", providerLabel: "悦升云端", routeId: paid.id, modelId: paid.publicId,
      label: "图片生成 · 精细 · 1.5 积分/次", priceLabel: "1.5 积分/次",
    }]);

    await gateway.credit({ userId: user.id, currency: "CNY", amount: "5", requestId: randomUUID() });
    const payload = { prompt: "积分验收图片" };
    const run = async (actor: typeof customer | typeof admin) => {
      const execution = await gateway.resolve("image", "multiTenant", paid.publicId, undefined, payload, { actor });
      return gateway.run({ execution, context: { actor, requestId: randomUUID(), payload },
        async execute() { return { value: "图片已生成", outcome: { kind: "usage", usage: { requests: 1 } } }; },
        failure() { return { kind: "notSubmitted" }; },
      });
    };
    expect(await run(customer)).toEqual({ value: "图片已生成", billing: { status: "settled", amount: "1.5", currency: "CNY", capped: false } });
    const settled = await gateway.readBalance(user.id);
    expect(settled.wallets).toContainEqual({ currency: "CNY", balance: "3.5", reserved: "0", available: "3.5" });
    expect(settled.transactions.filter(entry => entry.kind === "model").map(entry => cnyToPoints(entry.amount))).toEqual(["1.5"]);
    expect(await run(admin)).toEqual({ value: "图片已生成", billing: undefined });
    expect(await gateway.readBalance(user.id)).toEqual(settled);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the MiniMax H3 platform reconciles the 768P quote and holds funds when an unknown submission is abandoned", async () => {
  const root = await mkdtemp(join(tmpdir(), "toonflowH3Points"));
  const server = fileURLToPath(new URL("../../../", import.meta.url));
  try {
    const output = execFileSync(process.execPath, ["-e", `
      import assert from "node:assert/strict";
      import { mkdir, readFile } from "@toonflow/file";
      import { createHash } from "node:crypto";
      import { join } from "node:path";
      import { createMultiTenant } from "@toonflow/multi-tenant-auth";
      import { createModelGateway } from "@toonflow/multi-tenant-gateway";
      import { cloudSchema, formatModelPrice, modelAdapters } from "@/utils/multiTenant/modelAdapters";
      import { providerAdapters } from "@/utils/multiTenant/providerAdapters";

      const root = process.env.TOONFLOW_DATA_DIR;
      const auth = createMultiTenant(root);
      await auth.setup("h3-points-admin", "fixture-password");
      const user = await auth.createUser("h3-points-customer", "fixture-password");
      const actor = { id: user.id, role: "user" };
      const source = await readFile("../../packages/providers/src/media/minimaxH3.ts", "utf8");
      const gateway = createModelGateway(root, {
        enabled: () => true, formatPrice: formatModelPrice, adapters: modelAdapters,
        cloud: { parse: value => cloudSchema.parse(value), async load() { throw Error("平台试点只使用指定的官方供应商"); } },
        providers: {
          ...providerAdapters,
          async legacy() { return [{ kind: "media", id: "minimaxH3", label: "MiniMax H3 官方国内", config: {}, source }]; },
        },
      });
      const modelId = "minimax-h3-pilot";
      const route = { id: crypto.randomUUID(), publicId: modelId, label: "MiniMax H3", type: "video", enabled: true,
        target: "backend", providerId: "minimaxH3", upstreamModelId: "MiniMax-H3",
        salePrice: { currency: "CNY", mode: "perSecond", amount: "0.60" },
        costPrice: { currency: "CNY", mode: "perSecond", amount: "0.50" } };
      await assert.rejects(gateway.save([{ ...route, costPrice: { ...route.costPrice, amount: "0.80" } }], 0), /每秒 0.50 元/);
      await assert.rejects(gateway.save([{ ...route, salePrice: { ...route.salePrice, mode: "perRequest" } }], 0), /按秒设置/);
      await gateway.save([route], 0);
      const [model] = await gateway.catalog(["video"], actor);
      assert.equal(model.priceLabel, "0.6 积分/秒");
      assert.equal(model.adaptiveFrameRatio, true);
      assert.deepEqual(model.durationResolutionMap, [{ duration: [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15], resolution: ["768P"] }]);
      const request = { prompt: "花瓣舒展", duration: 4, resolution: "768P", ratio: "16:9" };
      const invalid = { ...request, resolution: "2K" };
      await assert.rejects(gateway.quoteRequest("video", "multiTenant", modelId, invalid, { actor }), /只支持 768P/);
      await assert.rejects(gateway.capture("video", "multiTenant", modelId, invalid, { actor }), /只支持 768P/);
      const quote = await gateway.quoteRequest("video", "multiTenant", modelId, request, { actor });
      assert.equal(quote.amount, "2.4");
      await gateway.credit({ userId: user.id, currency: "CNY", amount: "5", requestId: crypto.randomUUID() });
      const execution = await gateway.capture("video", "multiTenant", modelId, request, { actor });
      const requestId = crypto.randomUUID();
      const chargeId = await gateway.reserveSnapshot("video", "multiTenant", modelId, execution, request, { actor, requestId, payload: request });
      assert.equal((await gateway.readBalance(user.id)).wallets.find(wallet => wallet.currency === "CNY").reserved, "2.4");
      const settled = await gateway.finalize(chargeId, user.id, { kind: "usage", usage: { requests: 1, seconds: 4 } });
      assert.deepEqual(settled, { status: "settled", amount: "2.4", currency: "CNY", capped: false });
      assert.deepEqual((await gateway.readBalance(user.id)).wallets.find(wallet => wallet.currency === "CNY"),
        { currency: "CNY", balance: "2.6", reserved: "0", available: "2.6" });

      const current = await gateway.getProviders();
      await gateway.saveProviders([{ kind: "media", id: "minimaxH3", label: "MiniMax H3 官方国内",
        config: { apiKey: "fixture-minimax-key" }, source }], current.revision);
      const { setRuntimeHost } = await import("@/lib/platform");
      setRuntimeHost("desktop");
      const { default: conf } = await import("@/utils/conf");
      conf.set("settings.multiTenantEnabled", true);
      const tasks = await import("@/utils/media/tasks");
      const { detectMimeType } = await import("@/utils/media/priceReference");
      const ftyp = (brand, compatible) => {
        const header = Buffer.concat([Buffer.alloc(4), Buffer.from("ftyp" + brand), Buffer.alloc(4), Buffer.from(compatible)]);
        header.writeUInt32BE(header.length);
        return header;
      };
      assert.equal(detectMimeType(ftyp("heic", "mif1"), ""), "image/heic");
      assert.equal(detectMimeType(ftyp("mif1", "mif1"), ""), "image/heif");
      assert.equal(detectMimeType(ftyp("mif1", "mif1avif"), ""), "image/avif");
      assert.equal(detectMimeType(ftyp("isom", "iso2av01"), "image/heic"), "video/mp4");
      const directory = join(root, "workspace");
      await mkdir(directory);
      let submissions = 0;
      globalThis.fetch = Object.assign(async (input, init) => {
        assert.equal(String(input), "https://api.minimax.cn/v2/video_generation");
        assert.equal(init.method, "POST");
        submissions++;
        throw new Error("供应商提交响应丢失");
      }, { preconnect: fetch.preconnect });
      const owner = { id: user.id, role: "user", userName: user.userName };
      const taskId = crypto.randomUUID();
      const taskRequest = { ...request, providerId: "multiTenant", modelId };
      await tasks.start(directory, taskId, "video", taskRequest, {}, owner);
      await assert.rejects(tasks.wait(directory, taskId, owner), /供应商提交响应丢失/);
      const [interrupted] = await tasks.status(directory, [taskId], true, owner);
      assert.equal(interrupted.state, "interrupted");
      assert.equal(interrupted.resumable, false);
      await tasks.cancel(directory, [taskId], owner);
      await tasks.cancel(directory, [taskId], owner);
      const [abandoned] = await tasks.status(directory, [taskId], true, owner);
      assert.equal(abandoned.state, "cancelled");
      assert.equal(abandoned.resumable, false);
      assert.equal((await tasks.start(directory, taskId, "video", taskRequest, {}, owner)).state, "cancelled");
      assert.equal(submissions, 1);
      const fingerprint = createHash("sha256").update(directory).digest("hex");
      const checkpointPath = join(root, "mediaTasks", "workspace" + fingerprint, "task" + taskId.replaceAll("-", "") + ".json");
      const persisted = JSON.parse(await readFile(checkpointPath, "utf8"));
      assert.equal(persisted.state, "cancelled");
      assert.deepEqual(persisted.checkpoint.providerData, { kind: "minimaxH3", state: "submitting" });
      assert.equal(persisted.chargeStatus, "pendingReview");
      assert.equal((await gateway.getCharge(taskId, user.id)).status, "reserved");
      assert.deepEqual((await gateway.readBalance(user.id)).wallets.find(wallet => wallet.currency === "CNY"),
        { currency: "CNY", balance: "2.6", reserved: "2.4", available: "0.2" });
      console.log("MiniMax H3 目录、报价、实扣与未知提交预占验证通过");
    `], { cwd: server, env: { ...process.env, TOONFLOW_DATA_DIR: root }, encoding: "utf8", timeout: 10000 });
    expect(output).toContain("MiniMax H3 目录、报价、实扣与未知提交预占验证通过");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 15000);

test("reference voice enrollment renders the edited script and revokes only in the owner's workspace", async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "toonflowReferenceVoice"));
  const server = fileURLToPath(new URL("../../../", import.meta.url));
  try {
    const output = execFileSync(process.execPath, ["-e", `
      import assert from "node:assert/strict";
      import { createHash, randomUUID } from "node:crypto";
      import { Database } from "bun:sqlite";
      import { once } from "node:events";
      import { join } from "node:path";
      import { setTimeout as delay } from "node:timers/promises";
      import { mkdir, readFile } from "@toonflow/file";
      import { createMultiTenant } from "@toonflow/multi-tenant-auth";
      import { openDatabase } from "@toonflow/multi-tenant-db";
      import express from "express";
      import { createApp } from "@/app";
      import conf from "@/utils/conf";
      import { modelGateway } from "@/utils/multiTenant/gateway";

      const root = process.env.TOONFLOW_DATA_DIR;
      await mkdir(join(root, "web"));
      conf.set("settings.multiTenantEnabled", true);
      conf.set("settings.ffmpeg", { mode: "system" });
      const auth = createMultiTenant(root);
      const password = "reference-voice-password";
      await auth.setup("voice-fixture-admin", password);
      const owner = await auth.createUser("voice-fixture-owner", password);
      const other = await auth.createUser("voice-fixture-other", password);
      const ownerToken = (await auth.loginWeb(owner.userName, password)).token;
      const otherToken = (await auth.loginWeb(other.userName, password)).token;
      const directory = join(root, "multiTenant", "workspaces", owner.id, "studio");
      const otherDirectory = join(root, "multiTenant", "workspaces", other.id, "studio");
      await Promise.all([directory, otherDirectory].map(path => mkdir(path, { recursive: true })));

      const sourcePath = "reference.mp4";
      const source = join(directory, sourcePath);
      const media = Bun.spawnSync(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=red:s=64x64:r=12",
        "-f", "lavfi", "-i", "sine=frequency=310:sample_rate=24000", "-t", "6", "-c:v", "libx264", source]);
      assert.equal(media.exitCode, 0, media.stderr.toString());
      await mkdir(join(directory, "assets"));
      const materialPath = "assets/material.mp4";
      const material = Bun.spawnSync(["ffmpeg", "-v", "error", "-f", "lavfi",
        "-i", "color=blue:s=64x64:r=12:d=2", "-c:v", "libx264", join(directory, materialPath)]);
      assert.equal(material.exitCode, 0, material.stderr.toString());
      const digest = bytes => createHash("sha256").update(bytes).digest("hex");
      const key = "reference-voice-fixture";
      const speaker = "S_referenceFixture";
      const routeId = randomUUID();
      const edited = "这是已经修改的文案。";
      const narration = Bun.spawnSync(["ffmpeg", "-v", "error", "-f", "lavfi",
        "-i", "sine=frequency=660:sample_rate=24000:duration=1", "-f", "s16le", "-"]);
      assert.equal(narration.exitCode, 0, narration.stderr.toString());
      process.env.TOONFLOW_REFERENCE_VOICE_SLOTS = JSON.stringify([{ ownerId: owner.id, workspaceHash: digest(directory),
        accountId: "fixture", apiKeyHash: digest(key), speakerId: speaker, modelRouteId: routeId }]);
      const profileDb = await openDatabase(root);
      const alias = { id: randomUUID(), ownerId: other.id, workspaceHash: digest(otherDirectory), name: "Legacy voice",
        provider: "volcengine", speakerId: speaker.toLowerCase(), modelRouteId: "previous-route", authorizationSource: "legacy",
        sampleReference: "old.wav", authorizedAt: Date.now(), readyAt: Date.now(), revokedAt: null };
      assert.equal(await profileDb.writeVoiceCloneProfile(alias, 0), true);
      function modifyLegacyAlias(statement, values) {
        const sqlite = new Database(join(root, "multiTenant", "multiTenant.sqlite"));
        try { sqlite.query(statement).run(...values); }
        finally { sqlite.close(); }
      }
      const providers = await modelGateway.getProviders();
      const providerSource = await readFile("../../packages/providers/src/media/volcengine.ts", "utf8");
      const presetSource = await readFile("../../packages/providers/src/media/volcengineTts.ts", "utf8");
      await modelGateway.saveProviders([{ kind: "media", id: "volcengine", label: "Volcengine",
        config: { apiKey: key }, source: providerSource }, { kind: "media", id: "volcengineTts", label: "Volcengine presets",
        config: { appId: "fixture-app", accessKey: "fixture-access" }, source: presetSource }], providers.revision);
      const routing = await modelGateway.read();
      await modelGateway.save([{ id: routeId, publicId: "reference-fixture-route", label: "Reference fixture", type: "audio",
        enabled: true, target: "backend", providerId: "volcengine", upstreamModelId: "seed-tts-2.0-standard",
        allowedUserIds: [owner.id], costPrice: null, salePrice: { currency: "CNY", mode: "perRequest", amount: "0.01" } },
      { id: randomUUID(), publicId: "preset-fixture-route", label: "Preset fixture", type: "audio",
        enabled: true, target: "backend", providerId: "volcengineTts", upstreamModelId: "volcanoTts",
        allowedUserIds: [owner.id], costPrice: null, salePrice: { currency: "CNY", mode: "perRequest", amount: "0.01" } }], routing.revision);
      await modelGateway.credit({ userId: owner.id, currency: "CNY", amount: "1", requestId: randomUUID() });

      let baselineReads = 0;
      const baselinesReady = Promise.withResolvers();
      let uploadCount = 0;
      let synthesisCount = 0;
      let status = 0;
      let createdAt = 0;
      let modelType = 1;
      const localFetch = globalThis.fetch;
      const gateway = express();
      gateway.use((_req, res, next) => { res.locals.multiTenantWeb = true; next(); });
      gateway.use(await createApp({ webRoot: join(root, "web"), dataDirectory: root }));
      globalThis.fetch = async (url, options) => {
        const vendor = "https://openspeech.bytedance.com/api/v3/tts/";
        const endpoint = String(url);
        assert([vendor + "get_voice", vendor + "voice_clone", vendor + "unidirectional"].includes(endpoint), endpoint);
        const body = JSON.parse(options.body);
        assert.equal(new Headers(options.headers).get("X-Api-Key"), key);
        if (endpoint === vendor + "unidirectional") {
          synthesisCount++;
          assert.equal(new Headers(options.headers).get("X-Api-Resource-Id"), "seed-icl-2.0");
          assert.equal(body.req_params.speaker, speaker);
          assert.equal(body.req_params.text, edited);
          return new Response(JSON.stringify({ code: 0, data: narration.stdout.toString("base64") }) + "\\n" +
            JSON.stringify({ code: 20000000 }));
        }
        assert.equal(body.speaker_id, speaker);
        if (endpoint === vendor + "get_voice") {
          const snapshot = { speaker_id: speaker, status, available_training_times: status === 0 ? 2 : 1,
            create_time: createdAt, speaker_status: [{ model_type: modelType }] };
          if (status === 0) {
            baselineReads++;
            if (baselineReads === 2) baselinesReady.resolve();
            await baselinesReady.promise;
          }
          return Response.json(snapshot);
        }
        assert.equal(body.audio.format, "wav");
        const audio = Buffer.from(body.audio.data, "base64");
        assert.equal(audio.toString("ascii", 0, 4), "RIFF");
        assert.equal(audio.readUInt16LE(22), 1);
        assert.equal(audio.readUInt32LE(24), 24000);
        await delay(16_000, undefined, { signal: options.signal });
        uploadCount++;
        status = 1;
        throw new Error("accepted upload, lost reply");
      };

      // Keep tracked route registration and use the ordinary workspace root of a local development process.
      process.env.NODE_ENV = "dev";
      const http = gateway.listen(0, "127.0.0.1");
      try {
        await once(http, "listening");
        const address = http.address();
        assert(address && typeof address === "object");
        const origin = "http://127.0.0.1:" + address.port;
        const post = async (route, data, token = ownerToken) => {
          const response = await localFetch(origin + route, {
            method: "POST", headers: { "Content-Type": "application/json", Origin: origin, "x-toonflow-workspace": "1",
              Cookie: "toonflowWebSession=" + token }, body: JSON.stringify(data),
          });
          return { code: response.status, body: await response.json() };
        };
        const call = (action, data, token) => post("/api/ai/media/voiceClone/" + action, data, token);
        const catalog = await localFetch(origin + "/api/ai/media/models", {
          headers: { "x-toonflow-workspace": "1", Cookie: "toonflowWebSession=" + ownerToken },
        });
        assert.equal(catalog.status, 200);
        const choices = (await catalog.json()).data;
        assert.deepEqual(choices.map(({ modelId }) => modelId), ["preset-fixture-route"]);
        assert.ok(choices[0].voices.some(({ voice }) => voice === "BV001_streaming"));
        assert.equal((await post("/api/ai/media/generate", { directory, mediaType: "audio",
          providerId: "multiTenant", modelId: "reference-fixture-route", prompt: edited })).code, 403);
        const scope = { directory, sourceSha256: digest(await readFile(source)) };
        const start = { ...scope, sourcePath, consent: "reference-voice-volcengine-v1" };
        assert.equal((await call("enrollmentStatus", scope)).body.data.state, "unavailable");
        assert.equal((await call("startEnrollment", start)).code, 409);
        assert.equal(baselineReads, 0);
        assert.equal(uploadCount, 0);
        modifyLegacyAlias("DELETE FROM multiTenantVoiceCloneProfile WHERE id = ?", [alias.id]);
        assert.equal((await call("enrollmentStatus", scope)).body.data.state, "available");
        assert.equal((await call("startEnrollment", { ...start, sourceSha256: "b".repeat(64) })).code, 409);
        assert.equal((await call("startEnrollment", { ...start, consent: "declined" })).code, 400);
        assert.equal(uploadCount, 0);

        const attempts = await Promise.all([call("startEnrollment", start), call("startEnrollment", start)]);
        assert(attempts.every(result => result.code === 200 && result.body.data.state === "submitting"), JSON.stringify(attempts));
        assert.equal(attempts[0].body.data.id, attempts[1].body.data.id);
        assert.equal(baselineReads, 2);
        assert.equal(uploadCount, 1);
        status = 2;
        modelType = 5;
        assert.equal((await call("enrollmentStatus", scope)).body.data.state, "submitting");
        createdAt = Date.now();
        modelType = 1;
        assert.equal((await call("enrollmentStatus", scope)).body.data.state, "submitting");
        modelType = 5;
        const { body: { data: ready } } = await call("enrollmentStatus", scope);
        assert.equal(ready.state, "ready");
        assert.deepEqual(Object.keys(ready).sort(), ["id", "state"]);
        const profiles = await call("list", { directory });
        assert.equal(profiles.body.data[0].id, ready.id);

        const synthesis = { directory, profileId: ready.id, taskId: randomUUID(), segments: [edited], resultFormat: "asset" };
        const audio = await call("synthesize", synthesis);
        assert.equal(audio.code, 200, JSON.stringify(audio.body));
        assert.equal(audio.body.data.mimeType, "audio/wav");
        assert.equal(audio.body.data.duration, 1);
        assert.equal(synthesisCount, 1);
        const rendered = await post("/api/mashup/runs/render", { directory, segments: [
          { videoPath: materialPath, audioPath: audio.body.data.path, text: edited },
        ] });
        assert.equal(rendered.code, 200, JSON.stringify(rendered.body));
        assert.ok(Math.abs(rendered.body.data.duration - 1) < 0.04);
        const captions = await readFile(join(directory, rendered.body.data.captionsPath), "utf8");
        assert.ok(captions.includes("00:00:00.000 --> 00:00:01.000\\n" + edited), captions);
        const output = Bun.spawnSync(["ffmpeg", "-v", "error", "-i", join(directory, rendered.body.data.path),
          "-map", "0:v:0", "-map", "0:a:0", "-f", "null", "-"]);
        assert.equal(output.exitCode, 0, output.stderr.toString());
        const samples = Bun.spawnSync(["ffmpeg", "-v", "error", "-ss", "0.2", "-i", join(directory, rendered.body.data.path),
          "-t", "0.2", "-map", "0:a:0", "-ac", "1", "-ar", "24000", "-f", "s16le", "-"]);
        assert.equal(samples.exitCode, 0, samples.stderr.toString());
        let crossings = 0;
        for (let byte = 2; byte < samples.stdout.length; byte += 2) {
          if (samples.stdout.readInt16LE(byte - 2) <= 0 && samples.stdout.readInt16LE(byte) > 0) crossings++;
        }
        assert.ok(Math.abs(crossings - 132) < 5, "成片包含新配音（660 Hz），实际过零数：" + crossings);

        delete process.env.TOONFLOW_REFERENCE_VOICE_SLOTS;
        assert.equal(await profileDb.writeVoiceCloneProfile(alias, 0), false);
        modifyLegacyAlias(\`INSERT INTO multiTenantVoiceCloneProfile
          (id, ownerId, workspaceHash, name, provider, speakerId, modelRouteId, authorizationSource, sampleReference, authorizedAt, readyAt, revokedAt, revision)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)\`, Object.values(alias));
        const aliasedSynthesis = { directory: otherDirectory, profileId: alias.id, taskId: randomUUID(), segments: ["修改后的文案"] };
        assert.deepEqual((await call("list", { directory: otherDirectory }, otherToken)).body.data, []);
        assert.equal((await call("synthesize", aliasedSynthesis, otherToken)).code, 403);
        const revoke = { ...scope, id: ready.id };
        assert.equal((await call("enrollmentStatus", scope, otherToken)).code, 403);
        assert.equal((await call("revokeEnrollment", revoke, otherToken)).code, 403);
        assert.equal((await call("revokeEnrollment", revoke)).body.data.state, "revoked");
        assert.deepEqual((await call("list", { directory })).body.data, []);
        assert.equal((await call("startEnrollment", start)).body.data.state, "revoked");
        assert.equal((await call("synthesize", { ...synthesis, taskId: randomUUID() })).code, 410);
        assert.equal((await call("synthesize", aliasedSynthesis, otherToken)).code, 403);
        assert.equal(uploadCount, 1);
        assert.equal(synthesisCount, 1);
        console.log("Reference voice enrollment verified");
      } finally {
        http.close();
        await profileDb.close();
      }
      process.exit(0);
    `], { cwd: server, env: { ...process.env, NODE_ENV: "production", TOONFLOW_DATA_DIR: root, TOONFLOW_PROJECT_QUOTA_ROOT: "" },
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 40000 });
    expect(output).toContain("Reference voice enrollment verified");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 45000);

test("OpenAI image editing forwards sixteen references and rejects seventeen", () => {
  const workspace = fileURLToPath(new URL("../../../../../", import.meta.url));
  const output = execFileSync(process.execPath, ["-e", `
    const token = "local-gateway-fixture-token-at-least-32";
    process.env.OPENAI_IMAGE_GATEWAY_TOKEN = token;
    process.env.OPENAI_API_KEY = "local-upstream-fixture";
    const nativeServe = Bun.serve;
    let gateway;
    Bun.serve = options => gateway = nativeServe({ ...options, port: 0 });
    const nativeFetch = globalThis.fetch;
    const received = [];
    globalThis.fetch = async (input, options) => {
      if (String(input) !== "https://api.openai.com/v1/images/edits") throw Error("unexpected upstream endpoint");
      received.push(JSON.parse(options.body).images.length);
      return Response.json({ data: [{ b64_json: "iVBORw0KGgoAAAAB" }] }, { headers: { "x-request-id": "req_fixture" } });
    };
    await import("./deploy/imageGateway/index.ts");
    const { default: adapter } = await import("./packages/providers/src/media/openaiImage.ts");
    const image = { type: "base64", data: "iVBORw0KGgoAAAAB", mimeType: "image/png" };
    const request = { model: "gpt-image-2.5-sunburst", prompt: "参考图验收", size: "1K", ratio: "1:1" };
    const requestGateway = (path, options) => {
      const headers = new Headers(options.headers);
      headers.set("x-client-request-id", crypto.randomUUID());
      return nativeFetch(new URL(path, gateway.url), { ...options, headers });
    };
    const context = {
      config: { gatewayUrl: "https://gateway.example.test/", apiKey: token },
      tool: { fetch: (url, options) => requestGateway(url.pathname, options) },
    };
    try {
      const result = await adapter.generateImage.call(context, { ...request, images: Array(16).fill(image) });
      if (result[0]?.mimeType !== "image/png") throw Error("未收到图片结果");
      const tooMany = Array(17).fill({ image_url: "data:image/png;base64," + image.data });
      const rejected = await requestGateway("/v1/images/edits", {
        method: "POST",
        headers: { authorization: "Bearer " + token, "content-type": "application/json" },
        body: JSON.stringify({ model: request.model, prompt: request.prompt, size: "1024x1024", quality: "medium", output_format: "png", n: 1, images: tooMany }),
      });
      if (rejected.status !== 400 || !JSON.stringify(await rejected.json()).includes("16")) throw Error("网关没有明确拒绝第十七张图");
      let error = "";
      try { await adapter.generateImage.call(context, { ...request, images: Array(17).fill(image) }); }
      catch (cause) { error = cause.message; }
      if (!error.includes("16")) throw Error("适配器没有明确拒绝第十七张图");
      console.log(JSON.stringify(received));
    } finally {
      gateway.stop(true);
    }
  `], { cwd: workspace, encoding: "utf8", timeout: 10000 });
  expect(output.trim().split("\n").at(-1)).toBe("[16]");
});

test("staff canvas generates images, analyzes and edits videos, and exports 100 authorized uploads", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "toonflowCanvasBrowser")));
  const project = { directory: join(root, "workspaces", "studio"), name: "既有画布", lastOpenedAt: Date.now() };
  const downloads = join(root, "downloads");
  const build = fileURLToPath(new URL("../../../../../build/", import.meta.url));
  const originalFetch = globalThis.fetch;
  const originalConsoleError = console.error;
  const previousEnvironment = Object.fromEntries([
    "NODE_ENV", "TOONFLOW_DATA_DIR", "TOONFLOW_PROJECT_QUOTA_ROOT", "TOONFLOW_TRUSTED_CANVAS_BETA", "TOONFLOW_BACKGROUND_BETA",
    "TOONFLOW_STAFF_ACCESS_ORIGIN", "TOONFLOW_STAFF_ACCESS_ISSUER", "TOONFLOW_STAFF_ACCESS_AUDIENCE",
    "TOONFLOW_LOCAL_ASR_EXECUTABLE", "TOONFLOW_LOCAL_ASR_MODEL",
  ].map(key => [key, process.env[key]]));
  let server: ReturnType<typeof createServer> | undefined;
  let browser: Awaited<ReturnType<typeof import("puppeteer-core").launch>> | undefined;
  try {
    console.error = (...args: unknown[]) => {
      const [error] = args;
      // Each upload ensures these directories exist, and the client handles this response.
      if (error instanceof Error && "status" in error && error.status === 403
        && ["当前账号没有该组织权限", "长视频换背景尚未在此环境开放"].includes(error.message)) return;
      if (error instanceof Error && "code" in error && error.code === "EEXIST" && "path" in error
        && (error.path === join(project.directory, "assets") || error.path === join(project.directory, "assets", "mashup"))) return;
      originalConsoleError(...args);
    };
    await mkdir(project.directory, { recursive: true });
    await mkdir(downloads);
    const ffmpeg = (...args: string[]) => execFileSync("ffmpeg", ["-nostdin", "-loglevel", "error", ...args]);
    const groups = [
      { name: "A", color: "red", duration: "0.25" },
      { name: "B", color: "blue", duration: "0.50" },
    ].map(({ name, color, duration }) => {
      const files = Array.from({ length: 10 }, (_, index) => {
        const path = join(root, `${name}${String(index + 1).padStart(2, "0")}.mp4`);
        const hevc = name === "A" && index === 0;
        const codec = hevc
          ? ["-c:v", "libx265", "-tag:v", "hvc1", "-x265-params", "log-level=error:pools=none:frame-threads=1"]
          : ["-c:v", "libx264"];
        const audio = hevc ? ["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000", "-c:a", "aac"] : [];
        ffmpeg("-f", "lavfi", "-i", `color=${color}:size=64x64:rate=12`, ...audio, "-vf",
          `drawbox=x=${index * 4}:y=0:w=4:h=12:color=white:t=fill`, "-t", duration, ...codec, "-bf", "0", path);
        return path;
      });
      return { name, files };
    });
    await mkdir(join(project.directory, "assets"));
    const sceneSource = "assets/threeShots.mp4";
    ffmpeg(...["red", "lime", "red"].flatMap(color => ["-f", "lavfi", "-i", `color=${color}:size=64x64:rate=12:duration=1`]),
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=3", "-filter_complex", "[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]",
      "-map", "[v]", "-map", "3:a", "-c:a", "aac", "-c:v", "libx264", "-bf", "0", join(project.directory, sceneSource));
    const png = ffmpeg("-f", "lavfi", "-i", "color=red:size=64x64", "-frames:v", "1", "-c:v", "png", "-threads", "1", "-f", "image2pipe", "pipe:1");
    const referenceImages = ["referenceImageA", "referenceImageB"];
    for (const id of referenceImages) await writeFile(join(project.directory, "assets", id + ".png"), png);
    const sourceVideoBytes = await readFile(join(project.directory, sceneSource));
    const replacementVideo = ffmpeg("-f", "lavfi", "-i", "color=purple:size=64x64:rate=12:duration=3",
      "-c:v", "libx264", "-bf", "0", "-movflags", "frag_keyframe+empty_moov", "-f", "mp4", "pipe:1");
    await mkdir(join(root, "providers"));
    await writeFile(join(root, "providers", "volcengineTts.ts"), await readFile(join(build, "../packages/providers/src/media/volcengineTts.ts")));
    const voiceRequests: { text: string; voice: string }[] = [];
    const audioFixtures = [0.55, 0.85].map((duration, index) => ffmpeg("-f", "lavfi", "-i",
      `sine=frequency=${320 + index * 160}:sample_rate=48000:duration=${duration}`,
      "-codec:a", "libmp3lame", "-b:a", "64k", "-f", "mp3", "pipe:1").toString("base64"));
    await writeFile(join(root, "providers", "fixtureMedia.ts"), `
      export default {
        id: "fixtureMedia", label: "离线模型",
        models: [
          { id: "fixture-image", label: "离线图片", type: "image", mode: ["text", "singleImage"], imageSizes: ["1K"], imageRatios: ["1:1"], maxReferenceImages: 1 },
          { id: "fixture-image-two", label: "双图验收模型", type: "image", mode: ["text", "multiReference"], imageSizes: ["1K"], imageRatios: ["1:1"], maxReferenceImages: 2 },
          { id: "fixture-video", label: "离线视频", type: "video", mode: [["imageReference:1", "videoReference:1"]],
            durationResolutionMap: [{ duration: [3], resolution: ["720P"] }] },
          { id: "wan3.0-video", label: "离线万相 3.0", type: "video",
            mode: ["text", "endFrameOptional", ["imageReference:10", "videoReference:5", "audioReference:5"]] }
        ],
        async generateImage(request) {
          if (request.model === "fixture-image-two") {
            if (request.images?.length !== 2 || request.images.some(image => image.mimeType !== "image/png")) throw Error("未收到两张参考图");
          } else if (request.model !== "fixture-image") throw Error("图片模型不匹配");
          if (request.prompt !== "一张红色背景图" && (!request.prompt.includes("设计新的场景背景") || request.images?.[0]?.mimeType !== "image/png")) throw Error("缺少用于换背景的参考帧");
          return [{ type: "base64", data: "${png.toString("base64")}", mimeType: "image/png", mediaType: "image" }];
        },
        async generateVideo(request) {
          if (request.model !== "fixture-video" || request.duration !== 3 ||
            request.images?.[0]?.data !== "${png.toString("base64")}" || request.videos?.[0]?.data !== "${sourceVideoBytes.toString("base64")}") {
            throw Error("换背景未收到原视频和已选背景图");
          }
          return [{ type: "base64", data: "${replacementVideo.toString("base64")}", mimeType: "video/mp4", mediaType: "video" }];
        }
      };
    `);
    const videoNodes = await Promise.all(groups.map(async ({ name, files }, index) => {
      const url = `assets/${name}.mp4`;
      await writeFile(join(project.directory, url), await readFile(files[name === "A" ? 1 : 0]!));
      return { id: name, type: "remote-videoNode", position: { x: 350 + index * 320, y: 1000 },
        data: { label: name, outputs: { video: { dataType: "VIDEO", value: { url, mimeType: "video/mp4" } } } } };
    }));
    await mkdir(join(root, "assets"), { recursive: true });
    const mashupAssetNames = ["文案混剪画面一.mp4", "文案混剪画面二.mp4"];
    for (const [index, name] of mashupAssetNames.entries()) {
      const original = videoNodes[index]?.data.outputs.video.value.url;
      if (!original) throw new Error("文案混剪验收素材缺失");
      await writeFile(join(root, "assets", name), await readFile(join(project.directory, original)));
    }
    const skillSourcePath = "assets/skillSource/content.md";
    await mkdir(join(project.directory, "assets", "skillSource"));
    await writeFile(join(project.directory, skillSourcePath), "上游素材");
    const canvas = join(project.directory, "画布.json");
    const skillModelIds = ["gpt-6.1-terra", "gpt-6.1-sol", "gpt-6.2-sol"];
    const outputTitles = ["痛点一", "痛点二", "痛点三"];
    const painPoints = ["油污反复刷", "清洁气味刺鼻", "清洁后还有残留"];
    await writeFile(canvas, JSON.stringify({
      toonflowCanvas: true,
      nodes: [
        { id: "mashup", type: "remote-mashupNode", position: { x: 90, y: 90 }, data: { mashup: {
          groups: groups.map(({ name }) => ({ name, clips: [] })), limit: 100,
        } } },
        { id: "qianchuan", type: "remote-qianchuanUploadNode", position: { x: 480, y: 90 }, data: {} },
        ...videoNodes,
        { id: "skillSource", type: "remote-textNode", position: { x: 30, y: 1300 },
          data: { textPath: skillSourcePath } },
        { id: "skill", type: "remote-skillNode", position: { x: 1970, y: 110 }, data: {} },
        { id: "painSkill", type: "remote-skillNode", position: { x: 2390, y: 110 },
          data: { instructions: "按样稿提取痛点", workspaceSkill: { name: "pain-points", outputTitles } } },
        { id: "scriptEditor", type: "remote-scriptEditorNode", position: { x: 1970, y: 620 }, data: {} },
        ...referenceImages.map((id, index) => ({
          id, type: "remote-imageNode", position: { x: 1550 + 200 * index, y: 650 },
          data: { outputs: { image: { dataType: "IMAGE", value: { url: "assets/" + id + ".png", mimeType: "image/png" } } } },
        })),
        { id: "concat", type: "remote-videoConcatNode", position: { x: 850, y: 550 }, data: { videoConcat: { segmentCount: 2 } } },
        { id: "backgroundSource", type: "remote-videoNode", position: { x: 1240, y: 570 },
          data: { outputs: { video: { dataType: "VIDEO", value: { url: sceneSource, mimeType: "video/mp4",
            revision: createHash("sha256").update(sourceVideoBytes).digest("hex") } } } } },
        { id: "analysis", type: "remote-frameAnalysisNode", position: { x: 1240, y: 115 },
          data: { frameAnalysis: { source: { url: sceneSource, mimeType: "video/mp4" }, aiEnabled: false, aiModel: JSON.stringify(["backgroundFixture", "qwen3.7-plus"]) } } },
        { id: "imageGeneration", type: "remote-imageGenerationNode", position: { x: 850, y: 90 },
          data: { prompt: "一张红色背景图", promptModel: [[{ type: "Write", text: "一张红色背景图" }]],
            model: JSON.stringify(["fixtureMedia", "fixture-image"]), ratio: "1:1" } },
        { id: "wanGeneration", type: "remote-videoGenerationNode", position: { x: 1700, y: 300 },
          data: { model: JSON.stringify(["fixtureMedia", "wan3.0-video"]) } },
      ],
      edges: [
        { id: "skillInput", source: "skillSource", sourceHandle: "text", target: "skill", targetHandle: "in" },
        { id: "painSkillInput", source: "skillSource", sourceHandle: "text", target: "painSkill", targetHandle: "in" },
        { id: "batch", source: "mashup", sourceHandle: "videos", target: "qianchuan", targetHandle: "videos" },
        { id: "analysisInput", source: "backgroundSource", sourceHandle: "video", target: "analysis", targetHandle: "in" },
        { id: "scriptVoiceReference", source: "backgroundSource", sourceHandle: "video", target: "scriptEditor", targetHandle: "video" },
        { id: "wanImage", source: "imageGeneration", sourceHandle: "image", target: "wanGeneration", targetHandle: "in" },
        { id: "wanVideo", source: "backgroundSource", sourceHandle: "video", target: "wanGeneration", targetHandle: "in" },
        ...videoNodes.map(({ id }, index) => ({ id: "segment" + index, source: id, sourceHandle: "video", target: "concat", targetHandle: "segment" + index })),
        ...referenceImages.map(id => ({ id: "link" + id, source: id, sourceHandle: "image", target: "imageGeneration", targetHandle: "in" })),
      ],
      viewport: { x: 0, y: 0, zoom: 0.8 },
    }));
    const dashScopeHost = "dashscope.aliyuncs.com";
    const reviewModel = "qwen3.7-plus";
    const alternateModel = "qwen3.7-max";
    const budgetProviders = [
      { id: "backgroundFixture", apiUrl: `https://${dashScopeHost}/compatible-mode/v1`, models: [reviewModel, alternateModel, ...skillModelIds] },
      { id: "proxyFixture", apiUrl: `https://${dashScopeHost}.example.test/v1`, models: [reviewModel] },
      { id: "insecureFixture", apiUrl: `http://${dashScopeHost}/compatible-mode/v1`, models: [reviewModel] },
    ];
    await writeFile(join(root, "settings.json"), JSON.stringify({ settings: {
      mediaProviderConfigs: { volcengineTts: { appId: "fixture-app", accessKey: "fixture-access" } },
      customProviders: budgetProviders.map(provider => ({
        ...provider, label: provider.id, apiKey: "offline-fixture", protocol: "openai-completions",
        models: provider.models.map(id => ({ id, label: id })),
      })),
      multiTenantEnabled: false, helloCompleted: true, ui: { language: "zh-CN", startupAnimation: false },
      privacy: { dataCollectionEnabled: false }, stores: { "toonflow.projectList": { project, projectList: [project] } },
    } }));

    const keyPath = join(root, "key.pem"), certPath = join(root, "cert.pem");
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-sha256", "-days", "1", "-subj", "/CN=127.0.0.1", "-keyout", keyPath, "-out", certPath], { stdio: "ignore" });
    const gateway = express();
    server = createServer({ key: await readFile(keyPath), cert: await readFile(certPath) }, gateway).listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw Error("缺少浏览器验收端口");
    const origin = `https://127.0.0.1:${address.port}`;
    const issuer = "https://staff-fixture.cloudflareaccess.com", audience = "a".repeat(64), kid = "fixture-key";
    Object.assign(process.env, { NODE_ENV: "production", TOONFLOW_DATA_DIR: root, TOONFLOW_STAFF_ACCESS_ORIGIN: origin,
      TOONFLOW_STAFF_ACCESS_ISSUER: issuer, TOONFLOW_STAFF_ACCESS_AUDIENCE: audience, TOONFLOW_TRUSTED_CANVAS_BETA: "1" });
    delete process.env.TOONFLOW_PROJECT_QUOTA_ROOT;
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const wall = Math.floor(Date.now() / 1000);
    const base64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const staff = new Map(["owner", "member", "outsider"].map(identity => {
      const claims = base64({ alg: "RS256", kid }) + "." + base64({
        type: "app", iss: issuer, aud: [audience], sub: identity, email: identity + "@example.test", iat: wall, nbf: wall, exp: wall + 300,
      });
      return [identity, { cookie: randomUUID(), assertion: `${claims}.${sign("RSA-SHA256", Buffer.from(claims), privateKey).toString("base64url")}` }];
    }));
    const uploads = new Map<string, Buffer>();
    const ownerToken = "local-shared-fixture";
    const advertiserId = "1234567890123456789";
    const prepareResponses: number[] = [];
    const nativeDownloads: number[] = [];
    const nativeDownloadPaths: string[] = [];
    const backgroundAssignments = [
      { shot: 1, referenceShot: 1, evidence: "同一红色墙面" },
      { shot: 2, referenceShot: null, evidence: "可见信息不足" },
      { shot: 3, referenceShot: 1, evidence: "同一红色墙面" },
    ];
    const group = { shots: [3, 1], evidence: "同一红色墙面" };
    const backgroundReplies = [
      { groups: [{ ...group, shots: [] }], uncertain: [1, 2, 3] },
      { groups: [group], uncertain: [] },
      { groups: [group], uncertain: [2, 3] },
      { groups: [group], uncertain: [2] },
    ];
    let backgroundRequests = 0;
    let ordinaryWeb = false;
    let modelCatalogUnavailable = false;
    const swapRequests: { operation: string; body: Record<string, unknown> }[] = [];
    let swapFixture: { cuts: number[]; output: string } | undefined;
    let trimReview: { request: { directory: string; operationId: string; source: string; start: number; end: number }; state: "notFound" | "queued" | "ready" } | undefined;
    let trimChecks = 0;
    let trimSubmissions = 0;
    let dropUploadReceipt = false;
    let droppedUploadReceipts = 0;
    gateway.use((req, res, next) => {
      if (ordinaryWeb) res.locals.multiTenantWeb = true;
      for (const { cookie, assertion } of staff.values()) {
        if (req.get("cookie")?.split("; ").includes(`fixtureAccess=${cookie}`)) req.headers["cf-access-jwt-assertion"] = assertion;
      }
      if (req.method === "POST" && req.path === "/api/workspaces/files/prepareMashupZip") {
        res.once("finish", () => prepareResponses.push(res.statusCode));
      }
      if (ordinaryWeb && req.method === "POST" && req.path === "/api/ffmpeg/trim") trimSubmissions++;
      if (dropUploadReceipt && req.method === "PUT" && req.path === "/api/workspaces/files/write"
        && typeof req.query.path === "string" && req.query.path.startsWith("assets/uploadForScript/")) {
        const end = res.end;
        res.end = function (...args: unknown[]) {
          if (res.statusCode !== 200) return Reflect.apply(end, this, args);
          dropUploadReceipt = false;
          droppedUploadReceipts++;
          return res.destroy();
        };
      }
      if (req.method === "GET" && req.path === "/api/workspaces/files/mashupZip") {
        nativeDownloadPaths.push(req.originalUrl);
        const index = nativeDownloads.push(0) - 1;
        res.once("finish", () => { nativeDownloads[index] = res.statusCode; });
      }
      next();
    });
    gateway.post("/api/ffmpeg/trim/status", express.json(), (request, response, next) => {
      if (!ordinaryWeb || !trimReview) return next();
      if (!Object.entries(trimReview.request).every(([key, value]) => request.body?.[key] === value)) return response.sendStatus(409);
      trimChecks++;
      const nodeId = trimReview.request.operationId;
      const data = trimReview.state === "queued" ? { status: "pending", phase: "queued" }
        : trimReview.state === "ready" ? { status: "ready", nodeId, outputPath: `assets/${nodeId}/video.mp4` }
          : { status: "notFound" };
      return response.json({ code: 200, data });
    });
    gateway.get("/api/ai/models", (_request, response) => {
      if (modelCatalogUnavailable) return response.status(503).json({ code: 503, message: "模型目录暂不可用" });
      return response.json({ code: 200, data: [{
        providerId: "backgroundFixture", providerLabel: "验收", label: "背景模型", modelId: reviewModel, protocol: "openai-completions",
      }, ...skillModelIds.map(modelId => ({
        providerId: "backgroundFixture", providerLabel: "验收", label: modelId, modelId, protocol: "openai-completions",
      }))] });
    });
    gateway.get("/api/ai/media/models", (_request, response, next) => {
      if (!swapFixture) return next();
      return response.json({ code: 200, data: [{
        providerId: "multiTenant", modelId: "fixture-swap", label: "换品验收模型", type: "video",
        mode: [["imageReference:1", "videoReference:1"]],
      }] });
    });
    gateway.post("/api/ai/media/background/:operation", express.json(), (request, response, next) => {
      const operation = String(request.params.operation);
      if (!swapFixture || operation === "analyze") return next();
      const { cuts, output } = swapFixture;
      const confirmed = swapRequests.some(entry => entry.operation === "confirm");
      swapRequests.push({ operation, body: request.body });
      const stage = operation === "finish" ? "completed" : operation === "confirm" || confirmed ? "confirmed" : "prepared";
      const parts = cuts.slice(1).map((endSeconds, index) => ({
        startSeconds: cuts[index], endSeconds,
        state: stage === "prepared" ? "pending" : "succeeded",
        ...(stage !== "prepared" ? { resultPath: output } : {}),
      }));
      return response.json({ code: 200, data: {
        jobId: request.body.jobId, stage, parts, ...(stage === "completed" ? { resultPath: output } : {}),
      } });
    });
    let allowBatchFixture = false;
    let batchRenderRequests = 0;
    const sourceRevision = createHash("sha256").update(sourceVideoBytes).digest("hex");
    const batchClips = ["红色开场", "绿色卖点", "红色收尾"].map((description, index) => ({
      id: randomUUID(), description, tags: [description], sourcePath: sceneSource,
      startMs: index * 1000, endMs: (index + 1) * 1000,
    }));
    const batchScripts = [["红色抓眼开场", "绿色卖点一次看清"], ["从红色画面开始", "看绿色片段的细节"]];
    const analysisSegments = [
      { role: "hook", text: "你的阳台也总是一团乱吗？" },
      { role: "pain", text: "扫把没有地方放。每次开门它都倒下来。" },
      { role: "pain", text: "湿抹布一直晾不干。" },
      { role: "pain", text: "花盆挡住了门。" },
      { role: "pain", text: "小工具一转身就找不到。" },
      { role: "pain", text: "下雨时地上又湿又滑。" },
      { role: "cta", text: "现在点开收纳清单，先整理一小块。" },
    ];
    const analysisScript = analysisSegments.map(segment => segment.text).join(" ");
    const originalScript = "三秒抓住注意力\n你是否也被反复返工困扰";
    const shortAnalysis = [
      { role: "hook", text: "三秒抓住注意力" },
      { role: "pain", text: "你是否也被反复返工困扰" },
    ];
    let analysisRequests = 0;
    gateway.get("/api/mashup/materials/productClips", (request, response, next) => {
      if (!allowBatchFixture) return next();
      expect(request.query).toMatchObject({ productId: "批量验收", directory: project.directory });
      return response.json({ code: 200, data: { clips: batchClips, truncated: false } });
    });
    gateway.post("/api/mashup/runs/create", express.json(), (request, response, next) => {
      if (!allowBatchFixture) return next();
      expect(request.body.selectedMaterialIds.length).toBeGreaterThanOrEqual(2);
      return response.json({ code: 200, data: { id: request.body.id } });
    });
    gateway.post("/api/mashup/runs/plan", express.json(), (request, response, next) => {
      if (!allowBatchFixture) return next();
      const { mode, segments, scripts, clipIds } = request.body;
      const fixedScript = mode === "fixedScript";
      if (!fixedScript) expect(clipIds).toEqual(batchClips.slice(0, 2).map(clip => clip.id));
      const variants = [0, 1].map(version => ({
        shots: (fixedScript ? segments : scripts[version]).map((segment: { id: string; text: string }, index: number) => {
          const clip = batchClips[fixedScript && version === 1 && index === 0 ? 2 : index];
          return { ...segment, clipId: clip.id, videoPath: sceneSource, videoRevision: sourceRevision,
            videoRange: { startMs: clip.startMs, endMs: clip.endMs }, matchedTags: clip.tags };
        }),
      }));
      return response.json({ code: 200, data: { requestedCount: 2, variants } });
    });
    gateway.post("/api/mashup/runs/render", (_request, response, next) => {
      if (!allowBatchFixture || ++batchRenderRequests !== 4) return next();
      return response.status(503).json({ code: 503, message: "回归测试：片段渲染暂时失败" });
    });
    const sentReasoningBudgets: unknown[] = [];
    const approvedVoiceId = randomUUID();
    let approvedVoiceAvailable = false;
    const voiceReferenceRequests: string[] = [];
    const voiceEnrollmentStarts: string[] = [];
    const cloneRequests: string[] = [];
    gateway.post("/api/ai/media/voiceClone/enrollmentStatus", express.json(), (request, response) => {
      expect(request.body).toEqual({ directory: project.directory, sourceSha256: createHash("sha256").update(sourceVideoBytes).digest("hex") });
      voiceReferenceRequests.push(request.body.sourceSha256);
      return response.json({ code: 200, data: { state: "available" } });
    });
    gateway.post("/api/ai/media/voiceClone/startEnrollment", express.json(), (request, response) => {
      expect(request.body).toEqual({ directory: project.directory, sourcePath: sceneSource,
        sourceSha256: createHash("sha256").update(sourceVideoBytes).digest("hex"), consent: "reference-voice-volcengine-v1" });
      voiceEnrollmentStarts.push(request.body.sourcePath);
      return response.json({ code: 200, data: { id: approvedVoiceId, state: "submitting" } });
    });
    gateway.post("/api/ai/media/voiceClone/list", express.json(), (request, response) => {
      expect(request.body).toEqual({ directory: project.directory });
      return response.json({ code: 200, data: approvedVoiceAvailable ? [{ id: approvedVoiceId, revision: 2, name: "验收专用已授权音色" }] : [] });
    });
    gateway.post("/api/ai/media/voiceClone/synthesize", express.json(), async (request, response) => {
      expect(request.body.profileId).toBe(approvedVoiceId);
      expect(request.body.directory).toBe(project.directory);
      expect(request.body.resultFormat).toBe("asset");
      expect(Object.keys(request.body).sort()).toEqual(["directory", "profileId", "resultFormat", "segments", "taskId"]);
      expect(request.body.segments).toHaveLength(1);
      const index = cloneRequests.length;
      cloneRequests.push(request.body.segments[0]);
      const file = `assets/authorized-voice-review-${index}.mp3`;
      await writeFile(join(project.directory, file), Buffer.from(audioFixtures[index], "base64"));
      return response.json({ code: 200, data: { path: file, mimeType: "audio/mpeg", duration: [0.55, 0.85][index] } });
    });
    const { createApp } = await import("../../app");
    gateway.use(await createApp({ webRoot: join(build, "web"), nodesRoot: join(build, "nodes"), dataDirectory: root }));
    globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input) === "https://openspeech.bytedance.com/api/v1/tts") {
        const payload = JSON.parse(String(init?.body));
        expect(init?.method).toBe("POST");
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer; fixture-access");
        const data = audioFixtures[voiceRequests.length % audioFixtures.length];
        voiceRequests.push({ text: payload.request.text, voice: payload.audio.voice_type });
        return Response.json({ code: 3000, data });
      }
      if (budgetProviders.some(provider => String(input) === `${provider.apiUrl}/chat/completions`)) {
        if (typeof init?.body !== "string") throw Error("模型请求缺少 JSON 请求体");
        const payload = JSON.parse(init.body);
        let reply: unknown = backgroundReplies.at(-1);
        if (payload.messages.some((message: { content: unknown }) =>
          typeof message.content === "string" && message.content.startsWith("为同一套已锁定的产品画面"))) {
          reply = batchScripts;
        } else if (payload.messages.some((message: { content: unknown }) =>
          typeof message.content === "string" && message.content.includes(analysisSegments[0]!.text))) {
          reply = ++analysisRequests === 1 ? analysisSegments : analysisSegments.slice(0, -1);
        } else if (payload.messages.some((message: { content: unknown }) =>
          typeof message.content === "string" && message.content.includes(shortAnalysis[0]!.text))) {
          reply = shortAnalysis;
        } else if (skillModelIds.includes(payload.model) && payload.messages.some((message: { content: unknown }) =>
          typeof message.content === "string" && message.content.startsWith("按样稿提取痛点"))) {
          expect(payload.messages).toEqual(expect.arrayContaining([
            expect.objectContaining({ role: "system", content: expect.stringContaining(JSON.stringify(outputTitles)) }),
            expect.objectContaining({ role: "user", content: "上游素材" }),
          ]));
          reply = painPoints;
        } else if (skillModelIds.includes(payload.model)) {
          expect(payload.messages).toEqual(expect.arrayContaining([
            expect.objectContaining({ role: "system", content: "生成分镜提纲" }),
            expect.objectContaining({ role: "user", content: "上游素材\n\n补充要求" }),
          ]));
          reply = { text: "分镜提纲" };
        } else {
          sentReasoningBudgets.push(payload.thinking_budget);
        }
        const images = payload.messages.flatMap((message: { content: unknown }) => Array.isArray(message.content)
          ? message.content.filter(part => part.type === "image_url") : []);
        if (images.length) {
          expect(images).toHaveLength(1);
          expect(images[0].image_url.url).toStartWith("data:image/jpeg;base64,");
          const image = Buffer.from(images[0].image_url.url.slice("data:image/jpeg;base64,".length), "base64");
          if (image[0] !== 0xff || image[1] !== 0xd8 || image.length < 1024) throw Error("未收到可读缩略图");
          reply = backgroundReplies[backgroundRequests++];
          if (!reply) throw Error("背景复核不能自动重试");
        }
        const chunk = { id: "budget-fixture", object: "chat.completion.chunk", created: 1, model: payload.model };
        return new Response([
          `data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: { role: "assistant", content: JSON.stringify(reply) }, finish_reason: null }] })}`,
          `data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}`,
          "data: [DONE]",
          "",
        ].join("\n\n"), { headers: { "content-type": "text/event-stream" } });
      }
      if (String(input) === "https://api.oceanengine.com/open_api/2/file/video/ad/") {
        if (!(init?.body instanceof FormData) || init.method !== "POST" || new Headers(init.headers).get("Access-Token") !== ownerToken
          || init.body.get("advertiser_id") !== advertiserId || init.body.get("upload_type") !== "UPLOAD_BY_FILE") {
          throw Error("上传未使用目标账户授权");
        }
        const name = init.body.get("filename"), file = init.body.get("video_file");
        if (typeof name !== "string" || !(file instanceof Blob) || uploads.has(name)) throw Error("重复提交或素材缺失");
        const bytes = Buffer.from(await file.arrayBuffer());
        if (createHash("md5").update(bytes).digest("hex") !== init.body.get("video_signature")) throw Error("素材签名不一致");
        uploads.set(name, bytes);
        return new Response('{"code":0,"data":{"video_id":"fixture-video","material_id":1234567890123456789}}');
      }
      if (String(input) !== `${issuer}/cdn-cgi/access/certs`) throw Error("浏览器回归禁止访问外部服务");
      return Response.json({ keys: [{ ...publicKey.export({ format: "jwk" }), kid, alg: "RS256", use: "sig" }] });
    }, { preconnect: originalFetch.preconnect });

    const { launch } = await import("puppeteer-core");
    browser = await launch({ channel: "chrome", executablePath: process.env.CHROME_BIN,
      args: ["--no-sandbox", "--ignore-certificate-errors", "--lang=zh-CN", "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
      defaultViewport: { width: 2200, height: 1100 } });
    const newPage = async (downloadPath?: string, identity = "owner") => {
      const context = await browser!.createBrowserContext(downloadPath ? { downloadBehavior: { policy: "allow", downloadPath } } : {});
      const page = await context.newPage();
      await page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "reduce" }]);
      await page.setCookie({ url: origin, name: "fixtureAccess", value: staff.get(identity)!.cookie, secure: true, httpOnly: true });
      return { context, page };
    };
    const existing = await newPage();
    await existing.page.goto(`${origin}/#/workspace`, { waitUntil: "domcontentloaded" });
    const organization = await existing.page.evaluate(async (accessToken, advertiser) => {
      async function post(body: unknown) {
        const response = await fetch("/api/ai/media/qianchuan/organizations", {
          method: "POST", headers: { "content-type": "application/json", "x-toonflow-workspace": "1" }, body: JSON.stringify(body),
        });
        if (!response.ok) throw Error(`组织接口返回 ${response.status}: ${await response.text()}`);
        const result: unknown = await response.json();
        if (!result || typeof result !== "object" || !("data" in result)) throw Error("组织接口未返回数据");
        return result.data;
      }
      const created = await post({ action: "createOrganization", name: "已有组织" });
      if (!created || typeof created !== "object" || !("organizations" in created) || !Array.isArray(created.organizations)) throw Error("缺少既有组织");
      const organizationId = created.organizations[0]?.id;
      if (typeof organizationId !== "string") throw Error("缺少既有组织 ID");
      const teamId = created.organizations[0]?.teams[0]?.id;
      await post({ action: "createTeam", organizationId, name: "独立团队" });
      const snapshot = await post({ action: "snapshot" }) as { organizations: { teams: { id: string; name: string }[] }[] };
      const anotherTeam = snapshot.organizations[0]?.teams.find(team => team.name === "独立团队");
      if (!teamId || !anotherTeam) throw Error("缺少团队");
      await post({ action: "addAuthorization", organizationId, name: "独立授权", accessToken: "separate-local-fixture",
        accounts: [{ name: "独立账号", advertiserId: "2", teamId: anotherTeam.id }] });
      const authorized = await post({ action: "addAuthorization", organizationId, name: "离线授权", accessToken,
        accounts: [{ name: "已有千川账号", advertiserId: advertiser, teamId }] });
      if (!authorized || typeof authorized !== "object" || !("organizations" in authorized) || !Array.isArray(authorized.organizations)) throw Error("缺少既有授权");
      const accountId = authorized.organizations[0]?.accounts?.find((account: { name: string }) => account.name === "已有千川账号")?.id;
      if (typeof accountId !== "string") throw Error("缺少已授权账户 ID");
      const invitation = await post({ action: "createInvitation", organizationId, teamId }) as { code: string };
      return { organizationId, accountId, invitation: invitation.code };
    }, ownerToken, advertiserId);
    await existing.page.waitForSelector('button[aria-label="设置"]', { visible: true });
    await existing.page.click('button[aria-label="设置"]');
    await existing.page.waitForSelector('button[aria-label="关于"]', { visible: true });
    await existing.page.click('button[aria-label="关于"]');
    await existing.page.waitForSelector(".about .brandMeta", { visible: true });
    expect(await existing.page.$eval(".about .brandMeta", node => node.textContent?.trim()))
      .toBe(`${canvasRelease.name} v${canvasRelease.version}`);
    await existing.context.close();

    const selectedAccount = `.qianchuanUploadNode .accountInput select option:checked[value=${JSON.stringify(organization.accountId)}]`;
    const selectedOrganization = `.qianchuanUploadNode .accountInput select option:checked[value=${JSON.stringify(organization.organizationId)}]`;
    async function openCanvas(downloadPath?: string) {
      const session = await newPage(downloadPath, "member");
      await session.page.goto(`${origin}/#/workspace`, { waitUntil: "domcontentloaded" });
      await session.page.waitForSelector(".workspacePage:not([inert]) .canvasPanel:not([inert])", { visible: true, timeout: 15000 });
      await session.page.waitForSelector(selectedAccount, { timeout: 15000 });
      expect(await session.page.$(selectedOrganization)).not.toBeNull();
      return session;
    }
    async function postFrom(identity: string, endpoint: string, body: object) {
      const session = await newPage(undefined, identity);
      try {
        await session.page.goto(`${origin}/#/workspace`, { waitUntil: "domcontentloaded" });
        return await session.page.evaluate(async (path, payload) => {
          const response = await fetch("/api/ai/media/qianchuan/" + path, {
            method: "POST", headers: { "content-type": "application/json", "x-toonflow-workspace": "1" }, body: JSON.stringify(payload),
          });
          const result = await response.json() as { data?: unknown };
          return { status: response.status, data: result.data };
        }, endpoint, body);
      } finally {
        await session.context.close();
      }
    }
    const joined = await postFrom("member", "organizations", { action: "joinOrganization", code: organization.invitation });
    expect(joined.status).toBe(200);
    expect(joined.data).toMatchObject({ organizations: [{ role: "member", accounts: [{ id: organization.accountId }] }] });
    const memberOrganizations = (joined.data as { organizations: { accounts: unknown[]; authorizations?: unknown }[] }).organizations;
    expect(memberOrganizations).toHaveLength(1);
    expect(memberOrganizations[0]!.accounts).toHaveLength(1);
    expect(memberOrganizations[0]!.authorizations).toBeUndefined();
    expect((await postFrom("member", "organizations", { action: "createTeam", organizationId: organization.organizationId, name: "越权操作" })).status).toBe(403);
    const outsider = await postFrom("outsider", "organizations", { action: "snapshot" });
    expect(outsider.status).toBe(200);
    expect(outsider.data).toEqual({ organizations: [] });

    async function savedNodeData(id: string) {
      const state = JSON.parse(await readFile(canvas, "utf8"));
      return state.nodes.find((node: { id: string }) => node.id === id)?.data;
    }
    async function waitForSaved<T>(read: () => Promise<T | undefined>, timeout = 5000): Promise<T> {
      const expires = Date.now() + timeout;
      do {
        const result = await read();
        if (result !== undefined) return result;
        await Bun.sleep(50);
      } while (Date.now() < expires);
      throw Error("画布未保存验收产物");
    }
    const generating = await openCanvas();
    const largeOutput = await generating.page.evaluate(async directory => {
      const headers = { "x-toonflow-workspace": "1" };
      const path = "assets/large-output-proof.mp4";
      const uploadId = crypto.randomUUID();
      const chunk = new Uint8Array(16 * 1024 * 1024);
      const total = 200 * 1024 * 1024;
      const write = async (offset: number, declaredSize: number, body: Uint8Array, target = path) => {
        const query = new URLSearchParams({ directory, path: target, exclusive: "true", uploadId, offset: String(offset), total: String(declaredSize) });
        const response = await fetch("/api/workspaces/files/write?" + query, {
          method: "PUT", headers: { ...headers, "content-type": "application/octet-stream" }, body,
        });
        await response.arrayBuffer();
        return response.status;
      };
      const tooLarge = await write(0, 512 * 1024 * 1024 + 1, chunk.subarray(0, 1));
      const nonVideoTooLarge = await write(0, total + 1, chunk.subarray(0, 1), "assets/large-output-proof.bin");
      const first = await write(0, total, chunk);
      const list = await fetch("/api/workspaces/files/list?" + new URLSearchParams({ directory, path: "assets" }), { headers });
      const listed = await list.json() as { data: { entries: { name: string }[] } };
      const partialVisible = listed.data.entries.some(entry => entry.name === "large-output-proof.mp4");
      const rest: number[] = [];
      for (let offset = chunk.byteLength; offset < total; offset += chunk.byteLength) {
        rest.push(await write(offset, total, chunk.subarray(0, total - offset)));
      }
      const final = await fetch("/api/workspaces/files/read?" + new URLSearchParams({ directory, path }), {
        headers: { ...headers, range: "bytes=-1" },
      });
      return { tooLarge, nonVideoTooLarge, first, partialVisible, rest, readStatus: final.status, range: final.headers.get("content-range") };
    }, project.directory);
    expect(largeOutput).toEqual({
      tooLarge: 413, nonVideoTooLarge: 413, first: 200, partialVisible: false, rest: Array(12).fill(200),
      readStatus: 206, range: "bytes 209715199-209715199/209715200",
    });
    await rm(join(project.directory, "assets", "large-output-proof.mp4"));
    await generating.page.setViewport({ width: 4100, height: 3000 });
    const scriptEditorNode = '.vue-flow__node[data-id="scriptEditor"]';
    const editorButton = (label: string) => generating.page.locator(
      `xpath=//div[@data-id="scriptEditor"]//button[normalize-space(.)="${label}"]`,
    );
    const scriptInput = generating.page.locator(scriptEditorNode + ' textarea[id$="-paste"]').setTimeout(10000);
    const rawDraft = scriptEditorNode + ' textarea[aria-label="未分段文案"]';
    const analysisResult = scriptEditorNode + ' [aria-label="文案分析结果"]';
    const analysisTitles = ["钩子", "痛点一", "痛点二", "痛点三", "痛点四", "痛点五", "CTA"];
    type StageNode = { id: string; type: string; data: { label?: string; scriptSegment?: { id: string; text: string } } };
    type StageEdge = { source: string; target: string; sourceHandle: string; targetHandle: string };
    const stages = async (segmentCount: number) => waitForSaved(async () => {
      const graph = JSON.parse(await readFile(canvas, "utf8")) as { nodes: StageNode[]; edges: StageEdge[] };
      const segments = graph.nodes.filter(node => node.type === "remote-scriptSegmentNode");
      const voice = graph.nodes.filter(node => node.type === "remote-scriptVoiceNode");
      const mashup = graph.nodes.filter(node => node.type === "remote-scriptMashupNode");
      if (segments.length !== segmentCount || segments.some(node => !node.data.scriptSegment)
        || voice.length !== 1 || mashup.length !== 1) return;
      return { segments, voice: voice[0]!, mashup: mashup[0]!, edges: graph.edges };
    }, 15000);
    const onCanvas = (nodeId: string) => `.vue-flow__node[data-id=${JSON.stringify(nodeId)}]`;
    async function waitForPointerTarget(page: Awaited<ReturnType<typeof openCanvas>>["page"], selector: string) {
      await page.waitForFunction(selector => {
        const document = Reflect.get(globalThis, "document");
        const target = document.querySelector(selector);
        if (!target) return false;
        const { x, y, width, height } = target.getBoundingClientRect();
        return width > 0 && height > 0 && target.contains(document.elementFromPoint(x + width / 2, y + height / 2));
      }, { timeout: 10000 }, selector);
    }
    const segmentInput = (nodeId: string) => onCanvas(nodeId) + ' textarea[aria-label="段落文案"]';
    await scriptInput.fill(analysisScript);
    await editorButton("使用贴稿").click();
    expect(await generating.page.$eval(rawDraft, element => Reflect.get(element, "value"))).toBe(analysisScript);
    expect(await generating.page.$(scriptEditorNode + " .segments li")).toBeNull();
    expect(await generating.page.$(scriptEditorNode + ' [aria-label="配音方式"]')).toBeNull();
    expect(await generating.page.$(scriptEditorNode + ' [aria-label="文案混剪"]')).toBeNull();
    expect(await generating.page.$eval(scriptEditorNode, element => {
      const source = element.querySelector("details pre");
      const edit = element.querySelector('textarea[aria-label="未分段文案"]');
      return !!source && !!edit && source.getBoundingClientRect().top < edit.getBoundingClientRect().top;
    })).toBe(true);
    await editorButton("分析文案").click();
    await generating.page.waitForSelector(analysisResult, { visible: true, timeout: 5000 });
    expect(await generating.page.$$eval(analysisResult + " article", cards => cards.map(card => ({
      title: card.querySelector("h3")?.textContent?.trim(), text: card.querySelector("p")?.textContent?.trim(),
    })))).toEqual(analysisSegments.map((segment, index) => ({ title: analysisTitles[index], text: segment.text })));
    expect(await generating.page.$eval(analysisResult, region => {
      const button = region.querySelector("button");
      const firstCard = region.querySelector("article");
      return !!button && !!firstCard && button.getBoundingClientRect().bottom <= firstCard.getBoundingClientRect().top;
    })).toBe(true);
    expect(await generating.page.$eval(scriptEditorNode + " details pre", element => element.textContent)).toBe(analysisScript);
    await editorButton("应用分段").click();
    const seven = await stages(7);
    expect(seven.segments.map(node => ({ title: node.data.label, text: node.data.scriptSegment?.text })))
      .toEqual(analysisSegments.map((segment, index) => ({ title: analysisTitles[index], text: segment.text })));
    expect(seven.edges).toEqual(expect.arrayContaining([
      ...seven.segments.map(node => expect.objectContaining({
        source: node.id, sourceHandle: "segment", target: "scriptEditor", targetHandle: "segments",
      })),
      expect.objectContaining({ source: "scriptEditor", sourceHandle: "draft", target: seven.voice.id, targetHandle: "draft" }),
      expect.objectContaining({ source: "scriptEditor", sourceHandle: "draft", target: seven.mashup.id, targetHandle: "draft" }),
      expect.objectContaining({ source: seven.voice.id, sourceHandle: "dubbing", target: seven.mashup.id, targetHandle: "dubbing" }),
    ]));
    for (const [index, node] of seven.segments.entries()) {
      expect(await generating.page.$eval(segmentInput(node.id), element => Reflect.get(element, "value"))).toBe(analysisSegments[index]!.text);
    }
    await editorButton("分析文案").click();
    await generating.page.waitForSelector(scriptEditorNode + ' [role="alert"]', { visible: true, timeout: 5000 });
    expect(await generating.page.$(analysisResult)).toBeNull();
    expect((await stages(7)).segments.map(node => node.id)).toEqual(seven.segments.map(node => node.id));
    expect(analysisRequests).toBe(2);

    await scriptInput.fill(originalScript);
    const scriptBounds = () => generating.page.$eval(scriptEditorNode + " .nodeSkeleton", node => {
      const { left, right } = node.getBoundingClientRect();
      return { left, right, width: node.clientWidth, textarea: node.querySelector("textarea")?.clientWidth ?? 0 };
    });
    await generating.page.locator(scriptEditorNode + " .titleBar").click();
    const originalBounds = await scriptBounds();
    const dragScriptEdge = async (label: string, distance: number) => {
      const handle = await generating.page.waitForSelector(`${scriptEditorNode} button[aria-label="${label}"]`, { visible: true, timeout: 5000 });
      const bounds = await handle?.boundingBox();
      if (!bounds) throw Error(`缺少${label}拖柄`);
      const x = bounds.x + bounds.width / 2;
      const y = bounds.y + bounds.height / 2;
      await generating.page.mouse.move(x, y);
      await generating.page.mouse.down();
      await generating.page.mouse.move(x + distance, y, { steps: 4 });
      await generating.page.mouse.up();
    };
    await dragScriptEdge("从右侧调整节点宽度", 48);
    const rightResized = await scriptBounds();
    expect(Math.abs(rightResized.left - originalBounds.left)).toBeLessThan(2);
    expect(rightResized.right - originalBounds.right).toBeGreaterThan(40);
    await dragScriptEdge("从左侧调整节点宽度", -48);
    const leftResized = await scriptBounds();
    expect(Math.abs(leftResized.right - rightResized.right)).toBeLessThan(2);
    expect(rightResized.left - leftResized.left).toBeGreaterThan(40);
    expect(leftResized.textarea - originalBounds.textarea).toBeGreaterThan(80);
    generating.page.once("dialog", dialog => void dialog.accept());
    await editorButton("使用贴稿").click();
    await generating.page.waitForSelector(rawDraft, { visible: true, timeout: 5000 });
    await editorButton("分析文案").click();
    await generating.page.waitForSelector(analysisResult, { visible: true, timeout: 5000 });
    await editorButton("应用分段").click();
    const two = await stages(2);
    expect(two.voice.id).toBe(seven.voice.id);
    expect(two.mashup.id).toBe(seven.mashup.id);
    const [hookNode, painNode] = two.segments;
    if (!hookNode?.data.scriptSegment || !painNode?.data.scriptSegment) throw Error("缺少两个独立文案节点");
    const scriptIds = [painNode.data.scriptSegment.id, hookNode.data.scriptSegment.id];
    await generating.page.locator(segmentInput(painNode.id)).fill("别再把时间浪费在反复返工上");
    await generating.page.locator(scriptEditorNode + " .segmentOrder summary").click();
    await generating.page.locator(scriptEditorNode + ' button[aria-label="上移段落"]:not([disabled])').click();
    await generating.page.locator(`xpath=//div[@data-id="scriptEditor"]//button[normalize-space(.)="保存画布"]`).click();
    const savedScript = await waitForSaved(async () => {
      const saved = await savedNodeData("scriptEditor");
      const draft = saved?.outputs?.draft?.value;
      return draft?.segments?.[0]?.text === "别再把时间浪费在反复返工上" ? saved : undefined;
    });
    expect(savedScript.scriptEditor.originalText).toBe(originalScript);
    expect(savedScript.outputs.draft.value.segments.map((segment: { id: string }) => segment.id)).toEqual(scriptIds);
    async function openStagesCanvas() {
      const session = await openCanvas();
      await session.page.setViewport({ width: 4100, height: 3000 });
      return session;
    }
    const reopenedScript = await openStagesCanvas();
    await reopenedScript.page.waitForSelector(segmentInput(painNode.id), { visible: true, timeout: 5000 });
    expect(await reopenedScript.page.$eval(segmentInput(painNode.id), node => Reflect.get(node, "value"))).toBe("别再把时间浪费在反复返工上");
    expect(await reopenedScript.page.$eval(segmentInput(hookNode.id), node => Reflect.get(node, "value"))).toBe(shortAnalysis[0]!.text);
    expect(await reopenedScript.page.$eval(scriptEditorNode + " details pre", node => node.textContent)).toBe(originalScript);
    await reopenedScript.context.close();
    const voiceNode = onCanvas(two.voice.id);
    const productNode = onCanvas(two.mashup.id);
    const voiceModelSelector = voiceNode + ' select[aria-label="配音模型"]';
    const voiceSelector = voiceNode + ' select[aria-label="预设音色"]';
    const voicePlayback = voiceNode + ' select[aria-label="分段试听"]';
    const voiceButton = `xpath=//div[@data-id="${two.voice.id}"]//button[normalize-space(.)="生成分段试听" and not(@disabled)]`;
    const player = voiceNode + ' .voicePlayback audio';
    const voiceSegments = async () => generating.page.$$eval(voicePlayback + " option", options => options.map(option => option.getAttribute("value")!));
    const listen = async (index: number, expectedDuration: number) => {
      const segmentIds = await voiceSegments();
      expect(segmentIds).toEqual(scriptIds);
      await generating.page.select(voicePlayback, segmentIds[index]!);
      await generating.page.waitForFunction((selector, duration, index) => {
        const element = Reflect.get(globalThis, "document").querySelector(selector);
        return element?.tagName === "AUDIO" && element.getAttribute("aria-label") === `试听第 ${index + 1} 段`
          && Math.abs(element.duration - duration) < 0.09;
      }, { timeout: 10000 }, player, expectedDuration, index);
      expect(await generating.page.$eval(player, element => element.getAttribute("src"))).toBeTruthy();
    };
    const createVoicePreview = async () => {
      const trigger = await generating.page.waitForSelector(voiceButton, { visible: true, timeout: 10000 });
      if (!trigger) throw Error("找不到分段试听按钮");
      const clickTarget = await trigger.evaluate(button => {
        const { left, top, width, height } = button.getBoundingClientRect();
        const hit = button.ownerDocument.elementFromPoint(left + width / 2, top + height / 2);
        return { reachesButton: button.contains(hit), hitNode: hit?.closest(".vue-flow__node")?.getAttribute("data-id"), hitClass: hit?.className };
      });
      if (!clickTarget.reachesButton) throw Error(`分段试听按钮被遮挡：${JSON.stringify(clickTarget)}`);
      await generating.page.locator(voiceButton).setTimeout(12000).click();
      await generating.page.waitForSelector(voicePlayback, { visible: true, timeout: 18000 });
    };
    const waitPreviewRemoved = async () => generating.page.waitForSelector(voicePlayback, { hidden: true, timeout: 5000 });
    expect(await generating.page.$eval(voiceModelSelector, element => Reflect.get(element, "value")))
      .toBe(JSON.stringify(["volcengineTts", "volcanoTts"]));
    let interruptedAudioReads = 0;
    const interruptPreviewRead = (request: import("puppeteer-core").HTTPRequest) => {
      const url = new URL(request.url());
      if (!interruptedAudioReads && url.pathname === "/api/workspaces/files/read" && /\.mp3$/.test(url.searchParams.get("path") ?? "")) {
        interruptedAudioReads++;
        return void request.abort("connectionreset");
      }
      void request.continue();
    };
    await generating.page.setRequestInterception(true);
    generating.page.on("request", interruptPreviewRead);
    await createVoicePreview();
    expect(voiceRequests).toEqual([
      { text: "别再把时间浪费在反复返工上", voice: "BV001_streaming" },
      { text: "三秒抓住注意力", voice: "BV001_streaming" },
    ]);
    await listen(0, 0.55);
    await listen(1, 0.85);
    expect(interruptedAudioReads).toBe(1);
    generating.page.off("request", interruptPreviewRead);
    await generating.page.setRequestInterception(false);
    await generating.page.locator(segmentInput(painNode.id)).fill("修改后再配音");
    await waitPreviewRemoved();
    await createVoicePreview();
    expect(voiceRequests[2]).toEqual({ text: "修改后再配音", voice: "BV001_streaming" });
    await generating.page.select(voiceSelector, "BV002_streaming");
    await waitPreviewRemoved();
    await createVoicePreview();
    expect(voiceRequests.slice(4)).toEqual([
      { text: "修改后再配音", voice: "BV002_streaming" },
      { text: "三秒抓住注意力", voice: "BV002_streaming" },
    ]);
    await listen(1, 0.85);
    console.info("SCRIPT_VOICE_PREVIEW_PASSED_IN_BROWSER", JSON.stringify({ requests: voiceRequests.length, orderedSegments: scriptIds.length }));
    const voiceMode = voiceNode + ' select[aria-label="配音方式"]';
    const authorizedVoice = voiceNode + ' select[aria-label="授权克隆音色"]';
    await generating.page.select(voiceMode, "clone");
    await waitPreviewRemoved();
    const referenceConsent = voiceNode + ' div[aria-label="参考视频音色"] input[type="checkbox"]';
    await generating.page.waitForSelector(referenceConsent, { visible: true, timeout: 8000 });
    expect(voiceReferenceRequests).toHaveLength(1);
    expect(await generating.page.$eval(referenceConsent, field => Reflect.get(field, "checked"))).toBe(false);
    const referenceStart = voiceNode + ' div[aria-label="参考视频音色"] button';
    expect(await generating.page.$eval(referenceStart, field => Reflect.get(field, "disabled"))).toBe(true);
    expect(voiceEnrollmentStarts).toHaveLength(0);
    await generating.page.locator(referenceConsent).click();
    await generating.page.locator(referenceStart).click();
    await generating.page.waitForFunction(selector =>
      Reflect.get(globalThis, "document").querySelector(selector)?.textContent?.includes("参考音色登记中"),
    { timeout: 8000 }, voiceNode);
    expect(voiceEnrollmentStarts).toEqual([sceneSource]);
    console.info("PASTED_SCRIPT_REFERENCE_VOICE_CONSENT_VERIFIED");
    await generating.page.waitForFunction(selector =>
      Reflect.get(globalThis, "document").querySelector(selector)?.textContent?.includes("这个工作区暂无可用的授权克隆音色"),
    { timeout: 8000 }, voiceNode);
    expect(cloneRequests).toHaveLength(0);
    approvedVoiceAvailable = true;
    await generating.page.select(voiceMode, "preset");
    await generating.page.waitForSelector(authorizedVoice, { hidden: true, timeout: 4000 });
    await generating.page.select(voiceMode, "clone");
    await generating.page.waitForFunction((selector, profile) => {
      const field = Reflect.get(globalThis, "document").querySelector(selector);
      return field?.tagName === "SELECT" && field.value === profile;
    }, { timeout: 9000 }, authorizedVoice, approvedVoiceId);
    await createVoicePreview();
    await listen(0, 0.55);
    await listen(1, 0.85);
    expect(cloneRequests).toEqual(["修改后再配音", "三秒抓住注意力"]);
    console.log("SCRIPT_MASHUP_AUTHORIZED_CLONE_CANVAS_VERIFIED");

    await generating.page.evaluate(() => {
      const browser = Reflect.get(globalThis, "window");
      const messages: string[] = [];
      Reflect.set(globalThis, "materialImportNotices", messages);
      new browser.MutationObserver(() => {
        for (const node of browser.document.querySelectorAll(".el-message__content")) {
          if (node.textContent && !messages.includes(node.textContent)) messages.push(node.textContent);
        }
      }).observe(browser.document.body, { childList: true, subtree: true });
    });
    for (const name of mashupAssetNames) {
      await generating.page.locator(`xpath=//div[@data-id="${two.mashup.id}"]//button[normalize-space(.)="从素材库选视频"]`).setTimeout(10000).click();
      const asset = `.referenceAssetDialog button[aria-label=${JSON.stringify("引用素材 " + name)}]:not([disabled])`;
      try {
        await waitForPointerTarget(generating.page, asset);
        const [assetRead] = await Promise.all([
          generating.page.waitForResponse(response => {
            const request = response.request();
            return new URL(response.url()).pathname === "/api/assets/read" && request.resourceType() === "xhr";
          }, { timeout: 10000 }),
          generating.page.locator(asset).setTimeout(10000).click(),
        ]);
        expect(assetRead.status()).toBe(200);
        await generating.page.waitForSelector(".referenceAssetDialog", { hidden: true, timeout: 15000 });
      } catch (error) {
        const messages = await generating.page.evaluate(() => Reflect.get(globalThis, "materialImportNotices"));
        throw new Error(`选择混剪素材「${name}」失败，界面消息 ${JSON.stringify(messages)}`, { cause: error });
      }
    }
    const firstMaterial = productNode + ' select[aria-label="第 1 段画面"]';
    const secondMaterial = productNode + ' select[aria-label="第 2 段画面"]';
    const materialOptions = await generating.page.$$eval(firstMaterial + " option", options => options.flatMap(option => {
      const value = Reflect.get(option, "value");
      return typeof value === "string" && value ? [{ value, label: option.textContent ?? "" }] : [];
    }));
    console.log("SCRIPT_MASHUP_MATERIAL_SELECTION", JSON.stringify(materialOptions));
    const available = mashupAssetNames.map(name => {
      const item = materialOptions.find(option => option.label.includes(name.slice(0, -4)));
      if (!item) throw new Error("没有读回刚选中的素材：" + name);
      return item.value;
    });
    expect(await generating.page.select(firstMaterial, available[0])).toEqual([available[0]]);
    expect(await generating.page.select(secondMaterial, available[1])).toEqual([available[1]]);
    const [renderResponse] = await Promise.all([
      generating.page.waitForResponse(response => new URL(response.url()).pathname === "/api/mashup/runs/render"),
      generating.page.locator(`xpath=//div[@data-id="${two.mashup.id}"]//button[normalize-space(.)="生成文案混剪成片" and not(@disabled)]`).setTimeout(8000).click(),
    ]);
    const renderReceipt = await renderResponse.json();
    expect(renderResponse.status()).toBe(200);
    expect(renderReceipt.data.mimeType).toBe("video/mp4");
    expect(renderReceipt.data.path).toMatch(/^assets\//);
    expect(renderReceipt.data.captionsPath).toMatch(/\.vtt$/);
    expect(renderReceipt.data.duration).toBeGreaterThan(1.35);
    expect(renderReceipt.data.duration).toBeLessThan(1.60);
    const persistedOutput = await waitForSaved(async () => {
      const data = await savedNodeData(two.mashup.id);
      return data?.outputs?.result?.value?.url === renderReceipt.data.path ? data : undefined;
    });
    expect(persistedOutput.scriptMashupCaptions.path).toBe(renderReceipt.data.captionsPath);
    const subtitles = (await readFile(join(project.directory, renderReceipt.data.captionsPath), "utf8"));
    expect(subtitles).toContain("修改后再配音");
    expect(subtitles).toContain("三秒抓住注意力");
    const reopenedMashup = await openStagesCanvas();
    const renderedVideo = productNode + ' video[aria-label="文案混剪成片"]';
    await reopenedMashup.page.waitForSelector(renderedVideo, { timeout: 10000 });
    expect(await reopenedMashup.page.$eval(scriptEditorNode + " .nodeSkeleton", node => node.clientWidth)).toBe(leftResized.width);
    await reopenedMashup.page.$eval(renderedVideo, async video => {
      if (video.tagName !== "VIDEO") throw new Error("缺少成片播放器");
      Reflect.set(video, "muted", true);
      await Reflect.get(video, "play").call(video);
    });
    await reopenedMashup.page.waitForFunction(selector => {
      const video = Reflect.get(globalThis, "document").querySelector(selector);
      return video?.tagName === "VIDEO" && video.currentTime > 0.6 && !video.error;
    }, { timeout: 15000 }, renderedVideo);
    expect(await reopenedMashup.page.$eval(scriptEditorNode + " details pre", node => node.textContent)).toBe(originalScript);
    await reopenedMashup.page.waitForFunction(selector => {
      const track = Reflect.get(globalThis, "document").querySelector(selector + " track");
      return track?.tagName === "TRACK" && track.readyState === 2 && track.track.cues?.length === 2;
    }, { timeout: 10000 }, renderedVideo);
    await reopenedMashup.context.close();
    console.log("SCRIPT_MASHUP_PRODUCT_CANVAS_E2E_VERIFIED", JSON.stringify(renderReceipt.data));

    allowBatchFixture = true;
    const scriptModel = productNode + ' select[aria-label="混剪文案 AI 模型"]';
    await generating.page.locator(scriptModel).click();
    const modelValue = JSON.stringify(["backgroundFixture", reviewModel]);
    await generating.page.waitForFunction((selector, value) =>
      Array.from(Reflect.get(globalThis, "document").querySelector(selector)?.options ?? [])
        .some(option => Reflect.get(option as object, "value") === value), { timeout: 5000 }, scriptModel, modelValue);
    await generating.page.select(scriptModel, modelValue);
    await generating.page.select(voiceMode, "preset");
    await createVoicePreview();
    const beforeBatchVoice = voiceRequests.length;
    const planner = productNode + " .mashupPlanner";
    await generating.page.locator(planner + " summary").click();
    await generating.page.locator(planner + ' input[aria-label="混剪产品编号"]').fill("批量验收");
    const scriptButton = (label: string) => `xpath=//div[@data-id="${two.mashup.id}"]//button[normalize-space(.)="${label}" and not(@disabled)]`;
    const readClipsButton = scriptButton("读取已标注片段");
    try {
      const [clipsResponse] = await Promise.all([
        generating.page.waitForResponse(response =>
          new URL(response.url()).pathname === "/api/mashup/materials/productClips", { timeout: 10000 }),
        generating.page.locator(readClipsButton).click(),
      ]);
      expect(clipsResponse.status()).toBe(200);
    } catch (error) {
      const plannerState = await generating.page.$eval(planner, element => {
        const doc = element.ownerDocument;
        const button = [...element.querySelectorAll("button")].find(item => item.textContent?.trim() === "读取已标注片段");
        const rect = button?.getBoundingClientRect();
        const hit = rect && doc.elementFromPoint((rect.left + rect.right) / 2, (rect.top + rect.bottom) / 2);
        return { disabled: button?.disabled, hit: hit?.className, error: element.querySelector('[role="alert"]')?.textContent };
      });
      throw new Error(`未观察到读取混剪素材成功。状态 ${JSON.stringify(plannerState)}`, { cause: error });
    }
    await generating.page.locator(planner + ' input[aria-label="候选数量"]').fill("2");
    await generating.page.waitForFunction(selector =>
      Reflect.get(globalThis, "document").querySelectorAll(selector + " .clipChoice input:checked").length === 3,
    { timeout: 5000 }, planner);
    const planBatch = async () => {
      await generating.page.locator(scriptButton("生成混剪候选")).click();
      await generating.page.locator(scriptButton("生成全部 2 条成片")).click();
    };
    const waitBatch = async (mode: string, done: number, error?: string) => waitForSaved(async () => {
      const data = await savedNodeData(two.mashup.id);
      const batch = data?.scriptMashupBatches?.find((item: { mode: string }) => item.mode === mode);
      return batch?.variants.filter((variant: { output?: unknown }) => variant.output).length === done
        && (!error || batch.error?.includes(error)) ? batch : undefined;
    }, 20000);
    await planBatch();
    const fixedScriptBatch = await waitBatch("fixedScript", 2);
    expect(voiceRequests).toHaveLength(beforeBatchVoice);
    expect(fixedScriptBatch.variants[0].shots[0].videoRange).not.toEqual(fixedScriptBatch.variants[1].shots[0].videoRange);
    const fixedMaterialMode = planner + ' select[aria-label="自动混剪方式"]';
    await generating.page.select(fixedMaterialMode, "fixedMaterial");
    await generating.page.locator(planner + " .clipChoice:nth-of-type(1) input").click();
    await generating.page.locator(planner + " .clipChoice:nth-of-type(2) input").click();
    await planBatch();
    const failedBatch = await waitBatch("fixedMaterial", 1, "片段渲染暂时失败");
    expect(batchRenderRequests).toBe(4);
    expect(voiceRequests.slice(beforeBatchVoice).map(request => request.text)).toEqual(batchScripts.flat());
    await generating.page.locator(scriptButton("继续此批次")).click();
    const finalBatch = await waitBatch("fixedMaterial", 2);
    expect(batchRenderRequests).toBe(5);
    expect(voiceRequests.slice(beforeBatchVoice).map(request => request.text)).toEqual(batchScripts.flat());
    expect(finalBatch.variants[0].output).toEqual(failedBatch.variants[0].output);
    expect(finalBatch.variants.map((variant: { shots: { text: string }[] }) => variant.shots.map(shot => shot.text))).toEqual(batchScripts);
    const getRanges = (variant: { shots: { videoRange: unknown }[] }) => variant.shots.map(shot => shot.videoRange);
    expect(getRanges(finalBatch.variants[0])).toEqual(getRanges(finalBatch.variants[1]));
    const batchPaths = [...fixedScriptBatch.variants, ...finalBatch.variants].map(variant => variant.output.path);
    expect(new Set(batchPaths).size).toBe(4);
    for (const path of batchPaths) expect((await stat(join(project.directory, path))).size).toBeGreaterThan(1000);
    const reopenedBatch = await openStagesCanvas();
    await reopenedBatch.page.waitForSelector(productNode + ' .batchResults button', { timeout: 10000 });
    expect(await reopenedBatch.page.$$eval(productNode + " .batchResults button", buttons => buttons.length)).toBe(4);
    await reopenedBatch.context.close();
    allowBatchFixture = false;
    console.info("SCRIPT_PRODUCT_BATCH_BROWSER_VERIFIED", JSON.stringify({ batchPaths, batchRenderRequests }));

    await generating.page.setViewport({ width: 2600, height: 3000 });
    await generating.page.locator('button[aria-label="适应视图"]').click();
    const skillNode = '.vue-flow__node[data-id="skill"]';
    await generating.page.locator(skillNode + ' textarea[id$="-instructions"]').setTimeout(10000).fill("生成分镜提纲");
    await generating.page.locator(skillNode + ' textarea[id$="-input"]').fill("补充要求");
    const runSkill = `xpath=//div[@data-id="skill"]//button[normalize-space(.)="运行 Skill" and not(@disabled)]`;
    await generating.page.locator(runSkill).setTimeout(5000).click();
    await generating.page.waitForSelector(skillNode + " .skillOutput", { timeout: 10000 });
    const skill = await waitForSaved(async () => {
      const saved = await savedNodeData("skill");
      if (saved?.outputs?.text?.value) return saved;
    });
    expect(skill).toMatchObject({
      instructions: "生成分镜提纲", input: "补充要求", model: JSON.stringify(["backgroundFixture", "gpt-6.2-sol"]),
      outputs: { text: { dataType: "STRING", value: JSON.stringify({ text: "分镜提纲" }) } },
    });
    const skillModel = skillNode + ' input[role="combobox"]';
    await generating.page.locator(skillModel).setTimeout(5000).click();
    const skillOptions = await generating.page.$eval(skillModel, input => input.getAttribute("aria-controls"));
    expect(skillOptions).toBeTruthy();
    await generating.page.locator(`xpath=//*[@id=${JSON.stringify(skillOptions)}]//li[@role="option" and normalize-space(.)="gpt-6.1-terra"]`).setTimeout(5000).click();
    await waitForSaved(async () => (await savedNodeData("skill"))?.model === JSON.stringify(["backgroundFixture", "gpt-6.1-terra"]) ? true : undefined);
    const reopenedSkill = await openCanvas();
    expect(await reopenedSkill.page.$eval(skillNode + ' textarea[id$="-instructions"]', input => Reflect.get(input, "value"))).toBe("生成分镜提纲");
    await reopenedSkill.page.waitForFunction(selector => Reflect.get(globalThis, "document").querySelector(selector)?.textContent.includes("gpt-6.1-terra"),
      { timeout: 5000 }, skillNode + " .el-select");
    await reopenedSkill.context.close();
    const painSkillRun = generating.page.locator('xpath=//div[@data-id="painSkill"]//button[normalize-space(.)="运行 Skill" and not(@disabled)]');
    await painSkillRun.setTimeout(6000).click();
    await generating.page.waitForFunction(() =>
      Reflect.get(globalThis, "document").querySelector('[data-id="painSkill"] [role="status"]')?.textContent?.includes("已生成 3 张输出卡"), { timeout: 12000 });
    const savedCards = await waitForSaved(async () => {
      const graph = JSON.parse(await readFile(canvas, "utf8")) as { nodes: { id: string; type: string; data: { label?: string; textPath?: string } }[]; edges: { source: string; target: string }[] };
      const targets = graph.edges.filter(edge => edge.source === "painSkill").map(edge => edge.target);
      const cards = graph.nodes.filter(node => targets.includes(node.id));
      if (cards.length === 3) return cards;
    });
    expect(savedCards.map(card => card.type)).toEqual(Array(3).fill("remote-textNode"));
    expect(savedCards.map(card => card.data.label)).toEqual(outputTitles);
    expect(await Promise.all(savedCards.map(card => readFile(join(project.directory, card.data.textPath!), "utf8")))).toEqual(painPoints);
    await painSkillRun.click();
    await generating.page.waitForFunction(() =>
      Reflect.get(globalThis, "document").querySelector('[data-id="painSkill"] [role="status"]')?.textContent?.includes("已保留当前内容"), { timeout: 6000 });
    const reopenedPainCards = await newPage(undefined, "member");
    await reopenedPainCards.page.goto(`${origin}/#/workspace`, { waitUntil: "domcontentloaded" });
    for (const card of savedCards) await reopenedPainCards.page.waitForSelector(`.vue-flow__node[data-id="${card.id}"]`, { timeout: 6000 });
    await reopenedPainCards.context.close();
    await generating.page.locator('button[aria-label="适应视图"]').click();

    let normalizations = 0;
    generating.page.on("request", request => {
      if (request.method() === "POST" && new URL(request.url()).pathname === "/api/workspaces/files/normalizeVideo") normalizations++;
    });
    for (const { name, files } of groups) {
      const input = await generating.page.waitForSelector(`input[type=file][aria-label="${name} 组视频"]`, { timeout: 10000 });
      if (!input) throw Error(`找不到 ${name} 组视频入口`);
      await input.uploadFile(...files);
      await generating.page.waitForSelector(`xpath=//section[div/strong="${name}" and div/span="10 个片段" and ancestor::fieldset[not(@disabled)]]`, { timeout: 10000 });
    }
    const generateMashup = generating.page.locator('xpath=//div[@data-id="mashup"]//button[normalize-space(.)="生成成片" and not(@disabled)]');
    await waitForPointerTarget(generating.page, onCanvas("mashup") + " button.run:not([disabled])");
    await generateMashup.setTimeout(5000).click();
    const downloadButton = 'xpath=//button[normalize-space(.)="下载 100 条成片 ZIP" and not(@disabled)]';
    const completed = await generating.page.waitForSelector(`${downloadButton} | //*[@role="alert" and ancestor::*[contains(@class,"mashupContent")]]`, {
      visible: true, timeout: 90000,
    }).catch(async error => {
      const status = await generating.page.$eval('.mashupContent [role="status"]', element => element.textContent?.trim()).catch(() => "");
      throw new Error(`100 条混剪未在验收时间内生成完成${status ? `（${status}）` : ""}`, { cause: error });
    });
    if (!completed || await completed.evaluate(element => element.tagName) !== "BUTTON") {
      throw Error(`100 条混剪未生成完成：${await completed?.evaluate(element => element.textContent)}`);
    }
    const resultSelector = '.mashupContent select[aria-label="选择成片"]';
    const names = await generating.page.$$eval(`${resultSelector} option`, options => options.map(option => option.textContent));
    expect(names).toHaveLength(100);
    expect(new Set(names).size).toBe(100);
    expect(names[0]).toBe("001_A01-B01.mp4");
    expect(names[49]).toBe("050_A05-B10.mp4");
    expect(names.at(-1)).toBe("100_A10-B10.mp4");
    const saved: { nodes: { id: string; data: { mashup?: { batch: { results: MashupClip[] } } } }[] }
      = JSON.parse(await readFile(canvas, "utf8"));
    const clips = saved.nodes.find(node => node.id === "mashup")?.data.mashup?.batch.results;
    if (!clips) throw Error("已保存画布缺少成片");
    expect(clips.map(clip => clip.name)).toEqual(names);
    expect(normalizations).toBe(1);
    const originals = new Map(await Promise.all(clips.map(async clip => [clip.name, await readFile(join(project.directory, clip.url))] as const)));
    for (const index of [0, 49, 99]) {
      const path = join(project.directory, clips[index]!.url);
      const details = execFileSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=codec_name,width,height,duration",
        "-of", "default=noprint_wrappers=1", path], { encoding: "utf8" });
      expect(details).toContain("codec_name=h264\nwidth=1080\nheight=1920\n");
      expect(Number(details.match(/duration=(.+)/)?.[1])).toBeCloseTo(0.75, 2);
    }
    const firstResult = clips[0]!;
    const promote = generating.page.locator('xpath=//button[normalize-space(.)="转为素材" and not(@disabled)]');
    const promotionResponse = () => generating.page.waitForResponse(response => new URL(response.url()).pathname === "/api/workspaces/promoteMashupAsset");
    const savedAsset = promotionResponse();
    await promote.click();
    const promotion = await savedAsset;
    expect(promotion.status()).toBe(200);
    const receipt = z.object({ data: z.object({ path: z.string(), alreadySaved: z.literal(false) }) }).parse(await promotion.json());
    const asset = join(root, "assets", receipt.data.path);
    expect((await readFile(asset)).equals(originals.get(firstResult.name)!)).toBe(true);
    const repeated = promotionResponse();
    await promote.click();
    expect(await (await repeated).json()).toMatchObject({ data: { path: receipt.data.path, alreadySaved: true } });
    expect((await readdir(join(root, "assets"))).filter(name => name.startsWith("001_A01-B01_"))).toEqual([receipt.data.path]);

    const deleteResult = generating.page.locator('xpath=//button[normalize-space(.)="删除成片" and not(@disabled)]');
    const confirmResult = (label: string) => generating.page.locator(`xpath=//*[@role="dialog"]//button[normalize-space(.)=${JSON.stringify(label)}]`);
    await deleteResult.click();
    await confirmResult("取消").click();
    await generating.page.waitForSelector('xpath=//*[@role="dialog" and .//button[normalize-space(.)="删除"]]', { hidden: true });
    expect(await generating.page.$$eval(`${resultSelector} option`, options => options.length)).toBe(100);
    await deleteResult.click();
    await confirmResult("删除").click();
    await generating.page.waitForSelector('xpath=//*[@role="status" and normalize-space(.)="已删除成片"]', { visible: true });
    expect(await readFile(join(project.directory, firstResult.url)).catch((error: NodeJS.ErrnoException) => error.code)).toBe("ENOENT");
    expect((await readFile(asset)).equals(originals.get(firstResult.name)!)).toBe(true);
    expect((await savedNodeData("mashup")).mashup.batch.results[0]).toBeNull();
    const afterDelete = await openCanvas();
    expect(await afterDelete.page.$$eval(`${resultSelector} option`, options => options.map(option => option.textContent))).toEqual(names.slice(1));
    await afterDelete.context.close();
    await generateMashup.click();
    await generating.page.waitForSelector(downloadButton, { visible: true, timeout: 15000 });
    clips[0] = (await savedNodeData("mashup")).mashup.batch.results[0];
    expect(clips[0]).toMatchObject({ name: firstResult.name, mimeType: "video/mp4" });
    expect(clips[0]!.url).not.toBe(firstResult.url);
    originals.set(firstResult.name, await readFile(join(project.directory, clips[0]!.url)));

    const concat = generating.page.locator(".videoConcatNode button.primary:not([disabled])");
    await concat.setTimeout(5000).click();
    await generating.page.waitForSelector('.videoConcatNode a[download="合成成片.mp4"]');
    const imageNode = '.vue-flow__node[data-id="imageGeneration"]';
    await generating.page.locator(`${imageNode} .imageContent`).setTimeout(5000).click();
    const generateImageButton = imageNode + ' button[aria-label="生成图片"]';
    const referenceLimit = await generating.page.waitForSelector(imageNode + ' .referenceLimit', { visible: true, timeout: 5000 });
    expect(await referenceLimit?.evaluate(element => element.textContent)).toContain("参考图 2 / 1 张");
    const referenceError = await generating.page.waitForSelector(imageNode + ' [role="alert"]', { visible: true, timeout: 5000 });
    expect(await referenceError?.evaluate(element => element.textContent)).toContain("最多支持 1 张参考图");
    await generating.page.waitForSelector(generateImageButton + '[disabled]', { timeout: 5000 });
    await generating.page.locator(imageNode + " .modelSelect").setTimeout(5000).click();
    await generating.page.locator('xpath=//li[@role="option" and normalize-space(.)="双图验收模型"]').setTimeout(5000).click();
    await generating.page.waitForFunction(selector => Reflect.get(globalThis, "document").querySelector(selector)?.textContent.includes("参考图 2 / 2 张"),
      { timeout: 5000 }, imageNode + " .referenceLimit");
    await generating.page.locator(generateImageButton + ':not([disabled])').setTimeout(5000).click();
    await generating.page.waitForFunction(selector => {
      const image = Reflect.get(globalThis, "document").querySelector(selector + ' img[alt="生成图片"]');
      return image?.naturalWidth === 64 && image.naturalHeight === 64;
    }, {}, imageNode);

    const wanNode = '.vue-flow__node[data-id="wanGeneration"]';
    await generating.page.locator(`${wanNode} .titleBar`).setTimeout(5000).click();
    await generating.page.waitForFunction(selector => {
      const hint = Reflect.get(globalThis, "document").querySelector(`${selector} .referenceHint`);
      return ["混合参考", "图片 1/10 张", "视频 1/5 段", "音频 0/5 段", "合计最多 20 个", "视频、音频各合计最多 15 秒"]
        .every(label => hint?.textContent.includes(label));
    }, { timeout: 5000 }, wanNode);

    const concatPath = join(project.directory, (await savedNodeData("concat")).videoConcat.result.url);
    const readPixel = (path: string, seconds: string) => ffmpeg("-ss", seconds, "-i", path, "-vf", "crop=4:4,scale=1:1",
      "-frames:v", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1");
    const mixed = join(project.directory, clips[0]!.url);
    const [red, redGreen, redBlue] = readPixel(mixed, "0.1");
    const [blueRed, blueGreen, blue] = readPixel(mixed, "0.4");
    expect(red).toBeGreaterThan(220);
    expect(Math.max(redGreen!, redBlue!)).toBeLessThan(40);
    expect(blue).toBeGreaterThan(220);
    expect(Math.max(blueRed!, blueGreen!)).toBeLessThan(40);
    const originalMashup = z.object({ groups: z.array(z.object({ clips: z.array(z.object({ url: z.string() })) })) }).parse((await savedNodeData("mashup")).mashup);
    expect(await readFile(join(project.directory, originalMashup.groups[0]!.clips[0]!.url))).toEqual(await readFile(groups[0]!.files[0]!));
    const pcm = ffmpeg("-i", mixed, "-vn", "-ar", "8000", "-ac", "1", "-f", "s16le", "pipe:1");
    expect(pcm.length).toBeGreaterThanOrEqual(12000);
    expect(pcm.subarray(1600, 3200).some(value => value !== 0)).toBe(true);
    expect(pcm.subarray(6400, 11200).every(value => value === 0)).toBe(true);
    expect(readPixel(concatPath, "0.1")).toEqual(readPixel(groups[0]!.files[1]!, "0.1"));
    expect(readPixel(concatPath, "0.4")).toEqual(readPixel(groups[1]!.files[0]!, "0.1"));
    const generatedImage = await waitForSaved<string>(async () => (await savedNodeData("imageGeneration"))?.outputs?.image?.value.url);
    expect(await readFile(join(project.directory, generatedImage))).toEqual(png);
    const backgroundNode = '.vue-flow__node[data-id="backgroundSource"]';
    const backgroundSubmissions: string[] = [];
    generating.page.on("request", request => {
      if (request.method() !== "POST" || new URL(request.url()).pathname !== "/api/ai/media/generate") return;
      const submitted = z.object({ nodeId: z.string(), mediaType: z.string() }).safeParse(JSON.parse(request.postData() ?? "null"));
      if (submitted.success && submitted.data.nodeId === "backgroundSource") backgroundSubmissions.push(submitted.data.mediaType);
    });
    await generating.page.locator(`${backgroundNode} .titleBar`).setTimeout(5000).click();
    await generating.page.locator('xpath=//div[@data-id="backgroundSource"]//button[normalize-space(.)="换背景" and not(@disabled)]').setTimeout(5000).click().catch(async error => {
      throw Error(await generating.page.$eval(backgroundNode, node => Reflect.get(node, "innerText")), { cause: error });
    });
    const dialog = '.backgroundPanel';
    const candidatesButton = 'xpath=//button[normalize-space(.)="生成 3 个候选" and not(@disabled)]';
    await generating.page.waitForSelector(`${dialog} img[alt="提取的视频画面"]`, { visible: true });
    await generating.page.waitForNetworkIdle({ idleTime: 500, timeout: 12000 });
    expect(backgroundSubmissions).toEqual([]);
    await generating.page.locator(candidatesButton).click();
    const confirmImage = 'xpath=//div[contains(@class,"el-message-box")]//button[normalize-space(.)="确认出图"]';
    await generating.page.waitForSelector(confirmImage, { visible: true });
    expect(backgroundSubmissions).toEqual([]);
    await generating.page.locator('xpath=//div[contains(@class,"el-message-box")]//button[normalize-space(.)="取消"]').click();
    await generating.page.waitForSelector(confirmImage, { hidden: true });
    expect(backgroundSubmissions).toEqual([]);
    await generating.page.locator(candidatesButton).click();
    await generating.page.locator(confirmImage).click();
    await generating.page.waitForFunction(selector => {
      const candidates = Array.from(Reflect.get(globalThis, "document").querySelectorAll(selector + " .candidateGrid img")) as { naturalWidth: number }[];
      return candidates.length === 3 && candidates.every(image => image.naturalWidth === 64);
    }, { timeout: 12000 }, dialog).catch(async error => {
      throw Error(await generating.page.$eval(dialog, node => Reflect.get(node, "innerText")), { cause: error });
    });
    expect(backgroundSubmissions).toEqual(["image", "image", "image"]);
    await generating.page.locator(`${dialog} .candidateGrid button:nth-child(2)`).click();
    await generating.page.locator('xpath=//button[normalize-space(.)="确认生成" and not(@disabled)]').click();
    await generating.page.waitForFunction(() => {
      const video = Reflect.get(globalThis, "document").querySelector('video[aria-label="换背景成品预览"]');
      return video?.videoWidth === 64 && video.duration === 3;
    }, { timeout: 12000 }).catch(async error => {
      throw Error(await generating.page.$eval(dialog, node => Reflect.get(node, "innerText")), { cause: error });
    });
    const replacementPath = await waitForSaved<string>(async () => (await savedNodeData("backgroundSource"))?.backgroundState?.lastResult?.url);
    expect((await savedNodeData("backgroundSource")).backgroundState.candidates).toHaveLength(3);
    expect(backgroundSubmissions).toEqual(["image", "image", "image", "video"]);
    expect(await readFile(join(project.directory, replacementPath))).toEqual(replacementVideo);
    expect(await readFile(join(project.directory, sceneSource))).toEqual(sourceVideoBytes);
    await generating.page.locator('xpath=//button[normalize-space(.)="关闭" and ancestor::*[@role="dialog"]]').click();
    const shotNode = '.vue-flow__node[data-id="analysis"]';
    await generating.page.locator(`${backgroundNode} .titleBar`).setTimeout(5000).click();
    await generating.page.locator('xpath=//div[@data-id="backgroundSource"]//button[normalize-space(.)="视频翻拍" and not(@disabled)]').setTimeout(5000).click();
    await generating.page.waitForSelector(".remakeStages button[aria-current=step]", { visible: true, timeout: 5000 });
    expect(await generating.page.$$eval(".vue-flow__node-remote-frameAnalysisNode", nodes => nodes.map(node => node.getAttribute("data-id")))).toEqual(["analysis"]);
    expect(await generating.page.$$eval(".remakeStages button", buttons => buttons.map(button => ({
      label: button.textContent?.trim(), disabled: Reflect.get(button, "disabled"),
    })))).toEqual([
      { label: "1. 分析原片", disabled: false },
      { label: "2. 生成样张", disabled: true },
      { label: "3. 生成成片", disabled: true },
    ]);
    await generating.page.locator('[role="dialog"]:has(.remakeStages) .el-dialog__headerbtn').click();
    await generating.page.waitForSelector(".remakeStages", { hidden: true, timeout: 5000 });
    await generating.page.locator(`${shotNode} .titleBar`).setTimeout(5000).click();
    await generating.page.locator('xpath=//button[normalize-space(.)="开始拉片" and not(@disabled)]').setTimeout(5000).click();
    const shotResult = await generating.page.waitForSelector(
      `${shotNode} :is(.resultSummary, [role="alert"])`, { visible: true, timeout: 10000 }).catch(async error => {
      throw Error(await generating.page.$eval(shotNode, node => Reflect.get(node, "innerText")), { cause: error });
    });
    expect(await shotResult?.evaluate(element => element.textContent)).toContain("3 个镜头");
    const manifestPath = await waitForSaved<string>(async () => (await savedNodeData("analysis"))?.frameAnalysis?.lastResult?.manifest);
    const manifest = JSON.parse(await readFile(join(project.directory, manifestPath), "utf8"));
    expect(manifest.scenes).toHaveLength(3);
    for (const [index, shot] of manifest.scenes.entries()) {
      expect(Math.abs(shot.start - index)).toBeLessThanOrEqual(1 / 12);
      expect(Math.abs(shot.end - index - 1)).toBeLessThanOrEqual(1 / 12);
      expect((await readFile(join(project.directory, shot.image))).subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
      expect(readPixel(join(project.directory, shot.video), "0.3")).toEqual(readPixel(join(project.directory, sceneSource), String(index + 0.3)));
    }
    expect(execFileSync("ffprobe", ["-v", "error", "-select_streams", "a:0", "-show_entries", "stream=codec_type",
      "-of", "csv=p=0", join(project.directory, manifest.audio)], { encoding: "utf8" }).trim()).toBe("audio");
    await generating.page.locator('.el-switch:has([aria-label="AI 辅助拉片"])').click();
    const review = generating.page.locator('xpath=//button[normalize-space(.)="复核背景" and not(@disabled)]');
    for (const [index, message] of ["背景分组格式有误", "背景分组遗漏了镜头", "镜头编号重复"].entries()) {
      await review.click();
      const invalid = await generating.page.waitForSelector(`${shotNode} .errorMessage`, { visible: true, timeout: 12000 });
      expect(await invalid?.evaluate(element => element.textContent)).toContain(message);
      expect((await savedNodeData("analysis")).frameAnalysis.lastResult.manifest).toBe(manifestPath);
      expect(backgroundRequests).toBe(index + 1);
    }
    await review.click();
    await generating.page.waitForSelector(".backgroundTable tbody tr", { visible: true, timeout: 12000 });
    const reviewedPath = await waitForSaved<string>(async () => {
      const result = (await savedNodeData("analysis"))?.frameAnalysis?.lastResult;
      return result?.backgroundReview ? result.manifest : undefined;
    });
    const reviewed = JSON.parse(await readFile(join(project.directory, reviewedPath), "utf8"));
    expect(reviewed.previousManifest).toBe(manifestPath);
    expect(reviewed.scenes).toEqual(manifest.scenes);
    expect(reviewed.audio).toBe(manifest.audio);
    expect(reviewed.backgroundReview.assignments).toEqual(backgroundAssignments);
    expect(backgroundRequests).toBe(backgroundReplies.length);
    expect(sentReasoningBudgets).toEqual([2048, 2048, 2048, 2048]);
    const probeStatuses = await generating.page.evaluate(async (qwen, alternate) => {
      const cases = [
        { providerId: "backgroundFixture", modelId: qwen },
        { providerId: "backgroundFixture", modelId: alternate, reasoningBudget: 2048 },
        { providerId: "proxyFixture", modelId: qwen, reasoningBudget: 2048 },
        { providerId: "insecureFixture", modelId: qwen, reasoningBudget: 2048 },
        { providerId: "backgroundFixture", modelId: qwen, reasoningBudget: 0 },
        { providerId: "backgroundFixture", modelId: qwen, reasoningBudget: 4097 },
      ];
      const statuses: number[] = [];
      for (const request of cases) {
        const response = await fetch("/api/ai/generate", {
          method: "POST", headers: { "content-type": "application/json", "x-toonflow-workspace": "1" },
          body: JSON.stringify({ ...request, context: { messages: [{ role: "user", content: "验收", timestamp: Date.now() }] } }),
        });
        statuses.push(response.status);
        await response.text();
      }
      return statuses;
    }, reviewModel, alternateModel);
    expect(probeStatuses).toEqual([200, 200, 200, 200, 400, 400]);
    expect(sentReasoningBudgets.slice(backgroundReplies.length)).toEqual([undefined, undefined, undefined, undefined]);
    await generating.context.close();

    const reopened = await openCanvas();
    await reopened.page.locator(`${shotNode} .titleBar`).click();
    await reopened.page.locator('xpath=//button[normalize-space(.)="查看结果" and not(@disabled)]').click();
    await reopened.page.waitForSelector(".backgroundTable tbody tr", { visible: true });
    expect(await reopened.page.$$eval(".backgroundTable tbody tr td:first-of-type", cells => cells.map(cell => cell.textContent))).toEqual(["S01", "不确定", "S01"]);
    await reopened.context.close();

    const { page } = await openCanvas(downloads);
    await page.setViewport({ width: 2600, height: 3000 });
    await page.locator('button[aria-label="适应视图"]').click();
    expect(await page.$$eval(`${resultSelector} option`, options => options.map(option => option.textContent))).toEqual(names);
    await page.waitForFunction(selector => {
      const image = Reflect.get(globalThis, "document").querySelector(selector + ' img[alt="生成图片"]');
      const video = Reflect.get(globalThis, "document").querySelector('.videoConcatNode video[aria-label="成片预览"]');
      return image?.naturalWidth === 64 && !!video?.duration && Math.abs(video.duration - 0.75) < 0.05;
    }, {}, imageNode);
    await page.locator(".qianchuanUploadNode button.primary:not([disabled])").wait();
    async function clickDownload() {
      const button = await page.waitForSelector(downloadButton, { visible: true, timeout: 10000 })
        .catch(async error => { throw Error((await page.$eval("body", body => Reflect.get(body, "innerText"))).slice(-700), { cause: error }); });
      if (!button) throw Error("找不到批量下载按钮");
      await button.click();
      await button.dispose();
    }
    await clickDownload();
    const deadline = Date.now() + 10000;
    let files = (await readdir(downloads)).filter(file => file.endsWith(".zip"));
    while (!files.length && Date.now() < deadline) {
      await Bun.sleep(50);
      files = (await readdir(downloads)).filter(file => file.endsWith(".zip"));
    }
    if (files.length !== 1) {
      const alert = await page.$eval(".mashupContent", node => Reflect.get(node, "innerText")).catch(() => "未加载混剪节点");
      throw Error(`预检 ${prepareResponses.join(",")}，下载 ${nativeDownloads.join(",")}，${String(alert).slice(-300)}`);
    }
    expect(prepareResponses).toEqual([200]);
    expect(nativeDownloads).toEqual([200]);
    const entries = unzipSync(await readFile(join(downloads, files[0]!)));
    expect(Object.keys(entries)).toHaveLength(100);
    for (const [name, original] of originals) expect(Buffer.from(entries[name]!).equals(original)).toBe(true);

    const retry = await page.evaluate(async url => {
      const response = await fetch(url);
      return { status: response.status, bytes: (await response.arrayBuffer()).byteLength };
    }, nativeDownloadPaths[0]!);
    expect(retry).toEqual({ status: 200, bytes: (await readFile(join(downloads, files[0]!))).byteLength });

    const denied = await postFrom("outsider", "start", {
      directory: project.directory, organizationId: organization.organizationId, accountId: organization.accountId,
      jobId: randomUUID(), items: [clips[0]!],
    });
    expect(denied.status).toBe(403);
    expect(uploads.size).toBe(0);
    await page.locator(".qianchuanUploadNode button.primary:not([disabled])").click();
    await page.waitForSelector('xpath=//*[@role="status" and contains(.,"成功 100 / 100")]', { timeout: 35000 });
    expect(uploads.size).toBe(100);
    expect(await page.$$eval(".uploadItems small", items => items.map(item => item.textContent)))
      .toEqual(Array(100).fill("素材编号 " + advertiserId));
    for (const [name, original] of originals) expect(uploads.get(name)?.equals(original)).toBe(true);

    const resumed = await openCanvas();
    await resumed.page.waitForSelector('xpath=//*[@role="status" and contains(.,"成功 100 / 100")]', { timeout: 10000 });
    expect(uploads.size).toBe(100);
    await resumed.context.close();

    await rename(join(project.directory, clips[88]!.url), join(root, "missing.mp4"));
    await clickDownload();
    await page.waitForSelector(`xpath=//*[@role="alert" and contains(., ${JSON.stringify(clips[88]!.name)})]`, { visible: true, timeout: 10000 });
    expect(prepareResponses).toEqual([200, 404]);
    expect(nativeDownloads).toEqual([200, 200]);
    expect(await readdir(downloads)).toEqual(files);

    await page.locator('xpath=//button[normalize-space(.)="删除成片" and not(@disabled)]').click();
    await page.locator('xpath=//*[@role="dialog"]//button[normalize-space(.)="删除"]').click();
    await page.waitForSelector('xpath=//*[@role="status" and normalize-space(.)="已删除列表中的成片，原文件保留"]', { visible: true });
    expect((await readFile(join(project.directory, clips[0]!.url))).equals(originals.get(clips[0]!.name)!)).toBe(true);
    expect((await readFile(join(project.directory, clips[1]!.url))).equals(originals.get(clips[1]!.name)!)).toBe(true);

    await page.locator('button[aria-label="适应视图"]').click();
    const painTitle = onCanvas(painNode.id) + " .titleBar";
    const textBeforeCopy = (await savedNodeData(painNode.id)).scriptSegment.text;
    await waitForPointerTarget(page, painTitle);
    await page.locator(painTitle).click({ button: "right" });
    const duplicatePosition = await page.waitForFunction(() => {
      const document = Reflect.get(globalThis, "document");
      for (const item of document.querySelectorAll('[role="menuitem"]')) {
        if (item.textContent.trim() !== "创建副本") continue;
        const rect = item.getBoundingClientRect();
        const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
        if (rect.width && rect.height && item.contains(document.elementFromPoint(x, y))) return { x, y };
      }
      return false;
    }, { timeout: 8000 });
    const duplicatePoint = await duplicatePosition.jsonValue();
    if (!duplicatePoint) throw Error("看不到创建副本菜单");
    await page.mouse.click(duplicatePoint.x, duplicatePoint.y);
    const copy = (await stages(3)).segments.find(segment => segment.id !== painNode.id && segment.id !== hookNode.id)!;
    expect(copy.data.scriptSegment?.id).not.toBe(painNode.data.scriptSegment.id);
    await page.locator(segmentInput(copy.id)).fill("副本里的独立文案");
    await waitForSaved(async () => (await savedNodeData(copy.id))?.scriptSegment?.text === "副本里的独立文案" ? true : undefined);
    expect((await savedNodeData(painNode.id)).scriptSegment.text).toBe(textBeforeCopy);

    const { createMultiTenant } = await import("@toonflow/multi-tenant-auth");
    const { default: conf } = await import("../conf");
    const tenants = createMultiTenant(root);
    await tenants.setup("fixture-admin", randomUUID());
    const customerPassword = randomUUID();
    const customer = await tenants.createUser("fixture-customer", customerPassword);
    const customerProject = { ...project, directory: join(root, "multiTenant", "workspaces", customer.id, "studio") };
    await mkdir(join(customerProject.directory, "assets"), { recursive: true });
    const customerCanvas = join(customerProject.directory, "旧画布.json");
    const customerMashup = { name: "001_权限验收.mp4", url: `assets/customerMashup/${randomUUID()}.mp4`, mimeType: "video/mp4" };
    const customerMashupPath = join(customerProject.directory, customerMashup.url);
    const customerMashupSize = 200 * 1024 * 1024;
    await mkdir(join(customerProject.directory, "assets", "customerMashup"));
    await writeFile(customerMashupPath, sourceVideoBytes);
    const paddedVideo = await open(customerMashupPath, "r+");
    try {
      const box = Buffer.alloc(8);
      box.writeUInt32BE(customerMashupSize - sourceVideoBytes.length);
      box.write("free", 4);
      await paddedVideo.write(box, 0, box.length, sourceVideoBytes.length);
      await paddedVideo.truncate(customerMashupSize + 1);
    } finally { await paddedVideo.close(); }
    const guidedSource = "assets/guidedFixture.mp4";
    trimReview = { request: { directory: customerProject.directory, operationId: randomUUID(), source: sceneSource, start: 0, end: 1 }, state: "notFound" };
    const pendingTrim = { ...trimReview.request, ownerId: customer.id, canvasPath: "旧画布.json" };
    const pendingDelete = { ...pendingTrim, canvasPath: "重命名前.json", operationId: randomUUID() };
    const readyTrim = { ...pendingTrim, operationId: randomUUID() };
    const customerVideo = join(customerProject.directory, sceneSource);
    await writeFile(customerVideo, sourceVideoBytes);
    await writeFile(customerCanvas, JSON.stringify({
      toonflowCanvas: true,
      edges: [{ id: "handoff", source: "customerVideo", sourceHandle: "video", target: "customerAnalysis", targetHandle: "in" }],
      viewport: { x: 0, y: 0, zoom: 1 },
      nodes: [
        { id: "staleTrim", type: "remote-videoNode", position: { x: 130, y: 200 },
          data: { pendingTrim, outputs: { video: { dataType: "VIDEO", value: { url: sceneSource, mimeType: "video/mp4" } } } } },
        { id: "ordinaryDelete", type: "remote-textNode", position: { x: 480, y: 550 }, data: { label: "可删除的普通节点" } },
        { id: "deleteTrim", type: "remote-videoNode", position: { x: 130, y: 550 },
          data: { pendingTrim: pendingDelete, outputs: { video: { dataType: "VIDEO", value: { url: sceneSource, mimeType: "video/mp4" } } } } },
        { id: "readyTrim", type: "remote-videoNode", position: { x: 800, y: 550 },
          data: { pendingTrim: readyTrim, outputs: { video: { dataType: "VIDEO", value: { url: sceneSource, mimeType: "video/mp4" } } } } },
        { id: "customerVideo", type: "remote-videoNode", position: { x: 450, y: 200 },
          data: { outputs: { video: { dataType: "VIDEO", value: { url: guidedSource, mimeType: "video/mp4" } } } } },
        { id: "customerAnalysis", type: "remote-frameAnalysisNode", position: { x: 730, y: 200 },
          data: { frameAnalysis: { aiEnabled: false } } },
        { id: "customerMashup", type: "remote-mashupNode", position: { x: 1200, y: 1700 }, data: { mashup: {
          groups: [{ name: "A", clips: [] }, { name: "B", clips: [] }], limit: 1,
          batch: { key: "", target: 1, results: [customerMashup], resolution: "1080p" },
        } } },
      ],
    }));
    await tenants.writeUserSettings(customer.id, {
      ui: { language: "zh-CN", startupAnimation: false },
      general: { canvasShortcuts: { multiSelection: "Shift" } },
      stores: { "toonflow.projectList": { project: customerProject, projectList: [customerProject] } },
    }, 0);
    conf.set("settings.multiTenantEnabled", true);
    process.env.NODE_ENV = "dev";
    delete process.env.TOONFLOW_TRUSTED_CANVAS_BETA;
    process.env.TOONFLOW_BACKGROUND_BETA = "1";
    const { openDatabase, initializeBackgroundBudget } = await import("@toonflow/multi-tenant-db");
    const guidedDatabase = await openDatabase(root, false);
    if (!guidedDatabase) throw new Error("缺少验收数据库");
    try {
      await guidedDatabase.initializeBackgroundJobs();
      await initializeBackgroundBudget(guidedDatabase);
    }
    finally { await guidedDatabase.close(); }
    ffmpeg("-i", customerVideo, "-vf", "fps=30", "-c:v", "libx264", "-c:a", "copy", join(customerProject.directory, guidedSource));
    const hevcSource = "assets/concatHevc.mp4";
    await writeFile(join(customerProject.directory, hevcSource), await readFile(groups[0]!.files[0]!));
    const longSource = "assets/concatOverLimit.mp4";
    ffmpeg("-f", "lavfi", "-i", "color=red:size=64x64:rate=1:duration=121", "-c:v", "libx264", join(customerProject.directory, longSource));
    ordinaryWeb = true;
    const browserAdminOrigin = process.env.TOONFLOW_PLATFORM_ADMIN_ORIGIN;
    const browserAdminIds = process.env.TOONFLOW_PLATFORM_ADMIN_USER_IDS;
    process.env.TOONFLOW_PLATFORM_ADMIN_ORIGIN = origin;
    process.env.TOONFLOW_PLATFORM_ADMIN_USER_IDS = customer.id;
    const adminContext = await browser.createBrowserContext();
    try {
      const adminPage = await adminContext.newPage();
      await adminPage.goto(origin + "/#/multiTenant", { waitUntil: "domcontentloaded" });
      const probe = () => adminPage.evaluate(async () => {
        const headers = { "Content-Type": "application/json", "x-toonflow-workspace": "1" };
        const state = await fetch("/api/multiTenant/state", { headers });
        const creative = await fetch("/api/multiTenant/user/session", { headers });
        const wrongOrigin = await fetch("/api/multiTenant/state", { headers, referrerPolicy: "no-referrer" });
        const stopped = await fetch("/api/multiTenant/enabled", { headers, method: "PUT", body: JSON.stringify({ enabled: false }) });
        const adminBody = await state.json() as { data?: { user?: { id: string } } | null };
        const creativeBody = await creative.json() as { data?: { user: unknown } };
        return {
          admin: adminBody.data?.user?.id, controlStatus: state.status,
          creative: creativeBody.data?.user, foreign: wrongOrigin.status, hostSwitch: stopped.status,
        };
      });
      expect(await probe()).toMatchObject({ controlStatus: 401, creative: null, foreign: 403, hostSwitch: 403 });
      await adminPage.locator('input[autocomplete="username"]').fill(customer.userName);
      await adminPage.locator('input[autocomplete="current-password"]').fill(customerPassword);
      const adminLogin = adminPage.waitForResponse(response => new URL(response.url()).pathname === "/api/multiTenant/login");
      await adminPage.locator('button[type="submit"]').click();
      const response = await adminLogin;
      expect(response.status()).toBe(200);
      expect((await response.json()).data).not.toHaveProperty("token");
      expect(await probe()).toMatchObject({ admin: customer.id, controlStatus: 200, creative: null, foreign: 403, hostSwitch: 403 });
    } finally {
      if (browserAdminOrigin === undefined) delete process.env.TOONFLOW_PLATFORM_ADMIN_ORIGIN;
      else process.env.TOONFLOW_PLATFORM_ADMIN_ORIGIN = browserAdminOrigin;
      if (browserAdminIds === undefined) delete process.env.TOONFLOW_PLATFORM_ADMIN_USER_IDS;
      else process.env.TOONFLOW_PLATFORM_ADMIN_USER_IDS = browserAdminIds;
      await adminContext.close();
    }
    const observed = [];
    for (const simulateCatalogOutage of [false, true]) {
      modelCatalogUnavailable = simulateCatalogOutage;
      const context = await browser.createBrowserContext();
      try {
        let agentRequests = 0;
        let fullScans = 0;
        const newTenantPage = async () => {
          const page = await context.newPage();
          page.on("request", request => {
            const path = new URL(request.url()).pathname;
            if (path === "/api/agent/list") agentRequests++;
            if (path === "/api/ai/media/background/analyze" && request.method() === "POST"
              && request.postData() && !request.postData()?.includes('"expectedSourceRevision"')) fullScans++;
          });
          return page;
        };
        let tenantPage = await newTenantPage();
        await tenantPage.goto(`${origin}/#/workspace`, { waitUntil: "domcontentloaded" });
        await tenantPage.locator('input[autocomplete="username"]').fill(customer.userName);
        await tenantPage.locator('input[autocomplete="current-password"]').fill(customerPassword);
        const catalogResponse = tenantPage.waitForResponse(response => new URL(response.url()).pathname === "/api/ai/models");
        await tenantPage.locator('button[type="submit"]').click();
        expect((await catalogResponse).status()).toBe(simulateCatalogOutage ? 503 : 200);
        const sessionCookie = (await context.cookies()).find(cookie => cookie.name === "toonflowWebSession");
        expect(sessionCookie?.session).toBe(true);
        await tenantPage.waitForSelector(".workspacePage:not([inert]) .canvasPanel:not([inert]), .el-result", { visible: true, timeout: 15000 });
        if (!simulateCatalogOutage) {
          const promoteAsCustomer = (directory: string) => tenantPage.evaluate(async (directory, path) => {
            const response = await fetch("/api/workspaces/promoteMashupAsset", {
              method: "POST", headers: { "Content-Type": "application/json", "x-toonflow-workspace": "1" },
              body: JSON.stringify({ directory, canvasPath: "旧画布.json", nodeId: "customerMashup", path }),
            });
            return { status: response.status, body: await response.json() };
          }, directory, customerMashup.url);
          expect((await promoteAsCustomer(customerProject.directory)).status).toBe(403);
          process.env.TOONFLOW_PLATFORM_ADMIN_USER_IDS = customer.id;
          try {
            expect((await promoteAsCustomer(project.directory)).status).toBe(403);
            expect((await promoteAsCustomer(customerProject.directory)).status).toBe(413);
            const clip = await open(customerMashupPath, "r+");
            try { await clip.truncate(customerMashupSize); } finally { await clip.close(); }
            const savedAsset = await promoteAsCustomer(customerProject.directory);
            expect(savedAsset.status).toBe(200);
            const { data: { path } } = z.object({ data: z.object({ path: z.string() }) }).parse(savedAsset.body);
            expect((await stat(join(root, "assets", path))).size).toBe(customerMashupSize);
            expect((await stat(customerMashupPath)).size).toBe(customerMashupSize);
            const { createAgentSession, SessionManager } = await import("@earendil-works/pi-coding-agent");
            const { createAssetContext } = await import("../../agent/assets");
            const cwd = customerProject.directory;
            const { session } = await createAgentSession({
              cwd, agentDir: join(root, "assetAgent"), sessionManager: SessionManager.inMemory(cwd), noTools: "all",
            });
            try {
              const context = session.extensionRunner.createContext();
              const assets = createAssetContext(cwd);
              const read = await assets.execute("asset-read", { action: "read", path }, undefined, undefined, context);
              const details = z.object({ revision: z.string().regex(/^[a-f0-9]{64}$/) }).parse(read.details);
              expect(read.details).toMatchObject({ path, size: customerMashupSize, mimeType: "video/mp4" });
              const copied = await assets.execute("asset-import", { action: "import", path }, undefined, undefined, context);
              const imported = z.object({ workspacePath: z.string() }).parse(copied.details);
              expect(copied.details).toMatchObject({ path, revision: details.revision, mimeType: "video/mp4" });
              expect((await stat(join(cwd, imported.workspacePath))).size).toBe(customerMashupSize);
            } finally { session.dispose(); }
          } finally {
            if (browserAdminIds === undefined) delete process.env.TOONFLOW_PLATFORM_ADMIN_USER_IDS;
            else process.env.TOONFLOW_PLATFORM_ADMIN_USER_IDS = browserAdminIds;
          }
          const skillRequests = (admitted: boolean) => tenantPage.evaluate(async input => {
            const headers = { "Content-Type": "application/json", "x-toonflow-workspace": "1" };
            const list = (directory: string) => fetch("/api/agent/skills?" + new URLSearchParams({ directory }), { headers });
            const upload = (directory: string, content: string) => fetch("/api/agent/skills/import", {
              method: "POST", headers, body: JSON.stringify({ directory, content }),
            });
            const content = "---\nname: workspace-pilot\ndescription: Project pilot fixture\n---\nUse the project pilot instructions.";
            if (!input.admitted) return { denied: (await list(input.own)).status, createDenied: (await upload(input.own, content)).status };
            const session = await (await fetch("/api/multiTenant/user/session", { headers })).json() as { data: { agentEnabled: boolean } };
            const created = await upload(input.own, content);
            const duplicate = await upload(input.own, content);
            const invalid = await upload(input.own, "---\nname: ../outside\ndescription: invalid\n---");
            const foreign = await upload(input.foreign, content);
            const listed = await list(input.own);
            const body = await listed.json() as { data: unknown[] };
            return { created: created.status, duplicate: duplicate.status, invalid: invalid.status, foreign: foreign.status,
              agentEnabled: session.data.agentEnabled, listed: body.data, global: (await fetch("/api/skills/get", { headers })).status };
          }, { admitted, own: customerProject.directory, foreign: project.directory });
          expect(await skillRequests(false)).toEqual({ denied: 403, createDenied: 403 });
          const pilots = process.env.TOONFLOW_WORKSPACE_AGENT_USER_IDS;
          process.env.TOONFLOW_WORKSPACE_AGENT_USER_IDS = customer.id;
          try {
            expect(await skillRequests(true)).toMatchObject({ created: 201, duplicate: 409, invalid: 400, foreign: 403,
              agentEnabled: true, listed: expect.arrayContaining([expect.objectContaining({ name: "workspace-pilot" })]), global: 403 });
            const library = await tenantPage.evaluate(async input => {
              const headers = { "Content-Type": "application/json", "x-toonflow-workspace": "1" };
              const call = async (action: string, inputBody: object = {}) => {
                const response = await fetch("/api/agent/skillLibrary/" + action, {
                  method: "POST", headers, body: JSON.stringify({ directory: input.own, ...inputBody }),
                });
                const body = await response.json() as { data: { item: { id: string; version: string }; items: unknown[]; skill: unknown } };
                return { status: response.status, data: body.data };
              };
              const listed = await call("list");
              const content = [
                "---", "name: library-pilot", "description: Library pilot fixture",
                "metadata:", "  canvasOutputCards: [痛点一, 痛点二, 痛点三]", "---", "Use the pilot draft.",
              ].join("\n");
              const saved = await call("save", { scope: "personal", content });
              if (saved.status !== 200) return { listed: listed.status, saved: saved.status };
              const { id, version } = saved.data.item;
              const loaded = await call("load", { id, version });
              const edited = await call("save", { id, version, content: content.replace("pilot draft", "updated draft") });
              const stale = await call("save", { id, version, content });
              const staleLoad = await call("load", { id, version });
              const archive = await call("archive", { id, version: edited.data.item.version });
              const archivedLoad = await call("load", { id });
              const foreign = await call("list", { directory: input.foreign });
              return {
                listed: listed.data.items, saved: saved.data.item, loaded: loaded.data.skill, stale: stale.status, staleLoad: staleLoad.status,
                archive: archive.data.item, archivedLoad: archivedLoad.status, foreign: foreign.status,
              };
            }, { own: customerProject.directory, foreign: project.directory });
            expect(library).toMatchObject({
              listed: expect.arrayContaining([expect.objectContaining({ name: "workspace-pilot", scope: "project" })]),
              saved: { name: "library-pilot", scope: "personal", archived: false, canvasCompatible: true },
              loaded: { instructions: "Use the pilot draft.", outputTitles: ["痛点一", "痛点二", "痛点三"] },
              stale: 409, staleLoad: 409, archive: { archived: true }, archivedLoad: 404, foreign: 403,
            });
          } finally {
            if (pilots === undefined) delete process.env.TOONFLOW_WORKSPACE_AGENT_USER_IDS;
            else process.env.TOONFLOW_WORKSPACE_AGENT_USER_IDS = pilots;
          }
          const diagnostics = await tenantPage.evaluate(async directory => {
            const headers = { "Content-Type": "application/json", "x-toonflow-workspace": "1" };
            const missing = await fetch("/api/workspaces/files/list?" + new URLSearchParams({ directory: directory + "/missingDiagnosticFixture" }), { headers });
            const report = (body: object, requestHeaders: Record<string, string> = headers) => fetch("/api/workspaces/canvasDiagnostic", {
              method: "POST", headers: requestHeaders, body: JSON.stringify(body),
            });
            const denied = await report({ stage: "load" }, { "Content-Type": "application/json" });
            const rejected = await report({ stage: "load", path: directory });
            const accepted = await report({ stage: "render" });
            const receipt = await accepted.json() as { data?: { diagnosticId?: string } };
            return {
              missing: missing.status, missingId: missing.headers.get("x-toonflow-diagnostic-id"),
              denied: denied.status, rejected: rejected.status, accepted: accepted.status,
              reportedId: receipt.data?.diagnosticId,
            };
          }, customerProject.directory);
          const uuidPattern = /^[a-f0-9-]{36}$/i;
          expect(diagnostics).toMatchObject({ missing: 404, denied: 403, rejected: 400, accepted: 200 });
          expect(diagnostics.missingId).toMatch(uuidPattern);
          expect(diagnostics.reportedId).toMatch(uuidPattern);
          expect(diagnostics.missingId).not.toBe(diagnostics.reportedId);
          const guided = await tenantPage.evaluate(async input => {
            const headers = { "Content-Type": "application/json", "x-toonflow-workspace": "1" };
            const post = (path: string, body: unknown) => fetch(path, { method: "POST", headers, body: JSON.stringify(body) });
            const path = "/api/ai/media/background/analyze";
            const scopedSource = { directory: input.own, videoPath: input.source };
            const analysis = await post(path, scopedSource);
            const payload = await analysis.json();
            const data = payload && typeof payload === "object" && "data" in payload ? payload.data : undefined;
            const version = data && typeof data === "object" && "sourceRevision" in data ? data.sourceRevision : undefined;
            const check = await post(path, { ...scopedSource, expectedSourceRevision: version });
            const stale = await post(path, { ...scopedSource, expectedSourceRevision: "outdated-workspace-version" });
            const foreign = await post(path, { directory: input.foreign, videoPath: input.source, expectedSourceRevision: version });
            const raw = await post("/api/ffmpeg/execute", {});
            const normalizePath = "/api/workspaces/files/normalizeVideo";
            const normalized = await post(normalizePath, { directory: input.own, path: input.hevc });
            const normalizeForeign = await post(normalizePath, { directory: input.foreign, path: "assets/A.mp4" });
            const normalizeEscape = await post(normalizePath, { directory: input.own, path: "../studio/assets/A.mp4" });
            const normalizeLong = await post(normalizePath, { directory: input.own, path: input.long });
            return {
              status: analysis.status, payload, check: await check.json(), stale: await stale.json(), foreign: foreign.status, raw: raw.status,
              normalized: { status: normalized.status, type: normalized.headers.get("Content-Type"), size: (await normalized.arrayBuffer()).byteLength },
              normalizeDenied: [normalizeForeign.status, normalizeEscape.status, normalizeLong.status],
            };
          }, { own: customerProject.directory, foreign: project.directory, source: guidedSource, hevc: hevcSource, long: longSource });
          expect(guided.status).toBe(200);
          expect(guided.foreign).toBe(403);
          expect(guided.raw).toBe(403);
          expect(guided.normalized).toEqual({ status: 200, type: "video/mp4", size: expect.any(Number) });
          expect(guided.normalized.size).toBeGreaterThan(500);
          expect(guided.normalizeDenied).toEqual([403, 400, 413]);
          expect(guided.check).toMatchObject({ data: { matches: true } });
          expect(guided.stale).toMatchObject({ data: { matches: false } });
          const { data: guidedResult } = z.object({ data: z.object({ scenes: z.array(z.object({ image: z.string() })) }) }).parse(guided.payload);
          expect(guidedResult.scenes).toHaveLength(3);
          for (const shot of guidedResult.scenes) {
            const preview = await readFile(join(customerProject.directory, shot.image));
            expect(preview.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
          }
          const firstScan = fullScans;
          const customerAnalysis = '.vue-flow__node[data-id="customerAnalysis"]';
          await tenantPage.locator(`${customerAnalysis} .titleBar`).setTimeout(5000).click();
          await tenantPage.locator('xpath=//div[@data-id="customerAnalysis"]//button[normalize-space(.)="开始拉片" and not(@disabled)]').setTimeout(8000).click();
          await tenantPage.waitForSelector(`${customerAnalysis} .resultSummary`, { visible: true, timeout: 15000 });
          expect(fullScans).toBe(firstScan + 1);
          async function readCustomerAnalysis() {
            const saved = z.object({ nodes: z.array(z.object({ id: z.string(), data: z.record(z.string(), z.unknown()) })) })
              .parse(JSON.parse(await readFile(customerCanvas, "utf8")));
            return saved.nodes.find(({ id }) => id === "customerAnalysis")?.data;
          }
          const analysisSnapshot = z.object({ manifest: z.string(), scenes: z.array(z.object({ start: z.number(), end: z.number() })) });
          const reportResult = analysisSnapshot.extend({
            backgroundReview: z.object({ assignments: z.array(z.object({ referenceShot: z.number().nullable() })) }),
          });
          await waitForSaved(async () => {
            const result = z.object({ lastResult: analysisSnapshot }).safeParse((await readCustomerAnalysis())?.frameAnalysis);
            return result.success && result.data.lastResult.scenes.length === 3 ? result.data.lastResult : undefined;
          });
          await tenantPage.locator('xpath=//div[@data-id="customerAnalysis"]//button[normalize-space(.)="查看结果" and not(@disabled)]').setTimeout(5000).click();
          await tenantPage.locator('.analysisReport button[aria-label="查看镜头 S02"]').setTimeout(5000).click();
          await tenantPage.waitForSelector('.analysisReport button[aria-label="查看镜头 S02"][aria-pressed="true"]', { timeout: 5000 });
          const mergeShot = await tenantPage.waitForSelector(
            'xpath=//div[contains(@class,"analysisReport")]//button[normalize-space(.)="与上一镜头合并" and not(@disabled)]',
            { visible: true, timeout: 5000 });
          if (!mergeShot) throw Error("缺少合并镜头按钮");
          await mergeShot.focus();
          const [mergeResponse] = await Promise.all([
            tenantPage.waitForResponse(response => {
              const url = new URL(response.url());
              return response.request().method() === "PUT" && url.pathname === "/api/workspaces/files/write"
                && /\/analysisEdit[\da-f]+\.json$/.test(url.searchParams.get("path") ?? "");
            }, { timeout: 10000 }),
            tenantPage.keyboard.press("Enter"),
          ]);
          expect(mergeResponse.status()).toBe(200);
          await waitForSaved(async () => {
            const result = z.object({ lastResult: analysisSnapshot }).safeParse((await readCustomerAnalysis())?.frameAnalysis);
            return result.success && result.data.lastResult.scenes.length === 2 ? result.data.lastResult : undefined;
          });
          await tenantPage.waitForFunction(() => Reflect.get(globalThis, "document").querySelectorAll('.analysisReport .sceneItem').length === 2,
            { timeout: 5000 });
          await tenantPage.locator('[role="dialog"] button[aria-label="查看镜头 S01"]').setTimeout(5000).click();
          await tenantPage.select('[role="dialog"] select[aria-label="修改镜头背景组"]', "1");
          await waitForSaved(async () => {
            const parsed = z.object({ lastResult: reportResult }).safeParse((await readCustomerAnalysis())?.frameAnalysis);
            return parsed.success && parsed.data.lastResult.backgroundReview.assignments[0]?.referenceShot === 1 ? true : undefined;
          });
          await tenantPage.locator('[role="dialog"] button[aria-label="查看镜头 S02"]').setTimeout(5000).click();
          await tenantPage.select('[role="dialog"] select[aria-label="修改镜头背景组"]', "1");
          const sourceReport = await waitForSaved(async () => {
            const parsed = z.object({ lastResult: reportResult }).safeParse((await readCustomerAnalysis())?.frameAnalysis);
            return parsed.success && parsed.data.lastResult.backgroundReview.assignments[1]?.referenceShot === 1
              ? analysisSnapshot.parse(parsed.data.lastResult) : undefined;
          });
          expect(sourceReport.scenes).toHaveLength(2);
          const modelCallsBeforeReuse = sentReasoningBudgets.length;
          await tenantPage.locator('[role="dialog"]:has(.sceneList) .el-dialog__headerbtn').click();
          await tenantPage.waitForSelector('[role="dialog"] .sceneList', { hidden: true, timeout: 5000 });
          await tenantPage.locator(`${customerAnalysis} .titleBar`).setTimeout(5000).click();
          await tenantPage.locator('xpath=//div[@data-id="customerAnalysis"]//button[normalize-space(.)="视频翻拍" and not(@disabled)]').setTimeout(5000).click();
          await tenantPage.waitForSelector(".remakeStages", { visible: true, timeout: 5000 });
          await tenantPage.locator('xpath=//button[normalize-space(.)="沿用拉片结果" and not(@disabled)]').setTimeout(8000).click().catch(async error => {
            const panel = await tenantPage.$eval(".remakeBody", element => Reflect.get(element, "innerText"));
            throw Error(`旧拉片结果未能用于翻拍：${panel}`, { cause: error });
          });
          const carried = await waitForSaved(async () => {
            const parsed = z.object({ analysis: analysisSnapshot, shots: z.array(z.object({ group: z.number().nullable() })) })
              .safeParse((await readCustomerAnalysis())?.guidedRemake);
            return parsed.success ? parsed.data : undefined;
          });
          expect(carried.analysis).toEqual(sourceReport);
          expect(carried.shots.map(({ group }) => group)).toEqual([1, 1]);
          expect(fullScans).toBe(firstScan + 1);
          expect(sentReasoningBudgets).toHaveLength(modelCallsBeforeReuse);
          await tenantPage.locator('[role="dialog"]:has(.remakeStages) .el-dialog__headerbtn').click();
          await tenantPage.waitForSelector(".remakeStages", { hidden: true, timeout: 5000 });
          await tenantPage.reload({ waitUntil: "domcontentloaded" });
          await tenantPage.locator(`${customerAnalysis} .titleBar`).setTimeout(8000).click();
          await tenantPage.locator('xpath=//div[@data-id="customerAnalysis"]//button[normalize-space(.)="视频翻拍" and not(@disabled)]').setTimeout(5000).click();
          const persistedRemake = await tenantPage.waitForSelector(".remakeSummary", { visible: true, timeout: 8000 });
          expect(await persistedRemake?.evaluate(element => element.textContent)).toContain("2 段 · 1 组背景");
          expect(fullScans).toBe(firstScan + 1);
          await tenantPage.locator('[role="dialog"]:has(.remakeStages) .el-dialog__headerbtn').click();
          await tenantPage.waitForSelector(".remakeStages", { hidden: true, timeout: 5000 });
          await tenantPage.locator('.vue-flow__node[data-id="staleTrim"] .titleBar').click();
          await tenantPage.locator('xpath=//button[normalize-space(.)="截取片段"]').click();
          const check = tenantPage.locator('xpath=//button[normalize-space(.)="检查并恢复" and not(@disabled)]');
          const clear = tenantPage.locator('xpath=//button[normalize-space(.)="清除未提交记录"]');
          const savedTrim = async () => JSON.parse(await readFile(customerCanvas, "utf8")).nodes[0].data.pendingTrim;
          await check.click();
          await clear.wait();
          expect(await savedTrim()).toEqual(pendingTrim);
          expect(trimChecks).toBe(1);

          trimReview.state = "queued";
          await clear.click();
          await check.wait();
          expect(await savedTrim()).toEqual(pendingTrim);
          expect(trimChecks).toBe(2);

          trimReview.state = "notFound";
          await check.click();
          await clear.click();
          await tenantPage.waitForSelector('.videoActionPanel', { hidden: true });
          expect(await savedTrim()).toBeUndefined();
          expect(await readFile(customerVideo)).toEqual(sourceVideoBytes);
          expect(trimChecks).toBe(4);

          const deleteNode = '.vue-flow__node[data-id="deleteTrim"]';
          const ordinaryDelete = '.vue-flow__node[data-id="ordinaryDelete"]';
          const deleteButton = tenantPage.locator(`${deleteNode} button[aria-label="移除节点"]`).setTimeout(5000);
          trimReview.request = { ...trimReview.request, operationId: pendingDelete.operationId };
          trimReview.state = "queued";
          await tenantPage.locator(`${ordinaryDelete} .titleBar`).click();
          await tenantPage.keyboard.down("Shift");
          await tenantPage.locator(`${deleteNode} .titleBar`).click();
          await tenantPage.keyboard.up("Shift");
          expect(await tenantPage.$(`${ordinaryDelete}.selected`)).not.toBeNull();
          expect(await tenantPage.$(`${deleteNode}.selected`)).not.toBeNull();
          await tenantPage.keyboard.press("Backspace");
          await tenantPage.waitForSelector(ordinaryDelete, { hidden: true, timeout: 5000 });
          await tenantPage.waitForSelector('xpath=//*[@role="alert" and contains(., "截取正在排队")]', { visible: true, timeout: 5000 });
          expect(await tenantPage.$(deleteNode)).not.toBeNull();
          expect(trimChecks).toBe(5);

          trimReview.state = "notFound";
          await deleteButton.click();
          await tenantPage.waitForSelector(deleteNode, { hidden: true, timeout: 5000 });

          const readyNode = '.vue-flow__node[data-id="readyTrim"]';
          trimReview.request = { ...trimReview.request, operationId: readyTrim.operationId };
          trimReview.state = "ready";
          await tenantPage.locator(`${readyNode} .titleBar`).setTimeout(5000).click();
          await tenantPage.locator(`${readyNode} button[aria-label="移除节点"]`).setTimeout(5000).click();
          await tenantPage.waitForSelector('xpath=//*[@role="alert" and contains(., "请先检查并恢复截取结果")]', { visible: true, timeout: 5000 });
          expect(await tenantPage.$(readyNode)).not.toBeNull();

          const removedFromDisk = async () => {
            const saved = JSON.parse(await readFile(customerCanvas, "utf8"));
            return !saved.nodes.some((item: { id: string }) => ["deleteTrim", "ordinaryDelete"].includes(item.id));
          };
          const deletionDeadline = Date.now() + 5000;
          while (!await removedFromDisk() && Date.now() < deletionDeadline) await Bun.sleep(50);
          expect(await removedFromDisk()).toBe(true);
          await tenantPage.reload({ waitUntil: "domcontentloaded" });
          await tenantPage.waitForSelector(readyNode, { visible: true, timeout: 8000 });
          expect(await tenantPage.$(deleteNode)).toBeNull();
          expect(await tenantPage.$(ordinaryDelete)).toBeNull();
          expect(JSON.parse(await readFile(customerCanvas, "utf8")).nodes.find((item: { id: string }) => item.id === "readyTrim").data.pendingTrim).toEqual(readyTrim);
          expect(await readFile(customerVideo)).toEqual(sourceVideoBytes);
          expect(trimChecks).toBe(7);
          expect(trimSubmissions).toBe(0);

          // Stop the previous canvas instance before writing a new fixture to the same file.
          await tenantPage.close();
          const swapCanvas = JSON.parse(await readFile(customerCanvas, "utf8"));
          swapCanvas.nodes = [
            { id: "swapVideo", type: "remote-videoNode", position: { x: 130, y: 200 },
              data: { outputs: { video: { dataType: "VIDEO", value: { url: guidedSource, mimeType: "video/mp4" } } } } },
            { id: "customerSwap", type: "remote-frameAnalysisNode", position: { x: 450, y: 200 },
              data: { frameAnalysis: { aiEnabled: false } } },
          ];
          swapCanvas.edges = [{ id: "swapHandoff", source: "swapVideo", sourceHandle: "video", target: "customerSwap", targetHandle: "in" }];
          await writeFile(customerCanvas, JSON.stringify(swapCanvas));
          const swapOutput = "assets/swapFixture.mp4";
          await writeFile(join(customerProject.directory, swapOutput), await readFile(join(customerProject.directory, guidedSource)));
          const swapPage = await newTenantPage();
          tenantPage = swapPage;
          await swapPage.goto(`${origin}/#/workspace`, { waitUntil: "domcontentloaded" });
          const openSwap = async () => {
            await swapPage.locator('.vue-flow__node[data-id="customerSwap"] .titleBar').setTimeout(8000).click();
            await swapPage.locator('xpath=//div[@data-id="customerSwap"]//button[normalize-space(.)="视频翻拍" and not(@disabled)]').setTimeout(5000).click().catch(async error => {
              const node = await swapPage.$eval('.vue-flow__node[data-id="customerSwap"]', element => element.textContent);
              throw new Error(`换品节点未就绪：${node}`, { cause: error });
            });
          };
          const readSwap = async () => {
            const { nodes } = JSON.parse(await readFile(customerCanvas, "utf8"));
            return nodes.find((node: { id: string }) => node.id === "customerSwap")?.data?.guidedRemake;
          };
          await openSwap();
          await swapPage.waitForSelector('xpath=//button[normalize-space(.)="一键换品" and not(@disabled)]', { timeout: 5000 });
          const replacement = join(customerProject.directory, guidedResult.scenes[1]!.image);
          const productInput = await swapPage.waitForSelector('input[aria-label="新商品参考图"]');
          if (!productInput) throw new Error("换品入口缺少商品参考图");
          await productInput.toElement("input").then(input => input.uploadFile(replacement));
          await swapPage.waitForSelector('xpath=//*[@role="status" and contains(.,"新商品参考图已保存")]', { timeout: 12000 });
          const swap = await readSwap();
          expect(swap.source).toBe(guidedSource);
          expect(swap.analysis.scenes).toHaveLength(3);
          expect(await readFile(join(customerProject.directory, swap.productSwap.reference.path))).toEqual(await readFile(replacement));
          expect(swapRequests).toEqual([]);
          swapFixture = { cuts: [0, ...swap.analysis.scenes.slice(1).map((shot: { start: number }) => shot.start), swap.analysis.scenes.at(-1).end], output: swapOutput };
          await swapPage.reload({ waitUntil: "domcontentloaded" });
          await openSwap();
          await swapPage.locator('xpath=//button[normalize-space(.)="生成换品视频" and not(@disabled)]').setTimeout(8000).click();
          await swapPage.waitForSelector('.el-message-box', { visible: true, timeout: 5000 });
          expect(await swapPage.$eval('.el-message-box', element => element.textContent)).toContain("生成 3 段换品视频");
          expect(swapRequests).toEqual([]);
          await swapPage.locator('.el-message-box .el-button--primary').click();
          await swapPage.waitForSelector(".el-overlay.is-message-box", { hidden: true, timeout: 5000 });
          await swapPage.locator('xpath=//button[normalize-space(.)="合成并导出" and not(@disabled)]').setTimeout(10000).click();
          const completion = await swapPage.waitForSelector(
            'xpath=//*[contains(@class,"remakeBody")]//*[@role="alert" or (@role="status" and contains(.,"成片已合成并放到画布"))]',
            { visible: true, timeout: 8000 },
          ).catch(error => {
            const operations = swapRequests.map(entry => entry.operation).join(", ");
            throw new Error(`未收到换品合成结果，已发起的操作：${operations}`, { cause: error });
          });
          expect(await completion?.evaluate(element => element.textContent)).toBe("成片已合成并放到画布。");
          expect(swapRequests.map(entry => entry.operation)).toEqual(["prepare", "status", "confirm", "status", "finish"]);
          expect(swapRequests[0]?.body).toMatchObject({ videoPath: guidedSource, cuts: swapFixture.cuts.slice(1, -1) });
          const sent = z.object({ shots: z.array(z.object({ image: z.unknown(), prompt: z.string() })) }).parse(swapRequests[2]?.body);
          expect(sent.shots.map(({ image }) => image)).toEqual(Array(3).fill(swap.productSwap.reference));
          for (const { prompt } of sent.shots) {
            expect(prompt).toContain("只替换原视频中出现的商品");
            expect(prompt).toMatch(/镜头.*人物/);
            expect(prompt).not.toContain("仅使用背景参考换景");
            expect(prompt).toContain("不得新增人物、手或动作");
            expect(prompt).toContain("标签图案");
          }
          const picture = { path: "assets/original-room.png", mimeType: "image/png" };
          expect(remakeMovieOptions({
            shots: [{ group: 1, productPrompt: "保留原标签" }],
            groups: [{ id: 1, picture }],
          })).toEqual([{ image: picture, prompt: "仅使用背景参考换景，保持原镜头时间、真实人物与商品、手部和字幕。商品展示要求：保留原标签" }]);
          const completedSwap = await readSwap();
          expect(completedSwap.job).toMatchObject({ phase: "completed", result: swapOutput });
          const savedOutput = JSON.parse(await readFile(customerCanvas, "utf8")).nodes.find((node: { id: string }) => node.id === completedSwap.job.outputId);
          expect(savedOutput?.data).toMatchObject({ label: "换品成片", outputs: { video: { value: { url: swapOutput } } } });
          swapFixture = undefined;

          await tenantPage.close();
          const transcriptionExecutable = join(root, "speechRecognizer");
          const transcriptionModel = join(root, "speechModel");
          const transcriptionInvocations = join(root, "transcriptionInvocations");
          const recognizeSpeech = "test -s speech.wav && printf '%s\\n' '这是视频里的原文案。' > transcript.txt\n";
          await writeFile(transcriptionExecutable, "#!/bin/sh\nprintf '%s\\n' started >> " + JSON.stringify(transcriptionInvocations)
            + "\nprintf '%s\\n' 'whisper_print_progress_callback: progress =  42%' >&2\nsleep 11\n" + recognizeSpeech, { mode: 0o700 });
          await writeFile(transcriptionModel, "offline model fixture");
          const transcriptionVideo = join(root, "speechFixture.webm");
          ffmpeg("-i", customerVideo, "-c:v", "libvpx-vp9", "-c:a", "libopus", transcriptionVideo);
          const extractionCanvas = {
            toonflowCanvas: true, viewport: { x: 0, y: 0, zoom: 1 }, edges: [],
            nodes: [{ id: "uploadForScript", type: "remote-videoNode", position: { x: 130, y: 200 }, data: {} }],
          };
          await writeFile(customerCanvas, JSON.stringify(extractionCanvas));
          tenantPage = await newTenantPage();
          await tenantPage.evaluateOnNewDocument(() => {
            for (const name of ["SpeechRecognition", "webkitSpeechRecognition"]) {
              Object.defineProperty(globalThis, name, { configurable: true, value: undefined });
            }
          });
          let droppedCanvasWrites = 0;
          let interruptedUploadFolders = 0;
          let onUploadFolder: (resume: () => void) => void;
          const uploadFolder = new Promise<() => void>(resolve => { onUploadFolder = resolve; });
          let onUploadPreview: ((resume: () => void) => void) | undefined;
          const uploadPreview = new Promise<() => void>(resolve => { onUploadPreview = resolve; });
          const uploadedChunkAttempts: [string | null, string | null][] = [];
          let competingWrite: Promise<void> | undefined;
          const delayedNodeRequests: (() => void)[] = [];
          let delayOptionalNode = true;
          let videoNodeRequests = 0;
          await tenantPage.setRequestInterception(true);
          tenantPage.on("request", request => {
            const url = new URL(request.url());
            if (!interruptedUploadFolders && url.pathname === "/api/workspaces/files/mkdir"
              && request.postData()?.includes('"path":"assets/uploadForScript"')) {
              interruptedUploadFolders++;
              return onUploadFolder(() => { void request.abort("connectionreset"); });
            }
            if (request.method() === "PUT" && url.pathname === "/api/workspaces/files/write"
              && url.searchParams.get("path")?.startsWith("assets/uploadForScript/")) {
              uploadedChunkAttempts.push([url.searchParams.get("uploadId"), url.searchParams.get("offset")]);
              if (uploadedChunkAttempts.length === 1) return void request.respond({ status: 400, contentType: "application/json",
                body: JSON.stringify({ code: 400, data: { code: "EUPLOADINTERRUPTED" }, message: "上传连接中断" }) });
            }
            if (onUploadPreview && request.method() === "GET" && url.pathname === "/api/workspaces/files/read"
              && url.searchParams.get("path")?.startsWith("assets/uploadForScript/")) {
              onUploadPreview(() => { void request.continue(); });
              onUploadPreview = undefined;
              return;
            }
            if (url.pathname === "/api/nodes/files") {
              const name = url.searchParams.get("name");
              if (name === "videoNode") videoNodeRequests++;
              if (delayOptionalNode && name === "mashupNode") {
                delayedNodeRequests.push(() => { void request.continue(); });
                return;
              }
            }
            const canvasWrite = request.method() === "PUT" && url.pathname === "/api/workspaces/files/write" && url.searchParams.get("path") === "旧画布.json";
            const payload = canvasWrite ? request.postData() : undefined;
            if (!droppedCanvasWrites && payload?.includes("assets/uploadForScript/")) {
              droppedCanvasWrites++;
              return void request.abort("connectionreset");
            }
            if (!competingWrite && payload?.includes("另一页保存时的本地改稿")) {
              const saved = JSON.parse(payload);
              saved.nodes.find((node: { id: string }) => node.id === "uploadForScript").data.label = "另一页保存的视频名称";
              competingWrite = writeFile(customerCanvas, JSON.stringify(saved)).then(() => request.abort("connectionreset"));
              return;
            }
            void request.continue();
          });
          await tenantPage.goto(`${origin}/#/workspace`, { waitUntil: "domcontentloaded" });
          await tenantPage.locator('button.addNodeButton:not([disabled])').setTimeout(11000).click();
          const previewMenu = await tenantPage.waitForSelector('button[role="menuitem"][title="文案编辑"]', { visible: true, timeout: 6000 });
          expect(previewMenu).not.toBeNull();
          expect(videoNodeRequests).toBe(1);
          await tenantPage.keyboard.press("Escape");
          const extractionInput = await tenantPage.waitForSelector('[data-id="uploadForScript"] input[aria-label="选择视频"]');
          if (!extractionInput) throw new Error("视频上传入口未就绪");
          const occupyUploadSlots = (directory: string, uploadIds: string[], cancel: boolean) => Promise.all(uploadIds.map(async (uploadId, index) => {
            const query = new URLSearchParams({
              directory, path: `assets/occupied-slot-${index}.mp4`, exclusive: "true", uploadId, offset: "0", total: "2",
            });
            if (cancel) query.set("uploadCancel", "true");
            const response = await fetch("/api/workspaces/files/write?" + query, {
              method: "PUT", headers: { "x-toonflow-workspace": "1", "content-type": "application/octet-stream" },
              body: new Uint8Array(cancel ? 0 : 1),
            });
            return response.status;
          }));
          const uploadIds = [randomUUID(), randomUUID()];
          expect(await tenantPage.evaluate(occupyUploadSlots, customerProject.directory, uploadIds, false)).toEqual([200, 200]);
          dropUploadReceipt = true;
          await extractionInput.toElement("input").then(input => input.uploadFile(transcriptionVideo));
          try {
            const resume = await uploadFolder;
            let queuedUpload: ReturnType<typeof tenantPage.waitForResponse>;
            try {
              await tenantPage.waitForSelector('xpath=//*[@data-id="uploadForScript"]//*[@role="status" and contains(.,"正在准备上传")]', { timeout: 3000 });
              queuedUpload = tenantPage.waitForResponse(response => response.status() === 429
                && new URL(response.url()).searchParams.get("path")?.startsWith("assets/uploadForScript/") === true);
            } finally { resume(); }
            expect((await (await queuedUpload).json()).data.code).toBe("EUPLOADCAPACITY");
            await tenantPage.waitForSelector('xpath=//*[@data-id="uploadForScript"]//*[@role="status" and contains(.,"正在等待其他文件上传")]', { timeout: 5000 });
          } finally {
            expect(await tenantPage.evaluate(occupyUploadSlots, customerProject.directory, uploadIds, true)).toEqual([200, 200]);
          }
          const extractScript = tenantPage.locator('xpath=//*[@data-id="uploadForScript"]//button[normalize-space(.)="提取文案" and not(@disabled)]').setTimeout(8000);
          const resumePreview = await uploadPreview;
          try {
            await tenantPage.waitForSelector('xpath=//*[@data-id="uploadForScript"]//*[@role="status" and contains(.,"正在读取") and contains(.,"预览")]', { timeout: 5000 });
            await extractScript.wait();
          } finally { resumePreview(); }
          expect(delayedNodeRequests.length).toBeGreaterThan(0);
          delayOptionalNode = false;
          delayedNodeRequests.forEach(release => release());
          await waitForSaved(async () => {
            const { nodes } = JSON.parse(await readFile(customerCanvas, "utf8"));
            return nodes.find((node: { id: string }) => node.id === "uploadForScript")?.data.outputs?.video?.value?.url;
          });
          expect(droppedUploadReceipts).toBe(1);
          expect(interruptedUploadFolders).toBe(1);
          const firstChunk = uploadedChunkAttempts[0];
          expect(firstChunk).toEqual([expect.stringMatching(/^[a-f0-9-]{36}$/), "0"]);
          expect(uploadedChunkAttempts[1]).toEqual(firstChunk);
          expect(uploadedChunkAttempts[2]).toEqual(firstChunk);
          expect(droppedCanvasWrites).toBe(1);
          await tenantPage.reload({ waitUntil: "domcontentloaded" });
          delete process.env.TOONFLOW_LOCAL_ASR_EXECUTABLE;
          delete process.env.TOONFLOW_LOCAL_ASR_MODEL;
          await tenantPage.waitForFunction(`(() => {
            const player = document.querySelector('[data-id="uploadForScript"] video');
            return player instanceof HTMLVideoElement && player.readyState >= player.HAVE_CURRENT_DATA;
          })()`, { timeout: 8000 });
          expect(await tenantPage.$eval('[data-id="uploadForScript"] .scriptAction button', button => {
            const { left, top, width, height } = button.getBoundingClientRect();
            const player = button.closest(".videoContent")?.querySelector(".videoPlayer")?.getBoundingClientRect();
            const hit = button.ownerDocument.elementFromPoint(left + width / 2, top + height / 2);
            return Boolean(player && top >= player.bottom && button.contains(hit));
          })).toBe(true);
          await extractScript.click();
          await tenantPage.waitForSelector('xpath=//*[contains(@class,"scriptEditor")]//*[@role="alert" and contains(.,"服务器尚未配置本地语音识别")]', { timeout: 6000 });
          await tenantPage.locator('button[aria-label="适应视图"]').click();
          process.env.TOONFLOW_LOCAL_ASR_EXECUTABLE = transcriptionExecutable;
          process.env.TOONFLOW_LOCAL_ASR_MODEL = transcriptionModel;
          await tenantPage.evaluate(() => {
            const fetchOriginal = globalThis.fetch;
            Reflect.deleteProperty(AbortSignal, "any");
            const droppedReplies: string[] = [];
            const starts: string[] = [];
            Reflect.set(globalThis, "transcriptionFixtureRequests", { droppedReplies, starts });
            Reflect.set(globalThis, "fetch", async (...args: Parameters<typeof fetch>) => {
              const response = await fetchOriginal(...args);
              const path = new URL(response.url).pathname;
              const start = path === "/api/workspaces/transcribe/jobs/start";
              const status = path === "/api/workspaces/transcribe/jobs/status";
              if (start) starts.push(JSON.parse(String(args[1]?.body)).jobId);
              if ((start || status || path === "/api/workspaces/transcribe") && !droppedReplies.includes(path)) {
                droppedReplies.push(path);
                void response.body?.cancel().catch(() => {});
                throw new TypeError("transcription transport disconnected after server accepted the request");
              }
              return response;
            });
          });
          await extractScript.click();
          await tenantPage.waitForSelector('xpath=//*[contains(@class,"scriptEditor")]//*[@role="status" and contains(.,"42%")]', { timeout: 9000 });
          await tenantPage.waitForSelector('xpath=//*[contains(@class,"scriptEditor")]//details/pre[normalize-space(.)="这是视频里的原文案。"]', { timeout: 18000 });
          const reconnect = await tenantPage.evaluate(() => Reflect.get(globalThis, "transcriptionFixtureRequests"));
          expect(reconnect.droppedReplies).toEqual(["/api/workspaces/transcribe/jobs/start", "/api/workspaces/transcribe/jobs/status"]);
          expect(reconnect.starts).toEqual([expect.stringMatching(/^[a-f0-9-]{36}$/), reconnect.starts[0]]);
          expect(await readFile(transcriptionInvocations, "utf8")).toBe("started\n");
          await waitForSaved(async () => {
            const saved = JSON.parse(await readFile(customerCanvas, "utf8"));
            return saved.nodes.find((node: { type: string }) => node.type === "remote-scriptEditorNode")?.data.scriptEditor?.originalText;
          });
          await tenantPage.reload({ waitUntil: "domcontentloaded" });
          const uploaded = JSON.parse(await readFile(customerCanvas, "utf8")).nodes.find(
            (node: { id: string }) => node.id === "uploadForScript").data.outputs.video.value;
          const jobAccess = await tenantPage.evaluate(async (directory, foreignDirectory, path, jobId) => {
            const headers = { "content-type": "application/json", "x-toonflow-workspace": "1" };
            const request = (action: string, body: object, credentials: "omit" | "same-origin" = "same-origin") =>
              fetch("/api/workspaces/transcribe/jobs/" + action, { method: "POST", headers, credentials, body: JSON.stringify(body) });
            const lookup = { directory, jobId };
            const canceled = { directory, jobId: crypto.randomUUID() };
            const foreign = await request("status", { ...lookup, directory: foreignDirectory });
            const unauthenticated = await request("status", lookup, "omit");
            const conflictingSource = await request("start", { ...lookup, path, revision: "0".repeat(64) });
            const cancellation = await request("cancel", canceled);
            const delayedStart = await request("start", { ...canceled, path });
            return {
              foreign: foreign.status, unauthenticated: unauthenticated.status, conflictingSource: conflictingSource.status,
              cancellation: await cancellation.json(), delayedStart: await delayedStart.json(),
            };
          }, customerProject.directory, project.directory, uploaded.url, reconnect.starts[0]);
          expect(jobAccess).toMatchObject({
            foreign: 403, unauthenticated: 401, conflictingSource: 409,
            cancellation: { data: { state: "canceled" } }, delayedStart: { data: { state: "canceled" } },
          });
          const canceledExecutable = join(root, "cancelSpeechRecognizer");
          await writeFile(canceledExecutable, "#!/bin/sh\nexec sleep 60\n", { mode: 0o700 });
          process.env.TOONFLOW_LOCAL_ASR_EXECUTABLE = canceledExecutable;
          const streamOutcomes = await tenantPage.evaluate(async (directory, path) => {
            const headers = { "content-type": "application/json", "x-toonflow-workspace": "1", accept: "text/event-stream" };
            const request = (revision?: string) => JSON.stringify({ directory, path, revision });
            const controller = new AbortController();
            const response = await fetch("/api/workspaces/transcribe", { method: "POST", headers, body: request(), signal: controller.signal });
            const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
            let pending = "";
            while (!pending.includes(": waiting\n\n")) {
              const next = await reader.read();
              if (next.done) throw new Error("转写提前结束");
              pending += next.value;
            }
            controller.abort();
            await reader.cancel().catch(() => {});
            const wrongRevision = "0".repeat(64);
            const deadline = Date.now() + 6000;
            while (Date.now() < deadline) {
              const checked = await fetch("/api/workspaces/transcribe", { method: "POST", headers, body: request(wrongRevision) });
              const result = await checked.text();
              const frame = result.split("\n").find(line => line.startsWith('data: {"result":'));
              const streamedStatus = JSON.parse(frame?.slice(6) ?? "null")?.result.code;
              if (streamedStatus === 429) {
                await new Promise(resolve => setTimeout(resolve, 150));
                continue;
              }
              const json = await fetch("/api/workspaces/transcribe", {
                method: "POST", headers: { ...headers, accept: "application/json" }, body: request(wrongRevision),
              });
              const body = await json.json() as { code: number };
              return { pending, streamedStatus, jsonStatus: json.status, jsonCode: body.code };
            }
            throw new Error("取消转写后没有释放处理名额");
          }, customerProject.directory, uploaded.url);
          expect(streamOutcomes).toMatchObject({ streamedStatus: 409, jsonStatus: 409, jsonCode: 409 });
          expect(streamOutcomes.pending).toContain(": waiting\n\n");
          await writeFile(transcriptionExecutable, "#!/bin/sh\n" + recognizeSpeech, { mode: 0o700 });
          process.env.TOONFLOW_LOCAL_ASR_EXECUTABLE = transcriptionExecutable;
          const videoWithoutAudio = "assets/withoutSpeech.webm";
          ffmpeg("-i", transcriptionVideo, "-c:v", "copy", "-an", join(customerProject.directory, videoWithoutAudio));
          const missingAudio = await tenantPage.evaluate(async (directory, path) => {
            const response = await fetch("/api/workspaces/transcribe", {
              method: "POST", headers: { "content-type": "application/json", "x-toonflow-workspace": "1" },
              body: JSON.stringify({ directory, path }),
            });
            return { status: response.status, body: await response.json() };
          }, customerProject.directory, videoWithoutAudio);
          expect(missingAudio).toMatchObject({ status: 422, body: { code: 422, message: "无法读取视频音轨，请确认视频含有口播" } });
          const editedScript = '.scriptEditor textarea[aria-label="未分段文案"]';
          await tenantPage.locator(editedScript).setTimeout(15000).fill("这是用户改过的文案。");
          await tenantPage.locator('button[aria-label="适应视图"]').click();
          const overwritePrompts: string[] = [];
          let replaceScript = false;
          tenantPage.on("dialog", dialog => {
            if (dialog.type() === "beforeunload") return void dialog.accept();
            overwritePrompts.push(dialog.message());
            void (replaceScript ? dialog.accept() : dialog.dismiss());
          });
          await extractScript.click();
          const extraction = await waitForSaved(async () => {
            const saved = JSON.parse(await readFile(customerCanvas, "utf8"));
            const editors = saved.nodes.filter((node: { type: string }) => node.type === "remote-scriptEditorNode");
            return editors[0]?.data.scriptRawDraft === "这是用户改过的文案。" ? { saved, editors } : undefined;
          });
          expect(extraction.editors).toHaveLength(1);
          expect(extraction.saved.edges).toEqual([expect.objectContaining({
            source: "uploadForScript", sourceHandle: "video", target: extraction.editors[0].id, targetHandle: "video",
          })]);
          expect(extraction.editors[0].data.scriptEditor.originalText).toBe("这是视频里的原文案。");
          const draftText = await tenantPage.$eval(".scriptEditor [aria-label='文案分析']",
            element => element.textContent || "");
          expect(draftText).toContain("分析文案");
          expect(overwritePrompts).toEqual([]);

          const persistedVideoPath = extraction.saved.nodes.find((node: { id: string }) => node.id === "uploadForScript").data.outputs.video.value.url;
          const restoredRevision = tenantPage.waitForResponse(response => {
            const url = new URL(response.url());
            return url.pathname === "/api/workspaces/files/read" && url.searchParams.get("path") === persistedVideoPath
              && url.searchParams.get("revision") === "true";
          });
          await tenantPage.reload({ waitUntil: "domcontentloaded" });
          const revisionResponse = await restoredRevision;
          expect(await revisionResponse.json()).toMatchObject({ data: { revision: uploaded.revision } });
          await tenantPage.waitForFunction(selector =>
            Reflect.get(globalThis, "document").querySelector(selector)?.value === "这是用户改过的文案。"
          , { timeout: 12000 }, editedScript);

          await tenantPage.goto("about:blank", { waitUntil: "domcontentloaded" });
          const uploadedSource = extraction.saved.nodes.find((node: { id: string }) => node.id === "uploadForScript").data.outputs.video.value;
          delete uploadedSource.revision;
          const replacementTranscription = join(root, "replacementSpeech.webm");
          ffmpeg("-i", join(customerProject.directory, guidedSource), "-c:v", "libvpx-vp9", "-c:a", "libopus", replacementTranscription);
          const newBytes = await readFile(replacementTranscription);
          await writeFile(join(customerProject.directory, uploadedSource.url), newBytes);
          await writeFile(customerCanvas, JSON.stringify(extraction.saved));
          await tenantPage.goto(`${origin}/#/workspace`, { waitUntil: "domcontentloaded" });
          await tenantPage.locator('button[aria-label="适应视图"]').click();
          await extractScript.click();
          await waitForSaved(async () => overwritePrompts.length === 1 ? true : undefined);
          await tenantPage.locator('button[aria-label="适应视图"]').click();
          replaceScript = true;
          await extractScript.click();
          const newRevision = createHash("sha256").update(newBytes).digest("hex");
          const replacementDraft = await waitForSaved(async () => {
            const { nodes } = JSON.parse(await readFile(customerCanvas, "utf8"));
            const draft = nodes.find((node: { id: string }) => node.id === extraction.editors[0].id)?.data.scriptEditor;
            return draft?.source.revision === newRevision ? draft : undefined;
          });
          expect(overwritePrompts).toEqual(Array(2).fill("新来源会替换当前原稿和改稿。确认继续？"));
          expect(replacementDraft.originalText).toBe("这是视频里的原文案。");
          await tenantPage.locator(editedScript).setTimeout(8000).fill("另一页保存时的本地改稿");
          await tenantPage.waitForSelector('xpath=//*[@role="alert" and contains(.,"画布已被其他页面更新")]', { visible: true, timeout: 8000 });
          await competingWrite;
          await tenantPage.locator(editedScript).fill("冲突后保留的本地修改");
          await tenantPage.locator('xpath=//button[normalize-space(.)="保存画布"]').click();
          await tenantPage.waitForSelector('xpath=//button[normalize-space(.)="保存画布" and not(@disabled)]', { visible: true, timeout: 8000 });
          const concurrentCanvas = JSON.parse(await readFile(customerCanvas, "utf8"));
          expect(concurrentCanvas.nodes.find((node: { id: string }) => node.id === "uploadForScript").data.label).toBe("另一页保存的视频名称");
          expect(await tenantPage.$eval(editedScript, element => Reflect.get(element, "value"))).toBe("冲突后保留的本地修改");
        }
        const result = await tenantPage.evaluate(async () => {
          const headers = { "x-toonflow-workspace": "1" };
          const balance = await fetch("/api/multiTenant/user/balance", { headers });
          const providerKeys = await fetch("/api/multiTenant/user/providerKey", { headers });
          const payload = await balance.json();
          const points = payload && typeof payload === "object" && "data" in payload ? payload.data : null;
          return { balanceStatus: balance.status, balanceFields: points && typeof points === "object" ? Object.keys(points).sort() : [],
            keysStatus: providerKeys.status };
        });
        observed.push({ ...result, canvas: Boolean(await tenantPage.$(".workspacePage .canvasPanel")),
          assistant: Boolean(await tenantPage.$("#agentPanel")), agentRequests });
      } finally {
        await context.close();
      }
    }
    expect(observed).toEqual(Array(2).fill({ canvas: true, assistant: false, agentRequests: 0,
      balanceStatus: 200, balanceFields: ["available", "balance", "reserved", "transactions"], keysStatus: 403 }));
  } finally {
    console.error = originalConsoleError;
    await browser?.close();
    server?.closeAllConnections();
    server?.close();
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(previousEnvironment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
}, 360000);

async function concatInBrowser(sources: Blob[]) {
  const { launch } = await import("puppeteer-core");
  const { outputs, success, logs } = await Bun.build({
    entrypoints: [fileURLToPath(new URL("../../../../../packages/nodeShared/src/concatVideo.ts", import.meta.url))],
    target: "browser",
  });
  if (!success) throw new AggregateError(logs, "拼接模块构建失败");
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/") return new Response("<title>音画拼接</title>", { headers: { "Content-Type": "text/html" } });
    if (path === "/concat.js") return new Response(outputs[0], { headers: { "Content-Type": "text/javascript" } });
    return new Response(sources[Number(path.slice(1))] ?? null);
  } });
  try {
    const browser = await launch({
      channel: "chrome", executablePath: process.env.CHROME_BIN, args: ["--no-sandbox"],
    });
    try {
      const page = await browser.newPage();
      // Exercise the portable encoder on every runner, including machines with a native AAC encoder.
      await page.evaluateOnNewDocument(() => Object.defineProperty(globalThis, "AudioEncoder", { value: undefined }));
      await page.goto(server.url.href);
      const bytes = await page.evaluate(async (count: number) => {
        const modulePath = "/concat.js";
        const { concatVideo } = await import(modulePath);
        const clips = await Promise.all(Array.from({ length: count }, async (_, i) => (await fetch("/" + i)).blob()));
        return Array.from(new Uint8Array(await (await concatVideo(clips)).arrayBuffer()));
      }, sources.length);
      return new Uint8Array(bytes);
    } finally { await browser.close(); }
  } finally { await server.stop(true); }
}

test("team members load a published Skill into an empty canvas and retain its output cards after access changes", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "toonflowSkillLibraryBrowser")));
  const serverDirectory = fileURLToPath(new URL("../../../", import.meta.url));
  const build = fileURLToPath(new URL("../../../../../build/", import.meta.url));
  const { createMultiTenant } = await import("@toonflow/multi-tenant-auth");
  const { openDatabase } = await import("@toonflow/multi-tenant-db");
  const { launch } = await import("puppeteer-core");
  const password = randomUUID();
  const outputTitles = ["痛点一", "痛点二", "痛点三"];
  const painPoints = ["油污反复刷", "清洁气味刺鼻", "清洁后还有残留"];
  const sharedSkillSource = "厨房油污反复刷，清洁气味刺鼻，清洁后还有残留。";
  const sharedSkillInstructions = "从文案中提取三个痛点，各写一张卡。";
  const canvasInstruction = "每张卡保留原文关键词。";
  const imageInstructions = "生成一张黑白骑马分镜图，按顺序画出连续动作。";
  const imagePrompt = "黑白摄影风格，连续马术分镜，记录骑手和马的动作变化。";
  const imageTitle = "骑马分镜图";
  const imageFixture = fileURLToPath(new URL("../../../../../apps/web/src/assets/image.png", import.meta.url));
  const adaptiveInstructions = "根据输入决定要交付什么。图片用黑白摄影风格，配音朗读文案。";
  const adaptiveCases = [
    {
      name: "三段文案",
      input: "主题：骑马分镜。写三段各有侧重的文案。",
      plan: [
        { kind: "text", title: "起步", text: "晨光穿过马场，骑手轻轻收紧缰绳。" },
        { kind: "text", title: "加速", text: "马蹄从碎步转入奔跑，每个动作都被记录下来。" },
        { kind: "text", title: "收尾", text: "停下来回看片段，原来速度也可以被拆成一帧一帧。" },
      ],
      screenshot: "adaptiveText.png",
    },
    {
      name: "文案和两张图",
      input: "主题：骑马分镜。写一条说明，再做两张不同的黑白图。",
      plan: [
        { kind: "text", title: "分镜说明", text: "把一次奔跑拆为起步和腾跃，看到平时被速度藏起来的动作。" },
        { kind: "image", title: "起步分镜", prompt: "黑白摄影分镜，骑马开始加速。" },
        { kind: "image", title: "腾跃分镜", prompt: "黑白摄影分镜，马匹腾空一刻。" },
      ],
      screenshot: "adaptiveImages.png",
    },
    {
      name: "文案和配音",
      input: "主题：骑马分镜。写一段口播，然后用它生成配音。",
      plan: [
        { kind: "text", title: "口播文案", text: "一匹马奔跑的时候，四只蹄子会在同一刻离地吗？把画面一帧帧拆开，你就能看清楚。" },
        { kind: "audio", title: "口播配音", fromText: "口播文案" },
      ],
      screenshot: "adaptiveAudio.png",
    },
  ] as const;
  const adaptiveImageFixtures = ["skillStart.png", "skillJump.png"].map((file, index) => {
    const path = join(root, file);
    execFileSync("ffmpeg", ["-nostdin", "-loglevel", "error", "-i", imageFixture,
      "-vf", "crop=iw/2:ih:" + (index === 0 ? "0" : "iw/2") + ":0", "-frames:v", "1", path]);
    return path;
  });
  const audioFixture = join(root, "skillVoice.mp3");
  await writeFile(audioFixture, execFileSync("ffmpeg", [
    "-nostdin", "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=24000:duration=3", "-codec:a", "libmp3lame", "-f", "mp3", "pipe:1",
  ]));
  const project = { name: "技能库验收画布", lastOpenedAt: Date.now() };
  const tenants = createMultiTenant(root);
  let service: ReturnType<typeof Bun.spawn> | undefined;
  let browser: Awaited<ReturnType<typeof launch>> | undefined;
  async function waitForSaved<T>(read: () => Promise<T | undefined>, timeout = 10000): Promise<T> {
    const deadline = Date.now() + timeout;
    do {
      const result = await read();
      if (result !== undefined) return result;
      await Bun.sleep(50);
    } while (Date.now() < deadline);
    throw new Error("技能库验收结果未保存");
  }
  try {
    await tenants.setup("fixture-skill-admin", password);
    const creator = await tenants.createUser("fixture-skill-owner", password);
    const member = await tenants.createUser("fixture-skill-member", password);
    const skillOutsider = await tenants.createUser("fixture-skill-outsider", password);
    const sharedOrg = { id: randomUUID(), name: "技能库验收组织" };
    const teamId = randomUUID();
    const organization = {
      ...sharedOrg, code: sharedOrg.id.replaceAll("-", "").toUpperCase(), ownerId: creator.id,
      teams: [{ id: teamId, name: "默认团队" }], members: [{ userId: creator.id, teamId }, { userId: member.id, teamId }],
      invitations: [], authorizations: [],
    };
    async function writeOrganization(payload: Record<string, unknown>, revision: number) {
      const db = await openDatabase(root);
      if (!db) throw new Error("技能库验收数据库未配置");
      try { expect(await db.writeOrganization(sharedOrg.id, payload, revision)).toBe(true); }
      finally { await db.close(); }
    }
    await writeOrganization(organization, 0);
    await writeFile(join(root, "settings.json"), JSON.stringify({ settings: {
      multiTenantEnabled: true, helloCompleted: true, ui: { language: "zh-CN", startupAnimation: false },
    } }));
    const childCode = String.raw`
      import assert from "node:assert/strict";
      import { once } from "node:events";
      import { join } from "node:path";
      import { mkdir, readFile, writeFile } from "@toonflow/file";
      import { createApp } from "@/app";
      import express from "express";
      const root = process.env.TOONFLOW_DATA_DIR;
      const { build, sharedSkillSource, sharedSkillInstructions, canvasInstruction, painPoints, imageInstructions, imagePrompt, imageFixture, adaptiveInstructions, adaptiveCases, adaptiveImageFixtures, audioFixture } = JSON.parse(process.env.SKILL_LIBRARY_FIXTURE);
      const gateway = express();
      gateway.use((_request, response, next) => { response.locals.multiTenantWeb = true; next(); });
      gateway.get("/api/ai/models", (_request, response) => response.json({ code: 200, data: [{
        providerId: "skillFixture", providerLabel: "验收", label: "gpt-6.2-sol", modelId: "gpt-6.2-sol", protocol: "openai-completions",
      }] }));
      gateway.post("/api/ai/generate", express.json(), (request, response) => {
        const context = JSON.stringify(request.body.context);
        const imageRun = context.includes(imageInstructions);
        const adaptiveRun = adaptiveCases.find(scenario => context.includes(scenario.input));
        if (adaptiveRun) {
          assert.ok(context.includes(adaptiveInstructions));
          assert.ok(context.includes("自动编排画布输出"));
        } else if (!imageRun) {
          assert.ok(context.includes(sharedSkillSource));
          assert.ok(context.includes(sharedSkillInstructions));
          assert.ok(context.includes(canvasInstruction));
        }
        const result = adaptiveRun ? JSON.stringify(adaptiveRun.plan) : imageRun ? imagePrompt : JSON.stringify(painPoints);
        return response.type("text/event-stream").send(
          "data: " + JSON.stringify({ type: "done", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: result }] } }) + "\n\n",
        );
      });
      const imageTasks = new Map();
      gateway.get("/api/ai/media/models", (_request, response) => response.json({ code: 200, data: [{
        providerId: "skillImageFixture", providerLabel: "验收", label: "离线图片模型", modelId: "fixture-image",
        type: "image", mode: ["text"], imageSizes: ["1K"], imageRatios: ["1:1"],
      }, {
        providerId: "skillAudioFixture", providerLabel: "验收", label: "离线语音模型", modelId: "fixture-voice",
        type: "audio", mode: ["text"],
      }] }));
      const submittedPrompts = new Set();
      const imagePrompts = [imagePrompt, ...adaptiveCases.flatMap(({ plan }) => plan.filter(step => step.kind === "image").map(step => step.prompt))];
      const voiceText = adaptiveCases[2].plan[0].text;
      gateway.post("/api/ai/media/generate", express.json(), async (request, response) => {
        const { directory, outputDirectory, prompt, taskId, mediaType, modelId, format } = request.body;
        const isAudio = mediaType === "audio";
        const spokenOrImagePrompt = prompt.replace(/^参考 1：\n/, "");
        if (isAudio) {
          assert.equal(modelId, "fixture-voice");
          assert.equal(format, "mp3");
          assert.equal(prompt, voiceText);
        } else {
          assert.equal(mediaType, "image");
          assert.equal(modelId, "fixture-image");
          assert.ok(imagePrompts.includes(spokenOrImagePrompt), "图片节点收到规划的精确提示词");
        }
        assert.ok(directory.startsWith(join(root, "multiTenant", "workspaces") + "/"));
        assert.match(outputDirectory, /^assets\/[a-f0-9-]+$/);
        assert.ok(!submittedPrompts.has(spokenOrImagePrompt), "一个结果只提交一个媒体任务");
        submittedPrompts.add(spokenOrImagePrompt);
        const path = outputDirectory + (isAudio ? "/voice.mp3" : "/preview.png");
        const mimeType = isAudio ? "audio/mpeg" : "image/png";
        await mkdir(join(directory, outputDirectory), { recursive: true });
        const fixture = isAudio ? audioFixture : adaptiveImageFixtures[imagePrompts.indexOf(spokenOrImagePrompt) - 1] ?? imageFixture;
        await writeFile(join(directory, path), await readFile(fixture));
        imageTasks.set(taskId, { code: 200, data: [{ path, mimeType, mediaType }] });
        response.json({ code: 200, data: { taskId } });
      });
      gateway.post("/api/ai/media/tasks/status", express.json(), (request, response) => {
        response.json({ code: 200, data: request.body.taskIds.map(taskId => ({
          taskId, state: "succeeded", result: imageTasks.get(taskId),
        })) });
      });
      gateway.use(await createApp({ webRoot: join(build, "web"), nodesRoot: join(build, "nodes"), dataDirectory: root }));
      const listener = gateway.listen(0, "127.0.0.1");
      await once(listener, "listening");
      await writeFile(join(root, "port"), String(listener.address().port));
    `;
    service = Bun.spawn([process.execPath, "-e", childCode], {
      cwd: serverDirectory, stdout: "ignore", stderr: "inherit",
      env: { ...process.env, NODE_ENV: "dev", TOONFLOW_DATA_DIR: root, TOONFLOW_TRUSTED_CANVAS_BETA: "0",
        TOONFLOW_WORKSPACE_AGENT_USER_IDS: [creator.id, member.id, skillOutsider.id].join(","),
        SKILL_LIBRARY_FIXTURE: JSON.stringify({ build, sharedSkillSource, sharedSkillInstructions, canvasInstruction, painPoints, imageInstructions, imagePrompt, imageFixture, adaptiveInstructions, adaptiveCases, adaptiveImageFixtures, audioFixture }),
      },
    });
    const port = await waitForSaved(async () => readFile(join(root, "port"), "utf8").catch(() => undefined));
    const origin = "http://127.0.0.1:" + port;
    browser = await launch({ channel: "chrome", executablePath: process.env.CHROME_BIN,
      args: ["--no-sandbox", "--lang=zh-CN", "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
      defaultViewport: { width: 1600, height: 1050 } });
    const skillDownloads = join(root, "skillDownloads");
    await mkdir(skillDownloads);
    const skillContexts = await Promise.all([
      browser!.createBrowserContext({ downloadBehavior: { policy: "allow", downloadPath: skillDownloads } }),
      browser!.createBrowserContext(), browser!.createBrowserContext(),
    ]);
    try {
      const libraryUrl = "/api/agent/skillLibrary/";
      const skillName = "shared-pain-points";
      const bookSelector = '#agentPanel .agentConversation:not([style*="display: none"]) .skillButton:not([disabled])';
      const itemResponse = z.object({ data: z.object({ item: z.object({ id: z.string(), version: z.string() }) }) });
      const libraryButton = (label: string) => `xpath=//div[@role="dialog"]//button[normalize-space(.)="${label}" and not(@disabled)]`;
      async function openSkillCanvas(user: typeof creator, context: (typeof skillContexts)[number]) {
        const directory = join(root, "multiTenant", "workspaces", user.id, "skillFixture");
        const canvasPath = join(directory, "Skill验收.json");
        await mkdir(directory, { recursive: true });
        const emptyCanvas = JSON.stringify({ toonflowCanvas: true, nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } });
        await writeFile(canvasPath, emptyCanvas);
        if (user.id === creator.id) {
          for (const scenario of adaptiveCases) await writeFile(join(directory, scenario.name + ".json"), emptyCanvas);
        }
        await tenants.writeUserSettings(user.id, {
          ui: { language: "zh-CN", startupAnimation: false },
          stores: { "toonflow.projectList": { project: { ...project, directory }, projectList: [{ ...project, directory }] } },
        }, 0);
        const page = await context.newPage();
        page.setDefaultTimeout(8000);
        await page.evaluateOnNewDocument(dir => Reflect.get(globalThis, "localStorage").setItem("toonflow.lastCanvas:" + dir, "Skill验收.json"), directory);
        await page.bringToFront();
        await page.goto(origin + "/#/workspace", { waitUntil: "domcontentloaded" });
        await page.locator('input[autocomplete="username"]').fill(user.userName);
        await page.locator('input[autocomplete="current-password"]').fill(password);
        const requests: string[] = [];
        page.on("response", response => {
          const path = new URL(response.url()).pathname;
          if (/^\/api\/(agent|multiTenant\/user|workspaces\/canvases)/.test(path)) requests.push(path + "=" + response.status());
        });
        const login = page.waitForResponse(response => new URL(response.url()).pathname === "/api/multiTenant/user/login", { timeout: 12000 });
        await page.locator('button[type="submit"]').click();
        expect((await login).status()).toBe(200);
        await page.waitForSelector(bookSelector, { visible: true, timeout: 12000 }).catch(error => {
          throw new Error("无法从空画布打开技能库 " + requests.join(", "), { cause: error });
        });
        return { page, directory, canvasPath };
      }
      const owner = await openSkillCanvas(creator, skillContexts[0]!);
      const teammate = await openSkillCanvas(member, skillContexts[1]!);
      const bystander = await openSkillCanvas(skillOutsider, skillContexts[2]!);
      const waitLibraryResponse = (page: typeof owner.page, action: string) => page.waitForResponse(response =>
        new URL(response.url()).pathname === libraryUrl + action, { timeout: 8000 });
      const callLibrary = (actor: typeof owner, action: string, payload: object = {}) =>
        actor.page.evaluate(async input => {
          const response = await fetch(input.url, {
            method: "POST", headers: { "Content-Type": "application/json", "x-toonflow-workspace": "1" },
            body: JSON.stringify({ directory: input.directory, ...input.payload }),
          });
          return { status: response.status, data: (await response.json() as { data?: unknown }).data };
        }, { url: libraryUrl + action, directory: actor.directory, payload });

      const openLibrary = async (page: typeof owner.page) => {
        await page.bringToFront();
        const openAssistant = await page.$('button.agentButton');
        await openAssistant?.click();
        await page.locator(bookSelector).click();
        await page.locator("xpath=//button[normalize-space(.)='技能库']").click();
        await page.waitForSelector('[role="dialog"] nav[aria-label="技能范围"]', { visible: true });
      };
      await openLibrary(owner.page);
      await owner.page.locator(libraryButton("新建技能")).click();
      await owner.page.locator('input[aria-label="技能名称"]').fill(skillName);
      await owner.page.locator('input[aria-label="用途"]').fill("团队文案拆分");
      await owner.page.locator('textarea[aria-label="指令"]').fill(sharedSkillInstructions);
      await owner.page.select('select[aria-label="运行结果"]', "text");
      await owner.page.locator('textarea[aria-label="画布输出卡片"]').fill(outputTitles.join("\n"));
      const [saved] = await Promise.all([
        waitLibraryResponse(owner.page, "save"), owner.page.locator(libraryButton("保存技能")).click(),
      ]);
      expect(saved.status()).toBe(200);
      const { id: draftId } = itemResponse.parse(await saved.json()).data.item;
      const teamChoice = owner.page.locator('[role="dialog"] .target .el-select__wrapper');
      await teamChoice.click();
      await owner.page.locator('xpath=//li[@role="option" and contains(.,"默认团队")]').click();
      const [published] = await Promise.all([
        waitLibraryResponse(owner.page, "publish"), owner.page.locator(libraryButton("共享")).click(),
      ]);
      expect(published.status()).toBe(200);
      const { id, version } = itemResponse.parse(await published.json()).data.item;
      expect((await callLibrary(teammate, "read", { id: draftId })).status).toBe(404);
      expect((await callLibrary(bystander, "read", { id })).status).toBe(404);
      expect(z.object({ items: z.array(z.object({ id: z.string() })) }).parse((await callLibrary(bystander, "list")).data).items.some(item => item.id === id)).toBe(false);
      expect((await callLibrary(teammate, "publish", { id: draftId, version, target: { scope: "team", organizationId: sharedOrg.id, teamId } })).status).toBe(403);
      expect((await callLibrary(bystander, "load", { id, version })).status).toBe(404);
      await owner.page.locator(libraryButton("导出 SKILL.md")).click();
      const exported = join(skillDownloads, "SKILL.md");
      await waitForSaved(async () => {
        const content = await readFile(exported, "utf8").catch(() => "");
        return content.includes(sharedSkillInstructions) ? content : undefined;
      });
      await openLibrary(bystander.page);
      const importInput = await bystander.page.waitForSelector('div[role="dialog"] input[type="file"]');
      if (!importInput) throw new Error("找不到 Skill 导入入口");
      await importInput.uploadFile(exported);
      await bystander.page.waitForSelector(".markdownInput", { visible: true });
      const [imported] = await Promise.all([
        waitLibraryResponse(bystander.page, "save"), bystander.page.locator(libraryButton("保存技能")).click(),
      ]);
      expect(imported.status()).toBe(200);
      const importedItem = itemResponse.parse(await imported.json()).data.item;
      expect(importedItem.id).not.toBe(id);
      expect((await callLibrary(bystander, "load", { id: importedItem.id })).status).toBe(200);
      expect((await callLibrary(bystander, "load", { id })).status).toBe(404);

      await openLibrary(teammate.page);
      await teammate.page.locator(libraryButton("团队")).click();
      await teammate.page.locator(`xpath=//button[strong[text()="${skillName}"]]`).click();
      await teammate.page.locator('textarea[aria-label="要处理的文案"]').fill(sharedSkillSource);
      const [loaded] = await Promise.all([
        waitLibraryResponse(teammate.page, "load"), teammate.page.locator(libraryButton("加入画布")).click(),
      ]);
      expect(loaded.status()).toBe(200);
      await teammate.page.waitForSelector('[role="dialog"] nav[aria-label="技能范围"]', { hidden: true }).catch(async (error) => {
        const detail = await teammate.page.$eval('nav[aria-label="技能范围"]', nav => nav.closest('[role="dialog"]')?.textContent);
        throw new Error(`Skill load dialog stayed open: ${detail}`, { cause: error });
      });
      const canvasSchema = z.object({
        nodes: z.array(z.object({ id: z.string(), type: z.string(), position: z.object({ x: z.number(), y: z.number() }), data: z.object({
          label: z.string().optional(), textPath: z.string().optional(),
          instructions: z.string().optional(), workspaceSkill: z.object({ id: z.string(), version: z.string() }).optional(),
          outputs: z.object({
            image: z.object({ value: z.object({ url: z.string(), mimeType: z.string() }).nullable() }).optional(),
            audio: z.object({ value: z.object({ url: z.string(), mimeType: z.string() }).nullable() }).optional(),
          }).optional(),
        }) })),
        edges: z.array(z.object({ source: z.string(), target: z.string(), sourceHandle: z.string(), targetHandle: z.string() })),
      });
      const readGraph = async (path = teammate.canvasPath) => canvasSchema.parse(JSON.parse(await readFile(path, "utf8")));
      const pinned = await waitForSaved(async () => (await readGraph()).nodes.find(node => node.data.workspaceSkill?.id === id));
      expect(pinned.data.workspaceSkill?.version).toBe(version);
      const loadedGraph = await readGraph();
      const instructionEdge = loadedGraph.edges.find(edge => edge.target === pinned.id && edge.targetHandle === "instructions");
      const instructionCard = loadedGraph.nodes.find(node => node.id === instructionEdge?.source);
      expect(instructionEdge?.sourceHandle).toBe("text");
      expect(instructionCard?.type).toBe("remote-textNode");
      expect(instructionCard!.position.y).toBeLessThan(pinned.position.y);
      expect(loadedGraph.edges.some(edge => edge.target === pinned.id && edge.targetHandle === "in")).toBe(true);
      const screenshots = process.env.TOONFLOW_SKILL_DEMO_SCREENSHOTS;
      await teammate.page.locator('[data-id="' + instructionCard!.id + '"] button.editButton:not([disabled])').click();
      await teammate.page.locator('button[aria-label="切换到原文"]').click();
      await teammate.page.locator('textarea[aria-label="编辑文本内容"]').fill(sharedSkillInstructions + "\n\n" + canvasInstruction);
      if (screenshots) await teammate.page.screenshot({ path: join(screenshots, "skillTextEditor.png") });
      await teammate.page.keyboard.press("Escape");
      await teammate.page.waitForSelector(".textEditor", { hidden: true });
      await teammate.page.locator(`xpath=//div[@data-id="${pinned.id}"]//button[normalize-space(.)="运行 Skill" and not(@disabled)]`).setTimeout(12000).click();
      const generated = await waitForSaved(async () => {
        const error = await teammate.page.$eval('[data-id="' + pinned.id + '"]', node => node.querySelector('[role="alert"]')?.textContent?.trim());
        if (error) throw new Error(error);
        const graph = await readGraph();
        const related = new Set(graph.edges.filter(edge => edge.source === pinned.id).map(edge => edge.target));
        const cards = graph.nodes.filter(node => related.has(node.id));
        if (cards.length === 3 && cards.every(node => node.data.textPath)) return cards;
      }, 12000);
      expect(generated.map(node => node.data.label)).toEqual(outputTitles);
      expect(await Promise.all(generated.map(node => readFile(join(teammate.directory, node.data.textPath!), "utf8")))).toEqual(painPoints);
      if (screenshots) {
        const closeChat = await teammate.page.$('button[aria-label="关闭对话"]');
        await closeChat?.click();
        await teammate.page.locator('button[aria-label="适应视图"]').click();
        await teammate.page.mouse.move(30, 100);
        await Bun.sleep(350);
        await teammate.page.screenshot({ path: join(screenshots, "skillTextResult.png") });
      }


      const draft = z.object({ content: z.string() }).parse((await callLibrary(owner, "read", { id: draftId })).data);
      await owner.page.bringToFront();
      await owner.page.locator(libraryButton("我的")).click();
      await owner.page.locator(`xpath=//button[strong[text()="${skillName}"]]`).click();
      await owner.page.locator(libraryButton("编辑")).click();
      await owner.page.locator(".markdownInput").fill(draft.content.replace(sharedSkillInstructions, "调整了团队卡片拆解规则。"));
      const [update] = await Promise.all([
        waitLibraryResponse(owner.page, "save"), owner.page.locator(libraryButton("保存技能")).click(),
      ]);
      expect(update.status()).toBe(200);
      const updatedVersion = itemResponse.parse(await update.json()).data.item.version;
      const republished = await callLibrary(owner, "publish", {
        id: draftId, version: updatedVersion, target: { scope: "team", organizationId: sharedOrg.id, teamId },
      });
      expect(republished.status).toBe(200);
      const republishedItem = itemResponse.shape.data.parse(republished.data).item;
      expect(republishedItem.id).toBe(id);
      expect(republishedItem.version).not.toBe(version);
      expect((await callLibrary(teammate, "load", { id, version })).status).toBe(409);
      const orgRelease = await callLibrary(owner, "publish", {
        id: draftId, version: updatedVersion, target: { scope: "organization", organizationId: sharedOrg.id },
      });
      expect(orgRelease.status).toBe(200);
      const orgItem = itemResponse.shape.data.parse(orgRelease.data).item;
      expect((await callLibrary(teammate, "load", { id: orgItem.id })).status).toBe(200);
      expect((await callLibrary(bystander, "load", { id: orgItem.id })).status).toBe(404);
      const archive = await callLibrary(owner, "archive", { id: orgItem.id, version: orgItem.version });
      expect(archive.status).toBe(200);
      expect((await callLibrary(teammate, "load", { id: orgItem.id })).status).toBe(404);
      await writeOrganization({
        ...organization, members: organization.members.map(entry => entry.userId === member.id ? { ...entry, revokedAt: Date.now() } : entry),
      }, 1);
      expect((await callLibrary(teammate, "load", { id })).status).toBe(404);
      const reopened = await skillContexts[1]!.newPage();
      await reopened.bringToFront();
      await reopened.goto(origin + "/#/workspace", { waitUntil: "domcontentloaded" });
      const pinnedSelector = `[data-id="${instructionCard!.id}"] .textContent`;
      await reopened.waitForFunction((selector, text) => Reflect.get(globalThis, "document").querySelector(selector)?.textContent?.includes(text),
        { timeout: 10000 }, pinnedSelector, sharedSkillInstructions);
      expect((await readGraph()).nodes.filter(node => generated.some(card => card.id === node.id))).toHaveLength(3);


      const imageName = "horse-storyboard";
      await owner.page.bringToFront();
      await owner.page.keyboard.press("Escape");
      await owner.page.waitForSelector('[role="dialog"] nav[aria-label="技能范围"]', { hidden: true });
      await openLibrary(owner.page);
      await owner.page.locator(libraryButton("新建技能")).click();
      await owner.page.locator('input[aria-label="技能名称"]').fill(imageName);
      await owner.page.locator('input[aria-label="用途"]').fill("把一段动作做成黑白分镜图");
      await owner.page.locator('textarea[aria-label="指令"]').fill(imageInstructions);
      await owner.page.select('select[aria-label="运行结果"]', "image");
      await owner.page.locator('textarea[aria-label="画布输出卡片"]').fill(imageTitle);
      const [imageSaved] = await Promise.all([
        waitLibraryResponse(owner.page, "save"), owner.page.locator(libraryButton("保存技能")).click(),
      ]);
      expect(imageSaved.status()).toBe(200);
      const imageItem = itemResponse.parse(await imageSaved.json()).data.item;
      await owner.page.locator(libraryButton("加入画布")).click();
      await owner.page.waitForSelector('[role="dialog"] nav[aria-label="技能范围"]', { hidden: true });
      const imageRunner = await waitForSaved(async () => (await readGraph(owner.canvasPath)).nodes
        .find(node => node.data.workspaceSkill?.id === imageItem.id));
      const runImageSelector = `xpath=//div[@data-id="${imageRunner.id}"]//button[normalize-space(.)="运行 Skill" and not(@disabled)]`;
      await owner.page.locator(runImageSelector).setTimeout(12000).click();
      const imageCard = await waitForSaved(async () => {
        const error = await owner.page.$eval('[data-id="' + imageRunner.id + '"]', node => node.querySelector('[role="alert"]')?.textContent?.trim());
        if (error) throw new Error(error);
        const graph = await readGraph(owner.canvasPath);
        const edge = graph.edges.find(edge => edge.source === imageRunner.id);
        const card = graph.nodes.find(node => node.id === edge?.target);
        return card?.data.outputs?.image?.value?.url ? card : undefined;
      }, 16000);
      expect(imageCard.type).toBe("remote-imageGenerationNode");
      expect(imageCard.data.label).toBe(imageTitle);
      expect(await readFile(join(owner.directory, imageCard.data.outputs!.image!.value!.url))).toEqual(await readFile(imageFixture));
      await owner.page.waitForFunction(selector => {
        const image = Reflect.get(globalThis, "document").querySelector(selector);
        return image?.complete && image.naturalWidth > 0 && image.closest(".imageContent")?.getAttribute("aria-busy") === "false";
      }, { timeout: 12000 }, `[data-id="${imageCard.id}"] img`);
      if (screenshots) {
        const closeChat = await owner.page.$('button[aria-label="关闭对话"]');
        await closeChat?.click();
        await owner.page.locator('button[aria-label="适应视图"]').click();
        await owner.page.mouse.move(30, 100);
        await Bun.sleep(350);
        await owner.page.screenshot({ path: join(screenshots, "skillImageResult.png") });
      }

      const reopenedImage = await skillContexts[0]!.newPage();
      reopenedImage.setDefaultTimeout(12000);
      await reopenedImage.bringToFront();
      await reopenedImage.goto(origin + "/#/workspace", { waitUntil: "domcontentloaded" });
      await reopenedImage.locator(runImageSelector).setTimeout(12000).click();
      await reopenedImage.waitForFunction(nodeId =>
        Reflect.get(globalThis, "document").querySelector(`[data-id="${nodeId}"]`)?.textContent?.includes("图片已生成"),
      { timeout: 12000 }, imageRunner.id);
      expect((await readGraph(owner.canvasPath)).nodes.filter(node => node.type === "remote-imageGenerationNode")).toHaveLength(1);
      console.log("SKILL_RUNNER_LINKED_IMAGE_E2E_VERIFIED");
      const demoScreenshots = process.env.TOONFLOW_ADAPTIVE_SKILL_SCREENSHOTS;
      const adaptiveName = "adaptive-storyboard";
      await openLibrary(reopenedImage);
      await reopenedImage.locator(libraryButton("新建技能")).click();
      await reopenedImage.locator('input[aria-label="技能名称"]').fill(adaptiveName);
      await reopenedImage.locator('input[aria-label="用途"]').fill("根据输入自动生成文案、图片或配音");
      await reopenedImage.locator('textarea[aria-label="指令"]').fill(adaptiveInstructions);
      expect(await reopenedImage.select('select[aria-label="运行结果"]', "auto")).toEqual(["auto"]);
      const [adaptiveSaved] = await Promise.all([
        waitLibraryResponse(reopenedImage, "save"), reopenedImage.locator(libraryButton("保存技能")).click(),
      ]);
      expect(adaptiveSaved.status()).toBe(200);
      const adaptiveItem = itemResponse.shape.data.shape.item.extend({ canvasCompatible: z.literal(true) })
        .parse((await adaptiveSaved.json()).data.item);
      await reopenedImage.waitForSelector('textarea[aria-label="要处理的文案"]:not([disabled])', { visible: true });
      await reopenedImage.locator('[role="dialog"]:has(nav[aria-label="技能范围"]) .el-dialog__headerbtn').click();
      await reopenedImage.waitForSelector('[role="dialog"] nav[aria-label="技能范围"]', { hidden: true });
      const mediaNodeTypes = { text: "remote-textNode", image: "remote-imageGenerationNode", audio: "remote-audioGenerationNode" } as const;

      async function screenshotAdaptive(page: typeof reopenedImage, fileName: string) {
        if (!demoScreenshots) return;
        await page.locator('.canvasRuntime:not(.backgroundCanvas) button[aria-label="适应视图"]').click();
        await page.mouse.move(30, 100);
        await Bun.sleep(350);
        await page.screenshot({ path: join(demoScreenshots, fileName) });
      }

      for (const scenario of adaptiveCases) {
        if (demoScreenshots) console.log("Adaptive canvas scenario", scenario.name);
        const page = await skillContexts[0]!.newPage();
        page.setDefaultTimeout(12000);
        await page.bringToFront();
        await page.goto(origin + "/#/workspace", { waitUntil: "domcontentloaded" });
        await page.waitForSelector(bookSelector, { visible: true });
        await page.locator('.canvasRuntime:not(.backgroundCanvas) button[aria-label="切换画布"]').click();
        const entry = await page.waitForFunction(fileName =>
          Array.from<{ title: string; getClientRects(): { length: number } }>(
            Reflect.get(globalThis, "document").querySelectorAll(".canvasEntry"),
          ).find(item => item.title === fileName && item.getClientRects().length),
        { timeout: 12000 }, scenario.name + ".json");
        await entry.asElement()!.click();
        await entry.dispose();
        await page.waitForFunction(name =>
          Reflect.get(globalThis, "document").querySelector('.canvasRuntime:not(.backgroundCanvas) button[aria-label="切换画布"]')?.textContent?.trim() === name,
        { timeout: 12000 }, scenario.name);
        const canvasPath = join(owner.directory, scenario.name + ".json");
        await openLibrary(page);
        await page.locator(`xpath=//button[strong[text()="${adaptiveName}"]]`).click();
        await page.locator('textarea[aria-label="要处理的文案"]').fill("主题：骑马分镜。");
        await page.locator(libraryButton("加入画布")).click();
        await page.waitForSelector('[role="dialog"] nav[aria-label="技能范围"]', { hidden: true });
        const initial = await readGraph(canvasPath);
        const runner = initial.nodes.find(node => node.data.workspaceSkill?.id === adaptiveItem.id)!;
        const input = initial.nodes.find(node => node.data.label === "输入")!;
        const instructions = initial.nodes.find(node => node.data.label === "Skill 文本")!;
        expect(initial.nodes.map(node => node.type)).toEqual(["remote-textNode", "remote-textNode", "remote-skillNode"]);
        expect(initial.edges).toEqual([
          { source: instructions.id, sourceHandle: "text", target: runner.id, targetHandle: "instructions" },
          { source: input.id, sourceHandle: "text", target: runner.id, targetHandle: "in" },
        ]);
        await page.locator('[data-id="' + input.id + '"] button.editButton:not([disabled])').click();
        await page.locator('button[aria-label="切换到原文"]').click();
        await page.locator('textarea[aria-label="编辑文本内容"]').fill(scenario.input);
        await page.keyboard.press("Escape");
        await page.waitForSelector(".textEditor", { hidden: true });
        await page.locator('button[aria-label="关闭对话"]').click();
        await page.waitForSelector('button.agentButton', { visible: true });
        if (scenario === adaptiveCases[0]) await screenshotAdaptive(page, "adaptiveBefore.png");
        const [planned] = await Promise.all([
          page.waitForResponse(response => new URL(response.url()).pathname === "/api/ai/generate"),
          page.locator(`xpath=//div[@data-id="${runner.id}"]//button[normalize-space(.)="运行 Skill" and not(@disabled)]`).click(),
        ]);
        expect(planned.status()).toBe(200);
        const finished = await waitForSaved(async () => {
          const error = await page.$eval('[data-id="' + runner.id + '"]', node => node.querySelector('[role="alert"]')?.textContent?.trim());
          if (error) throw new Error(error);
          const graph = await readGraph(canvasPath);
          const cards = graph.nodes.filter(node => node.id !== runner.id && node.id !== input.id && node.id !== instructions.id);
          if (cards.length !== scenario.plan.length) return;
          for (const step of scenario.plan) {
            const card = cards.find(node => node.data.label === step.title);
            if (!card || !(step.kind === "text" ? card.data.textPath : card.data.outputs?.[step.kind]?.value?.url)) return;
          }
          return { cards, edges: graph.edges };
        }, 16000);
        expect(finished.cards.map(card => card.data.label)).toEqual(scenario.plan.map(step => step.title));
        let imageIndex = 0;
        for (const step of scenario.plan) {
          const card = finished.cards.find(node => node.data.label === step.title)!;
          expect(card.type).toBe(mediaNodeTypes[step.kind]);
          const source = "fromText" in step ? finished.cards.find(node => node.data.label === step.fromText)!.id : runner.id;
          expect(finished.edges.some(edge => edge.source === source && edge.target === card.id)).toBe(true);
          if (step.kind === "text") {
            expect(await readFile(join(owner.directory, card.data.textPath!), "utf8")).toBe(step.text);
          } else {
            expect(await readFile(join(owner.directory, card.data.outputs![step.kind]!.value!.url)))
              .toEqual(await readFile(step.kind === "audio" ? audioFixture : adaptiveImageFixtures[imageIndex++]!));
            await page.waitForFunction((selector, kind) => {
              const media = Reflect.get(globalThis, "document").querySelector(selector);
              return kind === "image" ? media?.complete && media.naturalWidth > 0 : media?.readyState >= 2;
            }, { timeout: 12000 }, '[data-id="' + card.id + '"] ' + (step.kind === "audio" ? "audio" : "img"), step.kind);
            if (step.kind === "audio") {
              const selector = '[data-id="' + card.id + '"] ';
              await page.locator(selector + 'button[aria-label="播放音频"]:not([disabled])').click();
              await page.waitForFunction(address => Reflect.get(globalThis, "document").querySelector(address)?.currentTime > 0,
                { timeout: 12000 }, selector + "audio");
              await page.locator(selector + 'button[aria-label="暂停音频"]').click();
            }
          }
        }
        await screenshotAdaptive(page, scenario.screenshot);
        await page.close();
      }
      console.log("ADAPTIVE_SKILL_TEXT_IMAGE_AUDIO_CANVAS_E2E_VERIFIED");
      console.log("SKILL_LIBRARY_TEAM_CANVAS_E2E_VERIFIED");
    } finally {
      await Promise.all(skillContexts.map(context => context.close()));
    }
  } finally {
    await browser?.close();
    service?.kill();
    if (service) await service.exited;
    await rm(root, { recursive: true, force: true });
  }
}, 120000);

test("short, overlong and delayed AAC each stay inside their own video segment", async () => {
  const root = await mkdtemp(join(tmpdir(), "toonflowConcatAudio"));
  const ffmpeg = (...args: string[]) => execFileSync("ffmpeg", ["-nostdin", "-loglevel", "error", ...args]);
  try {
    const sources: Blob[] = [];
    for (const [color, tone, length, delay] of [
      ["red", "330", "0.45", "0"],
      ["lime", "550", "1.45", "0"],
      ["blue", "770", "0.65", "0.35"],
    ]) {
      const path = join(root, color + ".mp4");
      ffmpeg("-f", "lavfi", "-i", `color=${color}:size=64x64:rate=25:duration=1`,
        "-itsoffset", delay!, "-f", "lavfi", "-i", `sine=frequency=${tone}:sample_rate=48000:duration=${length}`,
        "-c:v", "libx264", "-c:a", "aac", path);
      sources.push(new Blob([new Uint8Array(await readFile(path))], { type: "video/mp4" }));
    }
    const path = join(root, "merged.mp4");
    await writeFile(path, await concatInBrowser(sources));
    const duration = Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration",
      "-of", "default=nw=1:nk=1", path], { encoding: "utf8" }));
    expect(Math.abs(duration - 3)).toBeLessThan(0.045);
    // Decode the entire stream once. Seeking each window independently could hide a discontinuity at a seam.
    const pcm = ffmpeg("-i", path, "-vn", "-af", "aresample=8000:async=1:first_pts=0",
      "-ac", "1", "-f", "s16le", "pipe:1");
    for (const [time, hz] of [[0.10, 330], [0.70, 0], [1.10, 550], [1.80, 550], [2.10, 0], [2.65, 770]] as const) {
      const start = Math.round(time * 8000);
      const length = 800;
      expect(pcm.length).toBeGreaterThanOrEqual(2 * (start + length));
      let peak = 0;
      let crossings = 0;
      for (let i = start; i < start + length; i++) {
        const sample = pcm.readInt16LE(i * 2);
        peak = Math.max(peak, Math.abs(sample));
        if (pcm.readInt16LE((i - 1) * 2) < 0 && sample >= 0) crossings++;
      }
      if (hz === 0) expect(peak).toBeLessThan(100);
      else {
        expect(peak).toBeGreaterThan(1000);
        expect(Math.abs(crossings * 10 - hz)).toBeLessThanOrEqual(10);
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30000);

test("guided remake restores fast cuts and keeps the source audio packets", async () => {
  const { inspectBackgroundVideo, mergeBackgroundVideo, planGuidedSegments, splitBackgroundVideo } = await import("../media/backgroundPlan");
  const root = await realpath(await mkdtemp(join(tmpdir(), "toonflowGuidedRemake")));
  try {
    const source = join(root, "source.mp4");
    execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=red:s=64x96:r=30:d=0.1", "-f", "lavfi", "-i",
      "color=green:s=64x96:r=30:d=0.3", "-f", "lavfi", "-i", "color=blue:s=64x96:r=30:d=0.6", "-f", "lavfi", "-i",
      "sine=frequency=440:duration=1", "-filter_complex", "[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]",
      "-map", "[v]", "-map", "3:a", "-c:v", "libx264", "-c:a", "aac", source]);
    const signal = AbortSignal.timeout(40000);
    const media = await inspectBackgroundVideo(source, signal, false);
    const timeline = { frameRate: media.frameRate, fps: media.fps, frameCount: media.frameCount };
    const segments = planGuidedSegments(media, [0.1, 0.4]);
    expect(() => planGuidedSegments(media, [0.1, 0.11])).toThrow("严格递增");
    const parts = await splitBackgroundVideo(root, source, randomUUID(), segments, signal, undefined, timeline);
    expect(parts.map(part => part.duration)).toEqual([2, 2, 2]);
    const merged = await mergeBackgroundVideo(root, source, parts.map(part => part.path), randomUUID(), signal,
      segments.map(part => part.endSeconds - part.startSeconds), "assets/generated", 512 * 1024 * 1024, timeline);
    const output = join(root, merged.path);
    expect((await inspectBackgroundVideo(output, signal, false)).frameCount).toBe(30);
    const hashAudio = (file: string) => execFileSync("ffmpeg", ["-v", "error", "-i", file,
      "-map", "0:a", "-c", "copy", "-f", "hash", "-hash", "sha256", "-"], { encoding: "utf8" });
    expect(hashAudio(output)).toBe(hashAudio(source));
    const decoded = execFileSync("ffmpeg", ["-v", "error", "-i", output, "-an", "-pix_fmt", "rgb24", "-f", "rawvideo", "-"]);
    const firstPixel = (frame: number) => [...decoded.subarray(frame * 64 * 96 * 3, frame * 64 * 96 * 3 + 3)];
    expect([2, 3, 11, 12].map(frame => {
      const pixel = firstPixel(frame);
      return pixel.indexOf(Math.max(...pixel));
    })).toEqual([0, 1, 1, 2]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 45000);

// The standalone route loads app config, so run this after the isolated canvas fixture.
test("same-origin remote standalone canvas can submit a diagnostic", async () => {
  const app = express();
  app.use(express.json());
  app.use("/diagnostic", (await import("../../routes/workspaces/canvasDiagnostic")).default);
  const server = app.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing standalone test address");
    const headers = { host: "standalone.example.test", "content-type": "application/json", "x-toonflow-workspace": "1" };
    const report = (origin: string) => fetch(`http://127.0.0.1:${address.port}/diagnostic`, {
      method: "POST", headers: { ...headers, origin }, body: JSON.stringify({ stage: "render" }),
    });
    expect((await report("https://standalone.example.test")).status).toBe(200);
    expect((await report("https://foreign.example.test")).status).toBe(403);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});
