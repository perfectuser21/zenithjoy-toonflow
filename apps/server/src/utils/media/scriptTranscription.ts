import { constants, lstat, mkdtemp, open, readFile, realpath, rm } from "@toonflow/file";
import { createHash } from "node:crypto";
import { availableParallelism, tmpdir } from "node:os";
import { extname, isAbsolute, join } from "node:path";
import { z } from "zod";
import { prepareWorkspaceFfmpeg } from "@/utils/ffmpeg";
import { resolveWorkspacePath } from "@/utils/workspace/files";
import { transcribeSpeakerAudio, type SpeakerTranscriptionContext } from "./scriptDiarization";

const maximumBytes = 512 * 1024 * 1024;
const maximumSeconds = 301;
const maximumTranscriptBytes = 128 * 1024;
const maximumSegments = 100;
let transcriptionActive = false;

export const scriptTranscriptionSchema = z.strictObject({
  directory: z.string().min(1).max(4096),
  path: z.string().min(1).max(2000),
  revision: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  identifySpeakers: z.boolean().optional(),
});

const videoFormats = new Map([
  [".mp4", "mov"], [".mov", "mov"], [".m4v", "mov"],
  [".webm", "matroska"], [".mkv", "matroska"], [".avi", "avi"], [".ts", "mpegts"], [".ogv", "ogg"],
]);
const durationSchema = z.object({ streams: z.tuple([z.object({ codec_type: z.literal("audio") })]),
  format: z.object({ duration: z.coerce.number().finite().positive() }) });
export type TranscriptionProgress = { phase: "readingAudio" } | { phase: "recognizing"; percent: number };

function reject(message: string, status: number) {
  return Object.assign(new Error(message), { status });
}

async function localRuntime() {
  const executable = process.env.TOONFLOW_LOCAL_ASR_EXECUTABLE;
  const model = process.env.TOONFLOW_LOCAL_ASR_MODEL;
  if (!executable || !model || !isAbsolute(executable) || !isAbsolute(model)) {
    throw reject("服务器尚未配置本地语音识别", 503);
  }
  if (!await lstat(executable).then(file => file.isFile()).catch(() => false)
    || !await lstat(model).then(file => file.isFile()).catch(() => false)) {
    throw reject("服务器本地语音识别程序或模型不可用", 503);
  }
  return { executable, model };
}

function normalizeTranscript(raw: string) {
  const lines = raw.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const groupSize = Math.max(1, Math.ceil(lines.length / maximumSegments));
  const paragraphs: string[] = [];
  for (let index = 0; index < lines.length; index += groupSize) {
    paragraphs.push(lines.slice(index, index + groupSize).join(" "));
  }
  const text = paragraphs.join("\n");
  if (!text) throw reject("视频中未识别到口播文案，可改用手工贴稿", 422);
  if (text.length > 20000 || paragraphs.some(paragraph => paragraph.length > 2000)) throw reject("转写内容超过文案编辑上限，请先剪短视频", 413);
  return text;
}

async function reportRecognitionProgress(
  stream: ReadableStream<Uint8Array>, onProgress: (progress: TranscriptionProgress) => void,
) {
  const decoder = new TextDecoder();
  let remainder = "";
  let previous = 0;
  for await (const chunk of stream) {
    const lines = (remainder + decoder.decode(chunk, { stream: true })).split(/\r?\n/);
    remainder = lines.pop()?.slice(-120) ?? "";
    for (const line of lines) {
      const match = /^whisper_print_progress_callback: progress =\s*(\d{1,3})%$/.exec(line);
      const percent = Number(match?.[1]);
      if (percent > previous && percent <= 100) {
        previous = percent;
        onProgress({ phase: "recognizing", percent });
      }
    }
  }
}

async function transcribeLocalSpeech(
  { executable, model }: Awaited<ReturnType<typeof localRuntime>>, scratch: string, signal: AbortSignal,
  onProgress: (progress: TranscriptionProgress) => void,
) {
  const threads = Math.max(1, Math.min(3, availableParallelism() - 1));
  const worker = Bun.spawn([executable, "--no-gpu", "-m", model, "-f", "speech.wav", "-l", "zh", "-t", String(threads), "-otxt", "-of", "transcript", "-np", "-pp"], {
    cwd: scratch, stdin: "ignore", stdout: "ignore", stderr: "pipe", signal, windowsHide: true, env: { PATH: process.env.PATH },
  });
  const [code] = await Promise.all([worker.exited, reportRecognitionProgress(worker.stderr, onProgress)]);
  signal.throwIfAborted();
  if (code) throw reject("本地语音识别失败，请稍后重试", 502);
  const output = join(scratch, "transcript.txt");
  const result = await lstat(output).catch(() => undefined);
  if (!result?.isFile() || result.size > maximumTranscriptBytes) throw reject("本地语音识别返回了无效文本", 502);
  return { text: normalizeTranscript(await readFile(output, "utf8")) };
}

