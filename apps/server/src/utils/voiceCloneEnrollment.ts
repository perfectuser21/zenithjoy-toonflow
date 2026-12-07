import { constants, lstat, mkdtemp, open, readFile, rm, writeFile } from "@toonflow/file";
import { createHash, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Request } from "express";
import type { VoiceCloneEnrollment } from "@toonflow/multi-tenant-db";
import { z } from "zod";
import { prepareWorkspaceFfmpeg } from "@/utils/ffmpeg";
import { modelGateway } from "@/utils/multiTenant/gateway";
import { requestIdentity } from "@/utils/multiTenant/runtime";
import { configuredEnrollmentSlots, requireVoiceCloneDatabase, voiceCloneWorkspaceHash } from "@/utils/voiceClone";
import { resolveWorkspace } from "@/utils/workspace";
import { resolveWorkspacePath } from "@/utils/workspace/files";

const digestSchema = z.string().regex(/^[a-f0-9]{64}$/);
const sourceFields = {
  directory: z.string().min(1).max(4096),
  sourceSha256: digestSchema,
};
export const enrollmentStatusSchema = z.strictObject(sourceFields);
export const enrollmentStartSchema = enrollmentStatusSchema.extend({
  sourcePath: z.string().min(1).max(2048),
  consent: z.literal("reference-voice-volcengine-v1"),
});
export const enrollmentRevokeSchema = enrollmentStatusSchema.extend({ id: z.uuid() });

function hash(value: string | Uint8Array) {
  return createHash("sha256").update(value).digest("hex");
}

function fail(status: number, message: string): never {
  throw Object.assign(new Error(message), { status });
}

async function requireScope(req: Request, input: z.infer<typeof enrollmentStatusSchema>) {
  const actor = requestIdentity(req);
  if (!actor) fail(401, "请先登录创作账号");
  if (actor.role !== "user") fail(403, "请使用已分配音色额度的创作账号");
  const directory = await resolveWorkspace(req, input.directory);
  const scope = { ownerId: actor.id, workspaceHash: voiceCloneWorkspaceHash(directory), sourceSha256: input.sourceSha256 };
  const db = await requireVoiceCloneDatabase();
  await db.initializeVoiceCloneEnrollments();
  return { directory, scope, db };
}

function assignedSlot(scope: { ownerId: string; workspaceHash: string }) {
  const slots = configuredEnrollmentSlots().filter(slot => slot.ownerId === scope.ownerId && slot.workspaceHash === scope.workspaceHash);
  if (slots.length > 1) fail(503, "工作区参考音色配额配置冲突，请联系管理员");
  return slots[0];
}

async function providerKey(req: Request, routeId: string, apiKeyHash: string) {
  const actor = requestIdentity(req);
  if (!actor) fail(401, "请先登录创作账号");
  const { route, upstream } = await modelGateway.resolve("audio", "multiTenant", routeId, undefined, undefined, { actor });
  const key = upstream.config.apiKey;
  if (route.id !== routeId || route.target !== "backend" || route.providerId !== "volcengine"
    || route.upstreamModelId !== "seed-tts-2.0-standard" || typeof key !== "string" || hash(key) !== apiKeyHash) {
    fail(409, "参考音色配额与当前配音路由不匹配，请联系工作区管理员");
  }
  return key;
}

const vendorOrigin = "https://openspeech.bytedance.com/api/v3/tts/";
const vendorStatusSchema = z.object({
  speaker_id: z.string(),
  status: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
  available_training_times: z.number().int().nonnegative().optional(),
  create_time: z.number().int().safe().nonnegative().optional(),
  speaker_status: z.array(z.object({ model_type: z.number().int() })).optional(),
});

async function queryVendor(key: string, speakerId: string) {
  const response = await fetch(vendorOrigin + "get_voice", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(10_000),
    headers: { "X-Api-Key": key, "X-Api-Request-Id": randomUUID(), "Content-Type": "application/json" },
    body: JSON.stringify({ speaker_id: speakerId }),
  });
  if (!response.ok) throw new Error("获取参考音色供应商状态失败");
  const status = vendorStatusSchema.parse(await response.json());
  if (status.speaker_id !== speakerId) throw new Error("供应商返回的音色不匹配");
  return status;
}

function confirmedReady(record: VoiceCloneEnrollment, vendor: z.infer<typeof vendorStatusSchema>) {
  const remainingBefore = record.remainingBefore;
  const hasClone2Model = vendor.speaker_status?.some(({ model_type }) => model_type === 4 || model_type === 5);
  return (vendor.status === 2 || vendor.status === 4) && hasClone2Model && remainingBefore !== null
    && vendor.available_training_times === remainingBefore - 1
    && (record.vendorCreatedAt === null || record.vendorCreatedAt === vendor.create_time);
}

