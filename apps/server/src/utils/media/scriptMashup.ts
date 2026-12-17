import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, stat, withFileReadAccess, writeAtomic, writeFile } from "@toonflow/file";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { z } from "zod";
import { prepareWorkspaceFfmpeg } from "@/utils/ffmpeg";
import { resolveWorkspacePath } from "@/utils/workspace/files";
import { withWorkspaceQuota } from "@/utils/workspace/quota";

const maxInputBytes = 100 * 1024 * 1024;
const maxRangedVideoBytes = 512 * 1024 * 1024;
const maxOutputBytes = 100 * 1024 * 1024;
const maxDuration = 90;
const frameRate = 30;
const sampleRate = 48000;
const activeWorkspaces = new Set<string>();

export const mashupAssetPath = z.string().min(1).max(4096).refine(path => path.startsWith("assets/")
  && path.split("/").every(part => part && part !== "." && part !== ".." && !/[\\:\x00-\x1f]/.test(part)));
export const mashupVideoRangeSchema = z.strictObject({
  startMs: z.number().int().min(0).max(86_400_000),
  endMs: z.number().int().positive().max(86_400_000),
}).refine(range => range.endMs > range.startMs && range.endMs - range.startMs <= 120_000);
export const scriptMashupSchema = z.strictObject({
  directory: z.string().min(1).max(4096),
  segments: z.array(z.strictObject({
    videoPath: mashupAssetPath,
    videoRange: mashupVideoRangeSchema.optional(),
    videoRevision: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    audioPath: mashupAssetPath,
    audioRange: mashupVideoRangeSchema.optional(),
    text: z.string().trim().min(1).max(2000),
  })).min(1).max(24),
});

type ScriptSegment = z.infer<typeof scriptMashupSchema>["segments"][number];
const audioFormats = new Map([
  [".mp3", "mp3"], [".wav", "wav"], [".m4a", "mov"], [".mp4", "mov"], [".aac", "aac"],
  [".flac", "flac"], [".ogg", "ogg"], [".opus", "ogg"], [".aiff", "aiff"], [".aif", "aiff"],
]);

function invalid(message: string, status: number): never {
  throw Object.assign(new Error(message), { status });
}

function inputFlags(format: string) {
  return ["-protocol_whitelist", "file", "-format_whitelist", format, "-f", format, "-max_streams", "16",
    ...(format === "mov" ? ["-enable_drefs", "0", "-use_absolute_path", "0"] : [])];
}

async function verifyInput(cwd: string, relativePath: string, originalPath: string, maxBytes = maxInputBytes) {
  if ((await resolveWorkspacePath(cwd, relativePath)).path !== originalPath) invalid("素材位置已变化，请重新选择", 409);
  const info = await lstat(originalPath);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || !info.size || info.size > maxBytes) {
    invalid(`混剪素材须为不超过 ${maxBytes / 1024 ** 2} MB 的普通媒体文件`, 413);
  }
  return info;
}

function captionTime(milliseconds: number, decimal: string) {
  return new Date(milliseconds).toISOString().slice(11, 23).replace(".", decimal);
}

function timedCaptions(segments: ScriptSegment[], durations: number[], decimal: string) {
  let time = 0;
  return segments.map((segment, index) => {
    const start = time;
    time += durations[index]!;
    // 规范化控制字符并把文字作为字幕数据写入，避免被解释成时间轴控制字符。
    const text = segment.text.replace(/[\u0000-\u001f\u007f]+/g, " ").replaceAll("-->", "→")
      .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
    return `${index + 1}\n${captionTime(Math.round(start * 1000), decimal)} --> ${captionTime(Math.round(time * 1000), decimal)}\n${text}\n`;
  }).join("\n");
}

function filtersFor(durations: number[], audioOffset: number, width: number, height: number) {
  let time = 0;
  let lastFrame = 0;
  const graph = [];
  for (const [index, duration] of durations.entries()) {
    time += duration;
    const endFrame = Math.round(time * frameRate);
    const frames = endFrame - lastFrame;
    lastFrame = endFrame;
    graph.push(`[${index}:V:0]setpts=PTS-STARTPTS,fps=${frameRate},scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1,tpad=stop_mode=clone:stop_duration=${duration},trim=end_frame=${frames},setpts=N/(${frameRate}*TB)[v${index}]`);
    graph.push(`[${audioOffset + index}:a:0]aresample=${sampleRate},aformat=channel_layouts=stereo,apad,atrim=end_sample=${Math.round(duration * sampleRate)},asetpts=N/SR/TB[a${index}]`);
  }
  graph.push(durations.map((_duration, index) => `[v${index}]`).join("") + `concat=n=${durations.length}:v=1:a=0[outv]`);
  graph.push(durations.map((_duration, index) => `[a${index}]`).join("") + `concat=n=${durations.length}:v=0:a=1[outa]`);
  return graph.join(";");
}

