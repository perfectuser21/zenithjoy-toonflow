import { createHash, randomUUID } from "node:crypto";
import { dirname } from "node:path";
import type { Request } from "express";
import { openDatabase, type AdminDatabase, type VoiceCloneProfileRecord } from "@toonflow/multi-tenant-db";
import { z } from "zod";
import conf from "@/utils/conf";
import { authorize } from "@/utils/multiTenant";
import { modelGateway } from "@/utils/multiTenant/gateway";
import { requestIdentity } from "@/utils/multiTenant/runtime";
import { resolveUserWorkspace, resolveWorkspace } from "@/utils/workspace";

const profileIdSchema = z.uuid();
const timestampSchema = z.number().int().nonnegative().safe();
const nullableTimestampSchema = timestampSchema.nullable();

export const voiceCloneWriteSchema = z.strictObject({
  id: profileIdSchema,
  ownerId: z.uuid(),
  directory: z.string().min(1).max(4096),
  name: z.string().trim().min(1).max(128),
  provider: z.literal("volcengine"),
  speakerId: z.string().trim().min(1).max(256),
  modelRouteId: z.string().trim().min(1).max(128),
  authorizationSource: z.string().trim().min(1).max(2048),
  sampleReference: z.string().trim().min(1).max(2048),
  authorizedAt: timestampSchema,
  readyAt: nullableTimestampSchema,
  revokedAt: nullableTimestampSchema,
  expectedRevision: z.number().int().min(0),
});

export const voiceCloneListSchema = z.strictObject({ directory: z.string().min(1).max(4096) });
export const voiceCloneSynthesisSchema = z.strictObject({
  directory: z.string().min(1).max(4096),
  profileId: profileIdSchema,
  segments: z.array(z.string().trim().min(1).max(5000)).min(1).max(100),
});

let database: Promise<AdminDatabase | undefined> | undefined;

function accessDatabase() {
  database ??= openDatabase(dirname(conf.path), false);
  return database;
}

function workspaceHash(directory: string) {
  return createHash("sha256").update(directory).digest("hex");
}

function usable(profile: VoiceCloneProfileRecord) {
  return profile.authorizedAt > 0 && profile.readyAt !== null && profile.revokedAt === null;
}

async function requireDatabase() {
  const value = await accessDatabase();
  if (!value) throw Object.assign(new Error("多租户数据库尚未初始化"), { status: 503 });
  return value;
}

export async function writeProfile(req: Request, input: z.infer<typeof voiceCloneWriteSchema>) {
  await authorize(req);
  const directory = await resolveUserWorkspace(input.ownerId, input.directory);
  const db = await requireDatabase();
  if (!await db.getUserById(input.ownerId)) throw Object.assign(new Error("创作账号不存在"), { status: 404 });
  await db.initializeVoiceCloneProfiles();
  const written = await db.writeVoiceCloneProfile({
    id: input.id,
    ownerId: input.ownerId,
    workspaceHash: workspaceHash(directory),
    name: input.name,
    provider: input.provider,
    speakerId: input.speakerId,
    modelRouteId: input.modelRouteId,
    authorizationSource: input.authorizationSource,
    sampleReference: input.sampleReference,
    authorizedAt: input.authorizedAt,
    readyAt: input.readyAt,
    revokedAt: input.revokedAt,
  }, input.expectedRevision);
  if (!written) throw Object.assign(new Error("克隆音色档案已被其他请求修改"), { status: 409 });
  return { id: input.id, revision: input.expectedRevision + 1 };
}

export async function listProfiles(req: Request, directoryInput: string) {
  const actor = requestIdentity(req);
  if (!actor) throw Object.assign(new Error("请先登录创作账号"), { status: 401 });
  const directory = await resolveWorkspace(req, directoryInput);
  const db = await requireDatabase();
  return (await db.listVoiceCloneProfiles(actor.id, workspaceHash(directory))).filter(usable).map(profile => ({
    id: profile.id,
    name: profile.name,
    provider: profile.provider,
    revision: profile.revision,
  }));
}