export async function verifyEnrolledVoiceBeforeSynthesis(profileId: string, key: unknown) {
  const record = await (await requireVoiceCloneDatabase()).getVoiceCloneEnrollmentById(profileId);
  if (!record) return;
  if (record.state !== "ready" || record.vendorCreatedAt === null || typeof key !== "string" || hash(key) !== record.reference.apiKeyHash) {
    fail(409, "参考音色登记与当前配音路由不匹配");
  }
  const vendor = await queryVendor(key, record.reference.speakerId).catch(() => fail(502, "暂时无法验证参考音色，请稍后再试"));
  if (!confirmedReady(record, vendor)) fail(409, "供应商的参考音色已变化，请联系管理员");
}

async function extractAudio(directory: string, sourcePath: string, expectedHash: string) {
  const { path } = await resolveWorkspacePath(directory, sourcePath);
  const video = await lstat(path);
  if (!video.isFile() || video.size <= 0 || video.size > 100 * 1024 * 1024) {
    fail(422, "参考视频须为不超过 100 MB 的普通 MP4 文件");
  }
  const signal = AbortSignal.timeout(30_000);
  const { ffmpeg, ffprobe } = await prepareWorkspaceFfmpeg(signal);
  const scratch = await mkdtemp(join(tmpdir(), "toonflow-reference-voice-"));
  try {
    const input = join(scratch, "source.mp4");
    const output = join(scratch, "sample.wav");
    // Hash the exact bounded bytes copied into the private FFmpeg input.
    const source = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const info = await source.stat();
      if (!info.isFile() || info.ino !== video.ino || info.dev !== video.dev || info.size !== video.size) {
        fail(409, "参考视频已变化，请重新提取文案并确认授权");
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
        fail(409, "参考视频已变化，请重新提取文案并确认授权");
      }
    } finally {
      await source.close();
    }
    const inputOptions = ["-protocol_whitelist", "file", "-f", "mov", "-format_whitelist", "mov",
      "-enable_drefs", "0", "-use_absolute_path", "0"];
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "FFREPORT"));
    const probe = Bun.spawn([ffprobe, "-v", "error", ...inputOptions, "-select_streams", "v:0", "-show_entries", "stream=codec_type",
      "-of", "csv=p=0", input], { stdout: "pipe", stderr: "ignore", signal, env, windowsHide: true });
    const [streamType, probeCode] = await Promise.all([probe.stdout.text(), probe.exited]);
    if (probeCode !== 0 || streamType.trim() !== "video") fail(422, "无法读取参考 MP4 视频");
    const extraction = Bun.spawn([ffmpeg, "-nostdin", "-v", "error", "-threads", "1", ...inputOptions, "-i", input,
      "-map", "0:a:0", "-vn", "-sn", "-dn", "-t", "25", "-ac", "1", "-ar", "24000", "-c:a", "pcm_s16le", output],
      { stdout: "ignore", stderr: "ignore", signal, env, windowsHide: true });
    if (await extraction.exited !== 0) fail(422, "参考视频中没有可用的原声");
    const audio = await readFile(output);
    if (audio.length < 5 * 48_000 || audio.length > 25 * 48_000 + 4096) {
      fail(422, "参考视频须包含至少 5 秒清晰的人声");
    }
    return audio;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

function publicState(record: VoiceCloneEnrollment | undefined, available = false) {
  return record ? { id: record.id, state: record.state } : { state: available ? "available" : "unavailable" };
}

export async function enrollmentStatus(req: Request, input: z.infer<typeof enrollmentStatusSchema>) {
  const { scope, db } = await requireScope(req, input);
  const record = await db.getVoiceCloneEnrollment(scope);
  if (!record) {
    const slot = assignedSlot(scope);
    return publicState(undefined, Boolean(slot && !await db.hasVoiceCloneProfileSpeaker(slot.speakerId)
      && !await db.hasVoiceCloneEnrollmentForSpeaker(slot.speakerId)));
  }
  if (record.state !== "submitting") return publicState(record);
  const key = await providerKey(req, record.reference.modelRouteId, record.reference.apiKeyHash);
  let result: Awaited<ReturnType<typeof queryVendor>>;
  try {
    result = await queryVendor(key, record.reference.speakerId);
  } catch {
    return publicState(await db.getVoiceCloneEnrollment(scope));
  }
  // The vendor clock reports creation at millisecond units with second precision.
  if (confirmedReady(record, result) && record.submittedAt !== null && result.create_time !== undefined
    && result.create_time >= Math.floor(record.submittedAt / 1000) * 1000 && result.create_time <= Date.now() + 1000) {
    await db.initializeVoiceCloneProfiles();
    await db.transitionVoiceCloneEnrollment(record, {
      from: "submitting", to: "ready", at: Date.now(), vendorCreatedAt: result.create_time,
    });
  } else if (result.status === 3) {
    await db.transitionVoiceCloneEnrollment(record, { from: "submitting", to: "failed" });
  }
  return publicState(await db.getVoiceCloneEnrollment(scope));
}

