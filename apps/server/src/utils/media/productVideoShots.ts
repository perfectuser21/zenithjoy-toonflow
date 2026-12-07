import { createHash } from "node:crypto";
import { dirname } from "node:path";
import { createReadStream, lstat, withFileAccess } from "@toonflow/file";
import { z } from "zod";
import { prepareWorkspaceFfmpeg } from "@/utils/ffmpeg";

const maxVideoBytes = 512 * 1024 * 1024;
const minShotMs = 450;
const maxShotMs = 8000;
const maxSourceMs = 30 * 60 * 1000;
const activeWorkspaces = new Set<string>();
const movInput = ["-protocol_whitelist", "file", "-format_whitelist", "mov", "-f", "mov",
  "-enable_drefs", "0", "-use_absolute_path", "0", "-max_streams", "16"];
const probeResult = z.object({
  streams: z.array(z.object({ codec_type: z.literal("video") })).length(1),
  format: z.object({ duration: z.coerce.number().finite().positive() }),
});

function invalid(message: string, status: number): never {
  throw Object.assign(new Error(message), { status });
}

function divideShots(durationMs: number, cuts: number[]) {
  const ends: number[] = [];
  let last = 0;
  for (const cut of cuts) {
    if (cut - last < minShotMs || durationMs - cut < minShotMs) continue;
    ends.push(cut);
    last = cut;
  }
  ends.push(durationMs);
  const shots: { startMs: number; endMs: number; sampleMs: number }[] = [];
  let sceneStart = 0;
  for (const sceneEnd of ends) {
    const parts = Math.ceil((sceneEnd - sceneStart) / maxShotMs);
    for (let index = 0; index < parts; index++) {
      const startMs = sceneStart + Math.round((sceneEnd - sceneStart) * index / parts);
      const endMs = sceneStart + Math.round((sceneEnd - sceneStart) * (index + 1) / parts);
      shots.push({ startMs, endMs, sampleMs: startMs + Math.floor((endMs - startMs) / 2) });
    }
    sceneStart = sceneEnd;
  }
  return shots;
}

export async function analyzeProductVideo(workspace: string, source: string, signal: AbortSignal) {
  if (activeWorkspaces.has(workspace) || activeWorkspaces.size >= 2) {
    invalid("正在分析其他素材，请稍后重试", 429);
  }
  activeWorkspaces.add(workspace);
  const deadline = AbortSignal.timeout(120000);
  const active = AbortSignal.any([signal, deadline]);
  try {
    const tools = await prepareWorkspaceFfmpeg(active);
    return await withFileAccess([source], "read", async () => {
      const before = await lstat(source);
      if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || !before.size || before.size > maxVideoBytes) {
        invalid("素材须为不超过 512 MiB 的普通视频文件", 413);
      }
      const options = { cwd: dirname(source), stdin: "ignore", stdout: "pipe", stderr: "ignore",
        signal: active, windowsHide: true, env: { PATH: process.env.PATH } } as const;
      const probe = Bun.spawn([tools.ffprobe, "-v", "error", ...movInput, "-select_streams", "V:0",
        "-show_entries", "stream=codec_type:format=duration", "-of", "json", source], options);
      const [metadata, probeExit] = await Promise.all([probe.stdout.json().catch(() => undefined), probe.exited]);
      active.throwIfAborted();
      const info = probeResult.safeParse(metadata);
      if (probeExit !== 0 || !info.success) invalid("无法读取素材的视频轨道", 422);
      const durationMs = Math.round(info.data.format.duration * 1000);
      if (durationMs < 1 || durationMs > maxSourceMs) invalid("素材分析支持 30 分钟以内的视频", 413);

      const detector = Bun.spawn([tools.ffmpeg, "-hide_banner", "-v", "error", "-nostdin", "-threads", "2",
        ...movInput, "-i", source, "-map", "0:V:0", "-an", "-sn", "-dn", "-filter_threads", "1",
        "-vf", "scale=320:180:force_original_aspect_ratio=decrease,select=gt(scene\\,0.30),metadata=print:key=lavfi.scene_score:file=-",
        "-f", "null", "-"], options);
      const [markers, detectorExit] = await Promise.all([detector.stdout.text(), detector.exited]);
      active.throwIfAborted();
      if (detectorExit !== 0) invalid("无法识别素材的镜头变化", 422);
      const cuts = Array.from(markers.matchAll(/\bpts_time:([\d.]+)/g), match => Math.round(Number(match[1]) * 1000));
      const digest = createHash("sha256");
      for await (const chunk of createReadStream(source, { signal: active })) digest.update(chunk);
      const after = await lstat(source);
      if (before.ino !== after.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) {
        invalid("素材在分析期间已变化，请重试", 409);
      }
      return { durationMs, sourceRevision: digest.digest("hex"), shots: divideShots(durationMs, cuts) };
    }, active);
  } catch (error) {
    if (deadline.aborted && !signal.aborted) invalid("分析素材超时，请使用较短的原片", 504);
    throw error;
  } finally {
    activeWorkspaces.delete(workspace);
  }
}