async function requireProfile(req: Request, id: string, directoryInput: string) {
  const actor = requestIdentity(req);
  if (!actor) throw Object.assign(new Error("请先登录创作账号"), { status: 401 });
  const directory = await resolveWorkspace(req, directoryInput);
  const profile = await (await requireDatabase()).getVoiceCloneProfile(id);
  if (!profile) throw Object.assign(new Error("克隆音色档案不存在"), { status: 404 });
  if (profile.ownerId !== actor.id || profile.workspaceHash !== workspaceHash(directory)) {
    throw Object.assign(new Error("无权使用此克隆音色档案"), { status: 403 });
  }
  if (profile.revokedAt !== null) throw Object.assign(new Error("克隆音色授权已注销"), { status: 410 });
  if (profile.authorizedAt <= 0) throw Object.assign(new Error("克隆音色尚未确认授权"), { status: 403 });
  if (profile.readyAt === null) throw Object.assign(new Error("克隆音色供应商尚未就绪"), { status: 409 });
  return profile;
}

const volcengineConfigSchema = z.object({
  apiKey: z.string().trim().min(1).max(16384),
  endpoint: z.url().max(2048).optional(),
});

function providerConfig(input: Record<string, unknown>) {
  const config = volcengineConfigSchema.parse(input);
  const url = new URL(config.endpoint ?? "https://openspeech.bytedance.com/api/v3/tts/unidirectional");
  const loopback = ["127.0.0.1", "localhost", "::1"].includes(url.hostname);
  if (!loopback && (url.protocol !== "https:" || url.hostname !== "openspeech.bytedance.com")) {
    throw Object.assign(new Error("火山语音合成地址无效"), { status: 503 });
  }
  return { apiKey: config.apiKey, endpoint: url.toString() };
}

function audioChunks(body: string) {
  const chunks: Buffer[] = [];
  for (const line of body.split("\n").map(value => value.trim()).filter(Boolean)) {
    let message: unknown;
    try { message = JSON.parse(line); }
    catch { throw Object.assign(new Error("火山语音合成响应格式无效"), { status: 502 }); }
    const result = z.object({ code: z.number().int().optional(), message: z.string().optional(), data: z.string().optional() }).passthrough().safeParse(message);
    if (!result.success) throw Object.assign(new Error("火山语音合成响应格式无效"), { status: 502 });
    const parsed = result.data;
    if (parsed.code !== undefined && parsed.code !== 0 && parsed.code !== 20000000) {
      throw Object.assign(new Error(parsed.message || "火山语音合成失败"), { status: 502 });
    }
    if (parsed.data) chunks.push(Buffer.from(parsed.data, "base64"));
  }
  if (chunks.length === 0) throw Object.assign(new Error("火山语音合成未返回音频"), { status: 502 });
  return Buffer.concat(chunks);
}

export async function synthesize(req: Request, input: z.infer<typeof voiceCloneSynthesisSchema>, signal: AbortSignal) {
  const profile = await requireProfile(req, input.profileId, input.directory);
  const actor = requestIdentity(req)!;
  const execution = await modelGateway.resolve("audio", "multiTenant", profile.modelRouteId, undefined, {}, { actor });
  if (execution.route.target !== "backend" || execution.route.providerId !== profile.provider
    || execution.route.upstreamModelId !== "seed-tts-2.0-standard") {
    throw Object.assign(new Error("克隆音色模型路由无效"), { status: 409 });
  }
  const requestId = randomUUID();
  let submitted = false;
  return (await modelGateway.run({
    execution,
    context: { actor, requestId, payload: {}, scope: input.directory },
    async execute() {
      const config = providerConfig(execution.upstream.config);
      signal.throwIfAborted();
      submitted = true;
      const response = await fetch(config.endpoint, {
        method: "POST",
        signal,
        headers: {
          "Content-Type": "application/json",
          "X-Api-Key": config.apiKey,
          "X-Api-Resource-Id": "seed-icl-2.0",
          "X-Api-Request-Id": requestId,
        },
        body: JSON.stringify({
          req_params: {
            text: input.segments.join("\n"),
            model: "seed-tts-2.0-standard",
            speaker: profile.speakerId,
            audio_params: { format: "wav", sample_rate: 24000 },
          },
        }),
      });
      const body = await response.text();
      if (!response.ok) throw Object.assign(new Error("火山语音合成请求失败"), { status: 502 });
      return { value: audioChunks(body), outcome: { kind: "usage" as const, usage: { requests: 1 } } };
    },
    failure: () => submitted ? { kind: "unknown" } : { kind: "notSubmitted" },
  })).value;
}