const probeSchema = z.object({
  streams: z.array(z.object({ codec_type: z.enum(["video", "audio"]),
    duration: z.coerce.number().finite().positive().optional().catch(undefined),
    width: z.number().int().positive().optional(), height: z.number().int().positive().optional(),
  })).length(1),
  format: z.object({ duration: z.coerce.number().finite().positive() }),
});

async function readMediaInfo(ffprobe: string, source: string, format: string, stream: "V:0" | "a:0", cwd: string, signal: AbortSignal) {
  const child = Bun.spawn([ffprobe, "-v", "error", ...inputFlags(format), "-select_streams", stream,
    "-show_entries", "stream=codec_type,duration,width,height:format=duration", "-of", "json", source], {
    cwd, stdin: "ignore", stdout: "pipe", stderr: "ignore", signal, windowsHide: true,
    env: { PATH: process.env.PATH },
  });
  const [raw, code] = await Promise.all([child.stdout.text(), child.exited]);
  signal.throwIfAborted();
  if (code || !raw || raw.length > 8192) invalid("无法读取本次混剪的音频或视频", 422);
  let data: unknown;
  try { data = JSON.parse(raw); }
  catch { return invalid("无法读取本次混剪的音频或视频", 422); }
  const info = probeSchema.safeParse(data);
  if (!info.success) invalid("无法读取本次混剪的音频或视频", 422);
  const track = info.data.streams[0]!;
  return { ...track, duration: track.duration ?? info.data.format.duration, containerDuration: info.data.format.duration };
}

