import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { mkdir, mkdtemp, readFile, realpath, rm, withFileAccess } from "@toonflow/file";
import { createMultiTenant } from "@toonflow/multi-tenant-auth";
import express from "express";
import { z } from "zod";

async function ffmpeg(args: string[]) {
  const child = Bun.spawn(["ffmpeg", "-v", "error", "-nostdin", ...args], { stdout: "pipe", stderr: "pipe" });
  const [out, error, code] = await Promise.all([child.stdout.bytes(), child.stderr.text(), child.exited]);
  assert.equal(code, 0, error);
  return out;
}

async function verifyRenderRoute() {
  delete process.env.TOONFLOW_PROJECT_QUOTA_ROOT;
  const root = await mkdtemp(join(await realpath(tmpdir()), "toonflowScriptMashupTest"));
  try {
    const web = join(root, "web");
    await mkdir(web);
    const { createApp } = await import("@/app");
    const app = await createApp({ webRoot: web, dataDirectory: root });
    const { default: conf } = await import("@/utils/conf");
    conf.set("settings.multiTenantEnabled", true);
    conf.set("settings.ffmpeg", { mode: "system" });

    const auth = createMultiTenant(root);
    await auth.setup("fixture-admin", randomUUID());
    const password = randomUUID();
    const owner = await auth.createUser("fixture-mashup-owner", password);
    const other = await auth.createUser("fixture-mashup-other", password);
    const ownerSession = await auth.loginWeb(owner.userName, password);
    const { openDatabase } = await import("@toonflow/multi-tenant-db");
    const fixtureDatabase = await openDatabase(root, false);
    assert(fixtureDatabase, "选材回归需要初始化多租户数据库");
    await fixtureDatabase.initializeMashupMaterials();
    const workspace = join(root, "multiTenant", "workspaces", owner.id, "studio");
    const foreign = join(root, "multiTenant", "workspaces", other.id, "studio");
    for (const directory of [workspace, foreign]) await mkdir(join(directory, "assets"), { recursive: true });

    const segments = [
      { videoPath: "assets/first.mp4", audioPath: "assets/first.wav", text: "第一段改稿" },
      { videoPath: "assets/second.mp4", audioPath: "assets/second.wav", text: "第二段配音" },
    ];
    const first = segments[0]!;
    const second = segments[1]!;
    await ffmpeg(["-f", "lavfi", "-i", "color=red:s=64x64:r=30:d=0.2", "-c:v", "libx264", join(workspace, first.videoPath)]);
    await ffmpeg(["-f", "lavfi", "-i", "color=blue:s=64x64:r=30:d=2", "-c:v", "libx264", join(workspace, second.videoPath)]);
    await ffmpeg(["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=0.7", join(workspace, first.audioPath)]);
    await ffmpeg(["-f", "lavfi", "-i", "sine=frequency=880:sample_rate=48000:duration=1.1", join(workspace, second.audioPath)]);
    const sourceDigest = createHash("sha256").update(await readFile(join(workspace, first.videoPath))).digest("hex");

    const gateway = express();
    gateway.use((_request, response, next) => {
      response.locals.multiTenantWeb = true;
      next();
    });
    gateway.use(app);
    const server = gateway.listen(0, "127.0.0.1");
    try {
      await once(server, "listening");
      const address = server.address();
      assert(address && typeof address === "object");
      const origin = `http://127.0.0.1:${address.port}`;
      const submit = (body: unknown, token?: string) => fetch(origin + "/api/mashup/runs/render", {
        method: "POST", headers: { "Content-Type": "application/json", Origin: origin, "x-toonflow-workspace": "1",
          ...(token ? { Cookie: `toonflowWebSession=${token}` } : {}) },
        body: JSON.stringify(body),
      });
      assert.equal((await submit({ directory: workspace, segments })).status, 401);
      assert.equal((await submit({ directory: foreign, segments }, ownerSession.token)).status, 403);
      assert.equal((await submit({ directory: workspace, segments, outputPath: first.videoPath }, ownerSession.token)).status, 400);

      const response = await submit({ directory: workspace, segments }, ownerSession.token);
      const payload: unknown = await response.json();
      assert.equal(response.status, 200, JSON.stringify(payload));
      const result = z.object({ data: z.object({ path: z.string(), captionsPath: z.string(),
        mimeType: z.literal("video/mp4"), duration: z.number() }) }).parse(payload);
      assert.match(result.data.path, /^assets\/scriptMashup\/[\da-f-]{36}\.mp4$/);
      assert.equal(result.data.mimeType, "video/mp4");
      assert.ok(Math.abs(result.data.duration - 1.8) < 0.04, String(result.data.duration));
      const output = join(workspace, result.data.path);
      const image = (seconds: string) => ffmpeg(["-ss", seconds, "-i", output, "-frames:v", "1", "-vf", "crop=2:2,scale=1:1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]);
      const [beforeCut, afterCut] = await Promise.all([image("0.6"), image("0.8")]);
      assert(beforeCut[0]! > 200 && beforeCut[2]! < 40, "短素材填充到了第一段配音结尾");
      assert(afterCut[2]! > 200 && afterCut[0]! < 40, "按实际配音边界切换到第二段");
      const samples = (seconds: string) => ffmpeg(["-ss", seconds, "-i", output, "-t", "0.2", "-map", "0:a:0", "-ac", "1", "-ar", "48000", "-f", "s16le", "-"]);
      const crossings = (bytes: Uint8Array) => {
        const audio = Buffer.from(bytes);
        let count = 0;
        for (let i = 2; i < audio.length; i += 2) {
          if (audio.readInt16LE(i) > 0 && audio.readInt16LE(i - 2) <= 0) count++;
        }
        return count;
      };
      const [voiceOne, voiceTwo] = await Promise.all([samples("0.2"), samples("1")]);
      assert(Math.abs(crossings(voiceOne) - 88) < 5, "第一段播放自身配音");
      assert(Math.abs(crossings(voiceTwo) - 176) < 5, "第二段播放自身配音");
      const captions = new TextDecoder().decode(await ffmpeg(["-i", output, "-map", "0:s:0", "-f", "srt", "-"]));
      assert.match(captions, /00:00:00,700 --> 00:00:01,800\n第二段配音/);
      assert.equal(result.data.captionsPath, result.data.path.replace(/\.mp4$/, ".vtt"));
      const webCaptions = await readFile(join(workspace, result.data.captionsPath), "utf8");
      assert.match(webCaptions, /^WEBVTT\n/);
      assert.match(webCaptions, /00:00:00\.700 --> 00:00:01\.800\n第二段配音/);
      const selective = "assets/selective.mp4";
      await ffmpeg(["-f", "lavfi", "-i", "color=red:s=64x64:r=30:d=1",
        "-f", "lavfi", "-i", "color=lime:s=64x64:r=30:d=1",
        "-f", "lavfi", "-i", "color=blue:s=64x64:r=30:d=1",
        "-filter_complex", "[0:v][1:v][2:v]concat=n=3:v=1:a=0", "-c:v", "libx264", join(workspace, selective)]);
      const ranged = { ...first, videoPath: selective, videoRange: { startMs: 1100, endMs: 1500 } };
      const rangedResponse = await submit({ directory: workspace, segments: [ranged] }, ownerSession.token);
      const rangedPayload: unknown = await rangedResponse.json();
      assert.equal(rangedResponse.status, 200, JSON.stringify(rangedPayload));
      const rangedResult = z.object({ data: z.object({ path: z.string() }) }).parse(rangedPayload);
      for (const seconds of ["0.1", "0.6"]) {
        const frame = await ffmpeg(["-ss", seconds, "-i", join(workspace, rangedResult.data.path), "-frames:v", "1",
          "-vf", "crop=2:2,scale=1:1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]);
        assert(frame[1]! > 200 && frame[0]! < 40 && frame[2]! < 40, "只播放并延长已选中的绿色区间");
      }
      assert.equal((await submit({ directory: workspace, segments: [{ ...ranged,
        videoRange: { startMs: 2100, endMs: 3100 } }] }, ownerSession.token)).status, 422);

      const bodyRequest = (path: string, method: string, body: unknown) => fetch(origin + path, {
        method,
        headers: { "Content-Type": "application/json", Origin: origin, "x-toonflow-workspace": "1",
          Cookie: `toonflowWebSession=${ownerSession.token}` },
        body: JSON.stringify(body),
      });
      const workspaceScope = createHash("sha256").update(workspace).digest("hex");
      const sourceRevision = createHash("sha256").update(await readFile(join(workspace, selective))).digest("hex");
      assert.equal((await submit({ directory: workspace, segments: [{ ...ranged, videoRevision: "0".repeat(64) }] },
        ownerSession.token)).status, 409);
      const indexed = await Promise.all([100, 1100, 2100].map(async (startMs, index) => {
        const id = randomUUID();
        const endMs = startMs + 400;
        assert(await fixtureDatabase.writeMaterial({
          id, ownerId: owner.id, recognized: true, searchText: "test-product", score: index,
          payload: { kind: "productVideoClip", workspaceScope, productId: "test-product", sourcePath: selective, sourceRevision,
            startMs, endMs, tags: ["展示"], description: "测试片段", embedding: [1, 0] },
        }));
        return { id, startMs, endMs };
      }));
      await fixtureDatabase.close();
      const listQueries = new URLSearchParams({ directory: workspace, productId: "test-product" });
      const listResponse = await fetch(origin + "/api/mashup/materials/productClips?" + listQueries, {
        headers: { Cookie: `toonflowWebSession=${ownerSession.token}`, "x-toonflow-workspace": "1", Referer: origin + "/" },
      });
      const listingPayload: unknown = await listResponse.json();
      assert.equal(listResponse.status, 200, JSON.stringify(listingPayload));
      const listing = z.object({ data: z.object({ clips: z.array(z.object({ id: z.string(), startMs: z.number(), endMs: z.number() })) }) }).parse(listingPayload).data;
      assert.deepEqual(listing.clips, [...indexed].reverse());

      const runId = randomUUID();
      const selectedClips = indexed.slice(1);
      assert.equal((await bodyRequest("/api/mashup/runs/create", "POST", {
        id: runId, selectedMaterialIds: selectedClips.map(clip => clip.id), payload: {},
      })).status, 201);
      const askPlan = (payload: Record<string, unknown>) => bodyRequest("/api/mashup/runs/plan", "POST", {
        runId, directory: workspace, productId: "test-product", ...payload,
      });
      const plannedShot = z.object({ clipId: z.string(), videoPath: z.string(), videoRevision: z.string(), text: z.string(),
        videoRange: z.object({ startMs: z.number(), endMs: z.number() }) });
      const planSchema = z.object({ data: z.object({ variants: z.array(z.object({ shots: z.array(plannedShot) })) }) });
      const { mashupPlanSchema, planMashup } = await import("./mashupPlan");
      const scriptPlan = mashupPlanSchema.parse({ directory: workspace, runId, productId: "test-product", mode: "fixedScript",
        count: 2, segments: [{ id: "test-segment", text: "保持原稿", tags: ["展示"] }] });
      const clipRecords = selectedClips.map(clip => ({
        id: clip.id, payload: { kind: "productVideoClip", workspaceScope, productId: "test-product", sourcePath: selective, sourceRevision,
          startMs: clip.startMs, endMs: clip.endMs, tags: ["展示"], description: "测试片段", embedding: [1, 0] },
      }));
      const planned = await planMashup(scriptPlan, workspace, clipRecords, async text => {
        assert.match(text, /保持原稿/);
        return [1, 0];
      });
      const alternatives = planned.variants.flatMap(variant => variant.shots);
      assert.deepEqual(new Set(alternatives.map(clip => clip.clipId)), new Set(selectedClips.map(clip => clip.id)));
      assert(alternatives.every(clip => clip.text === "保持原稿"));

      const reorderedPlan = await planMashup({
        ...scriptPlan, mode: "fixedScript", count: 2, segments: [
          { id: "first-slot", text: "第一段原稿", tags: ["展示"] },
          { id: "second-slot", text: "第二段原稿", tags: ["展示"] },
        ],
      }, workspace, clipRecords, async () => [1, 0]);
      assert.deepEqual(
        new Set(reorderedPlan.variants.map(variant => variant.shots.map(shot => shot.clipId).join("/"))),
        new Set([selectedClips.map(clip => clip.id).join("/"), [...selectedClips].reverse().map(clip => clip.id).join("/")]),
        "使用相同素材但镜头顺序不同属于两版成片",
      );

      const source = join(workspace, selective);
      const { analyzeProductVideo } = await import("./productVideoShots");
      const { renderScriptMashup } = await import("./scriptMashup");
      let pendingWrite: Promise<void> | undefined;
      let writesCompleted = 0;
      const queueWrite = () => {
        pendingWrite = withFileAccess([source], "write", () => { writesCompleted++; });
      };
      const spawn = Bun.spawn;
      try {
        Bun.spawn = new Proxy(spawn, {
          apply(target, receiver, args) {
            if (Array.isArray(args[0]) && args[0].includes("-filter_threads")) queueWrite();
            return Reflect.apply(target, receiver, args);
          },
        });
        const analysis = await analyzeProductVideo(workspace, source, AbortSignal.timeout(5000));
        assert.equal(analysis.sourceRevision, sourceRevision);
        assert(pendingWrite, "识别持有读取许可时，有同一路径写请求排队");
        await pendingWrite;
        assert.equal(writesCompleted, 1);
      } finally {
        Bun.spawn = spawn;
      }
      const concurrentRender = await renderScriptMashup(workspace, [{ ...ranged, videoRevision: sourceRevision }],
        AbortSignal.timeout(5000), async () => { if (writesCompleted === 1) queueWrite(); });
      assert.equal(concurrentRender.mimeType, "video/mp4");
      await pendingWrite;
      assert.equal(writesCompleted, 2);

      const sameMaterial = await askPlan({ mode: "fixedMaterial", clipIds: [selectedClips[0]!.id],
        scripts: [[{ id: "first", text: "第一版稿" }], [{ id: "second", text: "第二版稿" }]] });
      const sameMaterialPayload: unknown = await sameMaterial.json();
      assert.equal(sameMaterial.status, 200, JSON.stringify(sameMaterialPayload));
      const fixedAlternatives = planSchema.parse(sameMaterialPayload).data.variants.flatMap(variant => variant.shots);
      assert.deepEqual(fixedAlternatives.map(clip => clip.text), ["第一版稿", "第二版稿"]);
      assert(fixedAlternatives.every(clip => clip.clipId === selectedClips[0]!.id
        && clip.videoRevision === sourceRevision && clip.videoRange.startMs === selectedClips[0]!.startMs && clip.videoRange.endMs === selectedClips[0]!.endMs));
      assert.equal((await askPlan({ mode: "fixedMaterial", clipIds: [indexed[0]!.id],
        scripts: [[{ id: "first", text: "范围外画面" }]] })).status, 422);
      assert.equal((await askPlan({ productId: "different-product", mode: "fixedMaterial",
        clipIds: [selectedClips[0]!.id], scripts: [[{ id: "first", text: "其他产品" }]] })).status, 409);

      const single = await submit({ directory: workspace, segments: [first] }, ownerSession.token);
      const singleResult = z.object({ data: z.object({ duration: z.number() }) }).parse(await single.json());
      assert.equal(single.status, 200);
      assert.ok(Math.abs(singleResult.data.duration - 0.7) < 0.04);
      assert.equal(createHash("sha256").update(await readFile(join(workspace, first.videoPath))).digest("hex"), sourceDigest);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((done, fail) => server.close(error => error ? fail(error) : done()));
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv.includes("--verify-script-mashup-route")) {
  await verifyRenderRoute();
} else {
  const { test } = await import("bun:test");
  test("script mashup route renders two authorized clips with narration-aligned cuts and captions", async () => {
    const child = Bun.spawn([process.execPath, resolve(import.meta.path), "--verify-script-mashup-route"], {
      cwd: new URL("../../../", import.meta.url).pathname,
      env: { ...process.env, NODE_ENV: "dev" },
      stdout: "pipe", stderr: "pipe", signal: AbortSignal.timeout(45000),
    });
    const [stdout, stderr, code] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
    assert.equal(code, 0, stdout + stderr);
  }, 50000);
}