export async function transcribeWorkspaceVideo(
  cwd: string, input: Omit<z.infer<typeof scriptTranscriptionSchema>, "directory">,
  signal: AbortSignal, authorize: () => Promise<void>, onProgress: (progress: TranscriptionProgress) => void,
  speakerContext?: SpeakerTranscriptionContext,
) {
  const format = videoFormats.get(extname(input.path).toLowerCase());
  if (!format || !/^assets\/(?:[^\\/]+\/)*[^\\/]+$/.test(input.path)) {
    throw reject("服务器无法转写这个视频。请从画布上传 MP4、MOV、M4V、WebM、MKV、AVI、TS 或 OGV 视频", 415);
  }
  const mediaOptions = ["-protocol_whitelist", "file", "-format_whitelist", format, "-f", format, "-max_streams", "16",
    ...(format === "mov" ? ["-enable_drefs", "0", "-use_absolute_path", "0"] : [])];
  const local = input.identifySpeakers ? undefined : await localRuntime();
  if (transcriptionActive) throw reject("语音识别正在运行，请稍后重试", 429);
  transcriptionActive = true;
  const deadline = AbortSignal.timeout(8 * 60 * 1000);
  const active = AbortSignal.any([signal, deadline]);
  let scratch: string | undefined;
  try {
    onProgress({ phase: "readingAudio" });
    await authorize();
    const { path } = await resolveWorkspacePath(cwd, input.path);
    const { ffmpeg, ffprobe } = await prepareWorkspaceFfmpeg(active);
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const source = await handle.stat();
      if (!source.isFile() || source.nlink !== 1 || !source.size || source.size > maximumBytes) {
        throw reject("视频须为不超过 512 MiB 的普通文件", 413);
      }
      const verifySource = async () => {
        const latest = await lstat(path);
        if ((await resolveWorkspacePath(cwd, input.path)).path !== path || !latest.isFile()
          || latest.dev !== source.dev || latest.ino !== source.ino || latest.size !== source.size || latest.nlink !== 1
          || latest.mtimeMs !== source.mtimeMs || latest.ctimeMs !== source.ctimeMs) {
          throw reject("视频内容已变化，请重试", 409);
        }
      };
      await verifySource();
      const hash = createHash("sha256");
      const block = Buffer.alloc(1024 * 1024);
      for (let offset = 0; offset < source.size;) {
        active.throwIfAborted();
        const { bytesRead } = await handle.read(block, 0, Math.min(block.length, source.size - offset), offset);
        if (!bytesRead) throw reject("视频内容已变化，请重试", 409);
        hash.update(block.subarray(0, bytesRead));
        offset += bytesRead;
      }
      const revision = hash.digest("hex");
      if (input.revision && input.revision !== revision) throw reject("视频内容已变化，请重试", 409);
      scratch = await mkdtemp(join(await realpath(tmpdir()), "toonflowTranscribe"));
      const probe = Bun.spawn([ffprobe, "-v", "error", ...mediaOptions, "-select_streams", "a:0", "-show_entries",
        "stream=codec_type:format=duration", "-of", "json", path], {
        cwd: scratch, stdin: "ignore", stdout: "pipe", stderr: "ignore", signal: active, windowsHide: true, env: { PATH: process.env.PATH },
      });
      const [raw, probeCode] = await Promise.all([probe.stdout.text(), probe.exited]);
      let parsed: unknown;
      if (!probeCode) {
        try { parsed = JSON.parse(raw); } catch { /* malformed probe output */ }
      }
      const duration = durationSchema.safeParse(parsed);
      if (!duration.success) throw reject("无法读取视频音轨，请确认视频含有口播", 422);
      if (duration.data.format.duration > maximumSeconds) throw reject("视频转写最长 5 分钟，请先截取口播片段", 413);
      const extraction = Bun.spawn([ffmpeg, "-hide_banner", "-v", "error", "-nostdin", "-n", ...mediaOptions, "-i", path,
        "-map", "0:a:0", "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", "-t", String(maximumSeconds), "speech.wav"], {
        cwd: scratch, stdin: "ignore", stdout: "ignore", stderr: "ignore", signal: active, windowsHide: true, env: { PATH: process.env.PATH },
      });
      if (await extraction.exited) throw reject("无法读取视频音轨，请确认视频含有口播", 422);
      onProgress({ phase: "recognizing", percent: 0 });
      const authorizeSample = async () => { await authorize(); await verifySource(); };
      if (!local && !speakerContext) await authorizeSample();
      const transcript = local
        ? await transcribeLocalSpeech(local, scratch, active, onProgress)
        : await transcribeSpeakerAudio(join(scratch, "speech.wav"), active, speakerContext && {
          ...speakerContext, scope: cwd, sourceRevision: revision, authorize: authorizeSample,
        });
      await authorize();
      await verifySource();
      active.throwIfAborted();
      return { ...transcript, revision };
    } finally { await handle.close(); }
  } catch (error) {
    if (deadline.aborted && !signal.aborted) throw reject("视频转写超时，请截取一段口播后再试", 504);
    throw error;
  } finally {
    transcriptionActive = false;
    if (scratch) await rm(scratch, { recursive: true, force: true });
  }
}
