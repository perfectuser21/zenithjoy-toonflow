import { open, mkdtemp, writeFile, unlink, rmdir } from "@toonflow/file";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { prepareWorkspaceFfmpeg } from "@/utils/ffmpeg";
import { resolveWorkspacePath } from "@/utils/workspace/files";
import { autoDlError } from "./autoDlH3";
import type { H3Media, H3Mode, H3MediaRole } from "./autoDlH3Graph";

export const h3Asset = z.object({ path: z.string().min(1).max(4096), mimeType: z.string().max(64).optional() });
type Asset = z.infer<typeof h3Asset>;
type Reference = { role: H3MediaRole; asset: Asset };
type Input = {
  image?: Asset;
  images?: Asset[];
  videos?: Asset[];
  audios?: Asset[];
  firstFrame?: Asset;
  lastFrame?: Asset;
};

const mimeTypes = {
  png: "image/png", jpeg: "image/jpeg", webp: "image/webp",
  mp4: "video/mp4", webm: "video/webm", wav: "audio/wav", mp3: "audio/mpeg", m4a: "audio/mp4",
} as const;

function identify(bytes: Buffer, role: H3MediaRole): keyof typeof mimeTypes | undefined {
  const header = bytes.subarray(0, 4).toString();
  const kind = bytes.subarray(8, 12).toString();
  const mp4 = bytes.subarray(4, 8).toString() === "ftyp";
  if (role === "video") {
    if (mp4) return "mp4";
    if (bytes.subarray(0, 4).toString("hex") === "1a45dfa3") return "webm";
    return;
  }
  if (role === "audio") {
    if (header === "RIFF" && kind === "WAVE") return "wav";
    if (mp4) return "m4a";
    if (header.startsWith("ID3") || bytes[0] === 255 && ((bytes[1] ?? 0) & 0xe0) === 0xe0) return "mp3";
    return;
  }
  if (bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a") return "png";
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "jpeg";
  if (header === "RIFF" && kind === "WEBP") return "webp";
}

function references(mode: H3Mode, input: Input): Reference[] {
  const images = input.images ?? (input.image ? [input.image] : []);
  const video = input.videos ?? [];
  const audio = input.audios ?? [];
  const { firstFrame, lastFrame } = input;
  if (input.image && input.images?.length) throw autoDlError("参考图参数重复");
  if (mode === "reference") {
    if (firstFrame || lastFrame) throw autoDlError("参考模式请直接连接参考素材");
    const items: Reference[] = [
      ...images.map(asset => ({ role: "image" as const, asset })),
      ...video.map(asset => ({ role: "video" as const, asset })),
      ...audio.map(asset => ({ role: "audio" as const, asset })),
    ];
    if (!items.length || items.length > 12) throw autoDlError("参考模式需要 1 到 12 个素材");
    return items;
  }
  if (images.length || video.length || audio.length) throw autoDlError("当前模式只接收相应的帧图片");
  const firstNeeded = mode === "first" || mode === "firstLast";
  const lastNeeded = mode === "last" || mode === "firstLast";
  if (Boolean(firstFrame) !== firstNeeded || Boolean(lastFrame) !== lastNeeded) {
    throw autoDlError(mode === "text" ? "文生视频只需要提示词" : "请按生成模式连接首帧或尾帧");
  }
  return [...firstFrame ? [{ role: "first" as const, asset: firstFrame }] : [], ...lastFrame ? [{ role: "last" as const, asset: lastFrame }] : []];
}

const probeSchema = z.object({
  format: z.object({ duration: z.coerce.number().positive() }),
  streams: z.array(z.object({
    codec_type: z.string(), width: z.number().int().positive().optional(), height: z.number().int().positive().optional(),
  })),
});

async function inspectMedia(bytes: Buffer, role: "video" | "audio", extension: keyof typeof mimeTypes, signal: AbortSignal) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(12000)]);
  const { ffprobe } = await prepareWorkspaceFfmpeg(deadline);
  const mov = extension === "mp4" || extension === "m4a";
  const format = mov ? "mov" : extension === "webm" ? "matroska" : extension;
  const directory = await mkdtemp(join(tmpdir(), "toonflow-h3-probe-"));
  const copy = join(directory, "media");
  let parsed: ReturnType<typeof probeSchema.safeParse>;
  try {
    await writeFile(copy, bytes, { mode: 0o600, flag: "wx" });
    const probe = Bun.spawn([ffprobe, "-v", "error", "-protocol_whitelist", "file", "-f", format,
      ...mov ? ["-enable_drefs", "0", "-use_absolute_path", "0"] : [],
      "-show_entries", "format=duration:stream=codec_type,width,height", "-of", "json", copy],
    { stdin: "ignore", stdout: "pipe", stderr: "ignore", windowsHide: true, signal: deadline });
    const [body, exit] = await Promise.all([probe.stdout.text(), probe.exited]);
    parsed = probeSchema.safeParse(exit === 0 ? JSON.parse(body) : undefined);
  } finally {
    await unlink(copy).catch(() => {});
    await rmdir(directory).catch(() => {});
  }
  if (!parsed.success) throw autoDlError("无法读取参考素材时长，请检查文件格式");
  const duration = parsed.data.format.duration;
  if (duration < 1.98 || duration > 15.05) throw autoDlError("每段参考视频或音频须为 2–15 秒");
  const stream = parsed.data.streams.find(entry => entry.codec_type === role);
  if (!stream) throw autoDlError("参考素材缺少对应的视频或音频轨道");
  if (role === "audio") return { duration };
  if (!stream.width || !stream.height || stream.width * stream.height > 3840 * 2160) {
    throw autoDlError("参考视频尺寸不受支持");
  }
  const scale = Math.min(1, 848 / Math.max(stream.width, stream.height), 480 / Math.min(stream.width, stream.height));
  const even = (size: number) => Math.max(2, Math.round(size * scale / 2) * 2);
  return { duration, width: even(stream.width), height: even(stream.height), sound: parsed.data.streams.some(x => x.codec_type === "audio") };
}