export async function renderScriptMashup(cwd: string, segments: ScriptSegment[], signal: AbortSignal, authorize: () => Promise<void>) {
  if (activeWorkspaces.has(cwd) || activeWorkspaces.size >= 2) invalid("混剪正在生成，请稍后重试", 429);
  activeWorkspaces.add(cwd);
  let temporary: string | undefined;
  const deadline = AbortSignal.timeout(120000);
  const active = AbortSignal.any([signal, deadline]);
  try {
    const tools = await prepareWorkspaceFfmpeg(active);
    const tempRoot = await realpath(tmpdir());
    temporary = await mkdtemp(join(tempRoot, "toonflowScriptMashup"));
    const scratch = temporary;
    const sources = await Promise.all(segments.map(async segment => {
      if (!/\.(mp4|mov|m4v)$/i.test(segment.videoPath)) invalid("混剪画面须为 MP4、MOV 或 M4V", 400);
      const audioFormat = audioFormats.get(extname(segment.audioPath).toLowerCase());
      if (!audioFormat) invalid("混剪配音格式不受支持", 400);
      return { video: (await resolveWorkspacePath(cwd, segment.videoPath)).path,
        audio: (await resolveWorkspacePath(cwd, segment.audioPath)).path, audioFormat };
    }));
    const output = join(scratch, "output.mp4");
    const captions = join(scratch, "captions.srt");
    const durations = await withFileReadAccess(sources.flatMap(source => [source.video, source.audio]), async read => {
      await authorize();
      const measured: number[] = [];
      const sourceDigests = new Map<string, string>();
      let width = 720;
      let height = 1280;
      for (const [index, source] of sources.entries()) {
        const segment = segments[index]!;
        await verifyInput(cwd, segment.videoPath, source.video, segment.videoRange ? maxRangedVideoBytes : maxInputBytes);
        await verifyInput(cwd, segment.audioPath, source.audio);
        if (segment.videoRevision) {
          let revision = sourceDigests.get(source.video);
          if (!revision) {
            const hash = createHash("sha256");
            for await (const bytes of read(source.video)) hash.update(bytes);
            revision = hash.digest("hex");
            sourceDigests.set(source.video, revision);
          }
          if (revision !== segment.videoRevision) invalid("索引中的原素材已变化，请重新标注后混剪", 409);
        }
        const video = await readMediaInfo(tools.ffprobe, source.video, "mov", "V:0", scratch, active);
        if (!video.width || !video.height || video.width > 4096 || video.height > 4096 || video.width * video.height > 4096 * 2160) {
          invalid("混剪画面分辨率超过支持范围", 422);
        }
        if (index === 0 && video.width > video.height) [width, height] = [1280, 720];
        const narration = await readMediaInfo(tools.ffprobe, source.audio, source.audioFormat, "a:0", scratch, active);
        const videoRange = segment.videoRange;
        const audioRange = segment.audioRange;
        const commonEndMs = Math.min(Math.round(video.duration * 1000), Math.round(narration.duration * 1000));
        const containerEndMs = Math.round(Math.min(video.containerDuration, narration.containerDuration) * 1000);
        if (source.video === source.audio && videoRange && audioRange && videoRange.startMs === audioRange.startMs
          && videoRange.endMs === audioRange.endMs && videoRange.endMs === containerEndMs
          && videoRange.endMs > commonEndMs && videoRange.endMs - commonEndMs <= Math.ceil(1000 / frameRate)) {
          videoRange.endMs = commonEndMs;
          audioRange.endMs = commonEndMs;
        }
        if (videoRange && (videoRange.endMs > Math.round(video.duration * 1000)
          || videoRange.endMs - videoRange.startMs < Math.ceil(1000 / frameRate))) {
          invalid("混剪片段时间范围超出原片或不足一帧，请重新选择画面", 422);
        }
        if (segment.audioRange && segment.audioRange.endMs > Math.round(narration.duration * 1000)) {
          invalid("混剪片段声音范围超出原片，请重新选择画面", 422);
        }
        const narrationDuration = segment.audioRange
          ? (segment.audioRange.endMs - segment.audioRange.startMs) / 1000 : narration.duration;
        if (narrationDuration < 1 / frameRate || narrationDuration > maxDuration) invalid("生成的配音时长超出混剪范围", 422);
        measured.push(narrationDuration);
      }
      if (measured.reduce((sum, duration) => sum + duration, 0) > maxDuration) invalid("混剪总时长最多 90 秒", 422);

      await writeFile(captions, timedCaptions(segments, measured, ","), { flag: "wx", mode: 0o600, signal: active });
      const videoInputs = sources.flatMap((source, index) => {
        const range = segments[index]!.videoRange;
        const length = range ? (range.endMs - range.startMs) / 1000 : measured[index]!;
        return [...inputFlags("mov"), "-threads", "1", ...(range ? ["-ss", String(range.startMs / 1000)] : []),
          "-t", String(Math.min(length, measured[index]!)), "-i", source.video];
      });
      const audioInputs = sources.flatMap((source, index) => {
        const range = segments[index]!.audioRange;
        return [...inputFlags(source.audioFormat), "-threads", "1", ...(range ? ["-ss", String(range.startMs / 1000),
          "-t", String((range.endMs - range.startMs) / 1000)] : []), "-i", source.audio];
      });
      const child = Bun.spawn([tools.ffmpeg, "-hide_banner", "-v", "error", "-nostdin", "-n", ...videoInputs, ...audioInputs,
        ...inputFlags("srt"), "-i", captions, "-filter_complex_threads", "2",
        "-filter_complex", filtersFor(measured, sources.length, width, height),
        "-map", "[outv]", "-map", "[outa]", "-map", `${sources.length * 2}:s:0`,
        "-c:v", "libx264", "-threads", "2", "-preset", "fast", "-crf", "20", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-c:s", "mov_text", "-metadata:s:s:0", "language=zho", "-movflags", "+faststart",
        "-map_metadata", "-1", "-fs", String(maxOutputBytes), output], {
        cwd: scratch, stdin: "ignore", stdout: "ignore", stderr: "ignore", signal: active, windowsHide: true,
        env: { PATH: process.env.PATH },
      });
      const exit = await child.exited;
      active.throwIfAborted();
      if (exit !== 0) invalid("无法生成混剪成片，请检查选中的素材", 422);
      return measured;
    }, active);

    const info = await stat(output);
    if (!info.size || info.size >= maxOutputBytes) invalid("混剪成片须小于 100 MB", 413);
    const rendered = await readMediaInfo(tools.ffprobe, output, "mov", "V:0", temporary, active);
    const duration = durations.reduce((sum, value) => sum + value, 0);
    if (Math.abs(rendered.duration - duration) > 1 / frameRate + 0.025) invalid("成片时长和配音时间轴不一致", 422);
    const bytes = await readFile(output, { signal: active });
    await authorize();
    active.throwIfAborted();
    const folder = await resolveWorkspacePath(cwd, "assets/scriptMashup", true);
    if (folder.path !== resolve(cwd, "assets", "scriptMashup")) invalid("混剪输出文件夹无效", 403);
    await mkdir(folder.path, { recursive: true, mode: 0o700 });
    const id = crypto.randomUUID();
    const path = `assets/scriptMashup/${id}.mp4`;
    const captionsPath = `assets/scriptMashup/${id}.vtt`;
    const videoTarget = await resolveWorkspacePath(cwd, path);
    const captionsTarget = await resolveWorkspacePath(cwd, captionsPath);
    const vtt = "WEBVTT\n\n" + timedCaptions(segments, durations, ".");
    await withWorkspaceQuota(videoTarget.path, bytes.length + Buffer.byteLength(vtt), false, async () => {
      await authorize();
      active.throwIfAborted();
      await writeAtomic(captionsTarget.path, vtt, { exclusive: true });
      await writeAtomic(videoTarget.path, bytes, { exclusive: true });
    });
    return { path, captionsPath, mimeType: "video/mp4" as const, duration };
  } catch (error) {
    if (deadline.aborted && !signal.aborted) invalid("混剪生成超时，请使用较短的素材", 504);
    throw error;
  } finally {
    try {
      if (temporary && dirname(temporary) === await realpath(tmpdir())) await rm(temporary, { recursive: true, force: true });
    } finally { activeWorkspaces.delete(cwd); }
  }
}
