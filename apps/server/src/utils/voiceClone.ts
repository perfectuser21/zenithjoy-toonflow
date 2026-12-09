import { createHash } from "node:crypto";
import { dirname } from "node:path";
import type { Request } from "express";
import { normalizeVoiceCloneSpeaker, openDatabase, type AdminDatabase, type VoiceCloneEnrollment, type VoiceCloneProfileRecord } from "@toonflow/multi-tenant-db";
import type { ModelRoute } from "@toonflow/multi-tenant-models/config";
import { z } from "zod";
import conf from "@/utils/conf";
import { authorize } from "@/utils/multiTenant";
import { modelGateway } from "@/utils/multiTenant/gateway";
import { supportsCustomVoiceRoute } from "@/utils/multiTenant/modelAdapters";
import { requestIdentity } from "@/utils/multiTenant/runtime";
import { resolveUserWorkspace, resolveWorkspace } from "@/utils/workspace";

const profileIdSchema = z.uuid();
const timestampSchema = z.number().int().nonnegative().safe();
const nullableTimestampSchema = timestampSchema.nullable();

export function isAuthorizedVoiceCloneRoute(route: Pick<ModelRoute, "type" | "providerId" | "upstreamModelId">) {
  return route.type === "audio" && route.providerId === "volcengine" && route.upstreamModelId === "seed-tts-2.0-standard";
}

function customProfile(record: VoiceCloneEnrollment) {
  const { name, speakerId, modelRouteId } = record.reference;
  return { id: record.id, name, speakerId, modelRouteId, provider: "aliyunTts" as const, revision: record.revision, enrollment: record };
}

const digestSchema = z.string().regex(/^[a-f0-9]{64}$/);
const bindingSchema = z.strictObject({
  ownerId: z.uuid(),
  workspaceHash: digestSchema,
  accountId: z.string().trim().min(1).max(128),
  apiKeyHash: digestSchema,
  speakerId: z.string().regex(/^S_[A-Za-z0-9_-]{1,120}$/),
  modelRouteId: z.string().trim().min(1).max(128),
});
export function configuredEnrollmentSlots() {
  const value = process.env.TOONFLOW_REFERENCE_VOICE_SLOTS;
  if (!value) return [];
  try {
    return z.array(bindingSchema).max(100).parse(JSON.parse(value));
  } catch {
    throw Object.assign(new Error("参考音色配额配置无效，请联系工作区管理员"), { status: 503 });
  }
}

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
  taskId: z.uuid(),
  resultFormat: z.literal("asset").optional(),
  segments: z.array(z.string().trim().min(1).max(5000)).min(1).max(100),
});

let database: Promise<AdminDatabase | undefined> | undefined;

function accessDatabase() {
  database ??= openDatabase(dirname(conf.path), false);
  return database;
}

export function voiceCloneWorkspaceHash(directory: string) {
  return createHash("sha256").update(directory).digest("hex");
}

function usable(profile: VoiceCloneProfileRecord) {
  return profile.authorizedAt > 0 && profile.readyAt !== null && profile.revokedAt === null;
}

export async function requireVoiceCloneDatabase() {
  const value = await accessDatabase();
  if (!value) throw Object.assign(new Error("多租户数据库尚未初始化"), { status: 503 });
  return value;
}