export async function readH3Media(root: string, mode: H3Mode, input: Input, signal: AbortSignal) {
  const result: (H3Media & { blob: Blob; extension: string })[] = [];
  const duration = { video: 0, audio: 0 };
  let total = 0;
  for (const { role, asset } of references(mode, input)) {
    signal.throwIfAborted();
    const { path } = await resolveWorkspacePath(root, asset.path);
    const handle = await open(path, "r");
    let bytes: Buffer;
    try {
      const { size, isFile } = await handle.stat().then(info => ({ size: info.size, isFile: info.isFile() }));
      const limit = role === "video" ? 30 : 12;
      if (!isFile || size < 1 || size > limit * 1024 ** 2) throw autoDlError(`参考素材须为不超过 ${limit} MB 的普通文件`);
      total += size;
      if (total > 96 * 1024 ** 2) throw autoDlError("参考素材合计须不超过 96 MB");
      bytes = Buffer.alloc(size);
      const { bytesRead } = await handle.read(bytes, 0, size, 0);
      if (bytesRead !== size) throw autoDlError("参考素材有变化，请重新选择");
    } finally { await handle.close(); }
    const extension = identify(bytes, role);
    if (!extension) throw autoDlError("参考图支持 PNG、JPEG、WebP，参考视频支持 MP4、WebM，参考音频支持 WAV、MP3、M4A");
    let media: H3Media = { role };
    if (role === "video" || role === "audio") {
      const { duration: seconds, ...details } = await inspectMedia(bytes, role, extension, signal);
      duration[role] += seconds;
      if (duration[role] > 15.05) throw autoDlError("参考视频和参考音频各自合计须不超过 15 秒");
      media = { role, ...details };
    }
    result.push({ ...media, blob: new Blob([new Uint8Array(bytes)], { type: mimeTypes[extension] }), extension });
  }
  return result;
}