export async function startEnrollment(req: Request, input: z.infer<typeof enrollmentStartSchema>) {
  const { directory, scope, db } = await requireScope(req, input);
  const current = await db.getVoiceCloneEnrollment(scope);
  if (current && current.state !== "reserved") return publicState(current);
  const slot = assignedSlot(scope);
  if (!slot) fail(409, "工作区没有预分配的克隆音色额度，请联系管理员");
  const slotKey = hash(JSON.stringify([slot.accountId, slot.speakerId]));
  if (current && (current.slotKey !== slotKey || current.reference.modelRouteId !== slot.modelRouteId
    || current.reference.apiKeyHash !== slot.apiKeyHash || current.reference.sampleReference !== input.sourcePath)) {
    fail(409, "此参考音色配额的来源或配置已变化，请联系管理员");
  }
  await db.initializeVoiceCloneProfiles();
  // Legacy profiles do not carry a provider account ID. Fence this speaker across all platform routes.
  if (await db.hasVoiceCloneProfileSpeaker(slot.speakerId)) {
    fail(409, "此预分配音色已关联其他档案，请联系工作区管理员");
  }
  const key = await providerKey(req, slot.modelRouteId, slot.apiKeyHash);
  const audio = await extractAudio(directory, input.sourcePath, input.sourceSha256);
  let baseline: Awaited<ReturnType<typeof queryVendor>>;
  try {
    baseline = await queryVendor(key, slot.speakerId);
  } catch {
    return fail(502, "暂时无法确认供应商音色额度，请稍后再试");
  }
  if (baseline.status !== 0 || !baseline.available_training_times) {
    fail(409, "预分配音色已使用或额度不足，请联系工作区管理员");
  }
  if (!current) {
    await db.createVoiceCloneEnrollment({ ...scope, id: randomUUID(), slotKey, reference: {
      apiKeyHash: slot.apiKeyHash, speakerId: slot.speakerId, modelRouteId: slot.modelRouteId,
      name: "参考视频原声音色", authorizationSource: input.consent, sampleReference: input.sourcePath, authorizedAt: Date.now(),
    } });
  }
  const record = await db.getVoiceCloneEnrollment(scope);
  if (!record || record.slotKey !== slotKey || record.reference.sampleReference !== input.sourcePath) {
    fail(409, "此预分配音色已被占用，请联系工作区管理员");
  }
  if (!await db.transitionVoiceCloneEnrollment(record, {
    from: "reserved", to: "submitting", submittedAt: Date.now(), remainingBefore: baseline.available_training_times,
  })) {
    return publicState(await db.getVoiceCloneEnrollment(scope));
  }
  // A lost reply can follow a successful upload. Only the status endpoint may reconcile it.
  const uploadSignal = AbortSignal.timeout(60_000);
  const response = await fetch(vendorOrigin + "voice_clone", {
    method: "POST", redirect: "error", signal: uploadSignal,
    headers: { "X-Api-Key": key, "X-Api-Request-Id": record.id, "Content-Type": "application/json" },
    body: JSON.stringify({ speaker_id: slot.speakerId, audio: { data: audio.toString("base64"), format: "wav" }, language: 0 }),
  }).catch(() => {
    console.warn(JSON.stringify({ event: "voiceCloneEnrollmentUploadUnconfirmed", enrollmentId: record.id,
      reason: uploadSignal.aborted ? "timeout" : "transport" }));
    return undefined;
  });
  await response?.body?.cancel().catch(() => {});
  if (response && !response.ok) {
    console.warn(JSON.stringify({ event: "voiceCloneEnrollmentUploadRejected", enrollmentId: record.id, status: response.status }));
  }
  if (response && [400, 401, 403, 422].includes(response.status)) {
    await db.transitionVoiceCloneEnrollment(record, { from: "submitting", to: "failed" });
  }
  return publicState(await db.getVoiceCloneEnrollment(scope));
}

export async function revokeEnrollment(req: Request, input: z.infer<typeof enrollmentRevokeSchema>) {
  const { scope, db } = await requireScope(req, input);
  let record = await db.getVoiceCloneEnrollment(scope);
  while (record?.id === input.id) {
    if (record.state === "revoked") return publicState(record);
    if (await db.transitionVoiceCloneEnrollment(record, { from: record.state, to: "revoked", at: Date.now() })) {
      return publicState({ ...record, state: "revoked" });
    }
    record = await db.getVoiceCloneEnrollment(scope);
  }
  return fail(404, "此工作区没有对应的参考音色登记");
}
