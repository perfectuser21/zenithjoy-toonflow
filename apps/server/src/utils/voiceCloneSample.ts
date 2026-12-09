import { constants, lstat, mkdtemp, open, readFile, rm, writeFile } from "@toonflow/file";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { prepareWorkspaceFfmpeg } from "@/utils/ffmpeg";
import { resolveWorkspacePath } from "@/utils/workspace/files";

function fail(status: number, message: string): never {
  throw Object.assign(new Error(message), { status });
}

export async function extractVoiceCloneSample(directory: string, sourcePath: string, expectedHash: string,
  options: { allowAudio?: boolean; range?: { start: number; end: number } } = {}) {
  const demuxers = { ".mp4": "mov", ".m4a": "mov", ".wav": "wav", ".mp3": "mp3", ".ogg": "ogg", ".flac": "flac", ".webm": "matroska" };
  const extension = extname(sourcePath).toLowerCase();
  const demuxer = options.allowAudio ? demuxers[extension as keyof typeof demuxers] : "mov";
  if (!demuxer) fail(422, "参考素材须为 MP4、M4A、WAV、MP3、OGG、FLAC 或 WebM");
  const { path } = await resolveWorkspacePath(directory, sourcePath);
  const video = await lstat(path);
  if (!video.isFile() || video.size <= 0 || video.size > 100 * 1024 * 1024) {
    fail(422, "参考素材须为不超过 100 MiB 的普通文件");
  }
  const signal = AbortSignal.timeout(30_000);
  const { ffmpeg, ffprobe } = await prepareWorkspaceFfmpeg(signal);
  const scratch = await mkdtemp(join(tmpdir(), "toonflow-reference-voice-"));
  try {
    const input = join(scratch, "source");
    const output = join(scratch, "sample.wav");
    // Hash the exact bounded bytes copied into the private FFmpeg input.
    const source = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const info = await source.stat();
      if (!info.isFile() || info.ino !== video.ino || info.dev !== video.dev || info.size !== video.size) {
        fail(409, "参考素材已变化，请重新确认素材和授权");
      }
      const stream = source.createReadStream({ start: 0, end: video.size, autoClose: false, signal });
      const hasher = createHash("sha256");
      let bytes = 0;
      await writeFile(input, (async function* () {
        for await (const chunk of stream) {
          bytes += chunk.length;
          hasher.update(chunk);
          yield chunk;
        }
      })(), { mode: 0o600, signal });
      if (bytes !== video.size || hasher.digest("hex") !== expectedHash) {
        fail(409, "参考素材已变化，请重新确认素材和授权");
      }
    } finally {
      await source.close();
    }
    const inputOptions = ["-protocol_whitelist", "file", "-f", demuxer, "-format_whitelist", demuxer,
      ...(demuxer === "mov" ? ["-enable_drefs", "0", "-use_absolute_path", "0"] : [])];
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "FFREPORT"));
    if (!options.allowAudio) {
      const probe = Bun.spawn([ffprobe, "-v", "error", ...inputOptions, "-select_streams", "v:0", "-show_entries", "stream=codec_type",
        "-of", "csv=p=0", input], { stdout: "pipe", stderr: "ignore", signal, env, windowsHide: true });
      const [streamType, probeCode] = await Promise.all([probe.stdout.text(), probe.exited]);
      if (probeCode !== 0 || streamType.trim() !== "video") fail(422, "无法读取参考 MP4 视频");
    }
    const extraction = Bun.spawn([ffmpeg, "-nostdin", "-v", "error", "-threads", "1", ...inputOptions, "-i", input,
      ...(options.range ? ["-ss", String(options.range.start)] : []),
      "-map", "0:a:0", "-vn", "-sn", "-dn", "-t", String(options.range ? options.range.end - options.range.start : 25),
      "-ac", "1", "-ar", "24000", "-c:a", "pcm_s16le", output],
      { stdout: "ignore", stderr: "ignore", signal, env, windowsHide: true });
    if (await extraction.exited !== 0) fail(422, "参考素材中没有可用的原声");
    const audio = await readFile(output);
    if (audio.length < 5 * 48_000 || audio.length > 25 * 48_000 + 4096) {
      fail(422, "参考素材须包含至少 5 秒清晰的人声");
    }
    return audio;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
