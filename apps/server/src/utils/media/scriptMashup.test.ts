import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { mkdir, mkdtemp, readFile, realpath, rm } from "@toonflow/file";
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