export async function writeProfile(req: Request, input: z.infer<typeof voiceCloneWriteSchema>) {
  await authorize(req);
  const directory = await resolveUserWorkspace(input.ownerId, input.directory);
  const db = await requireVoiceCloneDatabase();
  if (configuredEnrollmentSlots().some(slot => normalizeVoiceCloneSpeaker(slot.speakerId) === normalizeVoiceCloneSpeaker(input.speakerId))) {
    throw Object.assign(new Error("参考视频音色需通过登记或撤销操作更新"), { status: 409 });
  }
  if (!await db.getUserById(input.ownerId)) throw Object.assign(new Error("创作账号不存在"), { status: 404 });
  const written = await db.writeVoiceCloneProfile({
    id: input.id,
    ownerId: input.ownerId,
    workspaceHash: voiceCloneWorkspaceHash(directory),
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
  const db = await requireVoiceCloneDatabase();
  const workspaceHash = voiceCloneWorkspaceHash(directory);
  const [volcengine, enrollments] = await Promise.all([
    db.listVoiceCloneProfiles(actor.id, workspaceHash),
    db.listReadyVoiceCloneEnrollments(actor.id, workspaceHash),
  ]);
  const legacy = await Promise.all(volcengine.filter(usable).map(async profile => {
    if (await db.hasVoiceCloneEnrollmentForSpeaker(profile.speakerId, profile.id)) return [];
    const { id, name, provider, revision } = profile;
    return [{ id, name, provider, revision }];
  }));
  const custom = enrollments.filter(record => record.reference.custom && record.reference.authorizedAt > 0)
    .map(customProfile).map(({ id, name, provider, revision }) => ({ id, name, provider, revision }));
  return [...legacy.flat(), ...custom];
}

export async function requireAuthorizedProfile(ownerId: string, id: string, directory: string) {
  const db = await requireVoiceCloneDatabase();
  const profile = await db.getVoiceCloneProfile(id);
  if (!profile) {
    const record = await db.getVoiceCloneEnrollmentById(id);
    if (!record?.reference.custom) throw Object.assign(new Error("专属音色档案不存在"), { status: 404 });
    if (record.ownerId !== ownerId || record.workspaceHash !== voiceCloneWorkspaceHash(directory)) {
      throw Object.assign(new Error("无权使用此专属音色档案"), { status: 403 });
    }
    if (record.state === "revoked") throw Object.assign(new Error("专属音色的授权已撤销"), { status: 410 });
    if (record.state !== "ready" || record.reference.authorizedAt <= 0) {
      throw Object.assign(new Error("专属音色尚未就绪"), { status: 409 });
    }
    return customProfile(record);
  }
  if (profile.ownerId !== ownerId || profile.workspaceHash !== voiceCloneWorkspaceHash(directory)) {
    throw Object.assign(new Error("无权使用此克隆音色档案"), { status: 403 });
  }
  if (profile.revokedAt !== null) throw Object.assign(new Error("克隆音色授权已注销"), { status: 410 });
  if (profile.authorizedAt <= 0) throw Object.assign(new Error("克隆音色尚未确认授权"), { status: 403 });
  if (profile.readyAt === null) throw Object.assign(new Error("克隆音色供应商尚未就绪"), { status: 409 });
  if (await db.hasVoiceCloneEnrollmentForSpeaker(profile.speakerId, profile.id)) {
    throw Object.assign(new Error("此供应商音色保留给原登记档案"), { status: 403 });
  }
  return profile;
}

async function requireProfile(req: Request, id: string, directoryInput: string) {
  const actor = requestIdentity(req);
  if (!actor) throw Object.assign(new Error("请先登录创作账号"), { status: 401 });
  return requireAuthorizedProfile(actor.id, id, await resolveWorkspace(req, directoryInput));
}

export async function synthesisRequest(req: Request, input: z.infer<typeof voiceCloneSynthesisSchema>) {
  const profile = await requireProfile(req, input.profileId, input.directory);
  const actor = requestIdentity(req)!;
  const execution = await modelGateway.resolve("audio", "multiTenant", profile.modelRouteId, undefined, {}, { actor });
  const compatibleRoute = "enrollment" in profile
    ? supportsCustomVoiceRoute(execution.route)
      && execution.route.upstreamModelId === profile.enrollment.reference.custom?.targetModel
    : isAuthorizedVoiceCloneRoute(execution.route);
  if (execution.route.target !== "backend" || execution.route.providerId !== profile.provider || !compatibleRoute) {
    throw Object.assign(new Error("克隆音色模型路由无效"), { status: 409 });
  }
  return {
    providerId: "multiTenant",
    modelId: profile.modelRouteId,
    prompt: input.segments.join("\n"),
    format: "wav",
    sampleRate: 24000,
    authorizedVoiceClone: { profileId: profile.id, speakerId: profile.speakerId },
  };
}
