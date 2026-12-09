import { createHash, randomUUID } from "node:crypto";
import type { Request } from "express";
import type { VoiceCloneEnrollment } from "@toonflow/multi-tenant-db";
import { z } from "zod";
import { modelGateway } from "@/utils/multiTenant/gateway";
import { requestIdentity } from "@/utils/multiTenant/runtime";
import { supportsCustomVoiceRoute } from "@/utils/multiTenant/modelAdapters";
import { requireVoiceCloneDatabase, voiceCloneWorkspaceHash } from "@/utils/voiceClone";
import { extractVoiceCloneSample } from "@/utils/voiceCloneSample";
import { resolveWorkspace } from "@/utils/workspace";

const directorySchema = z.string().min(1).max(4096);
const customQuery = { kind: z.literal("custom"), directory: directorySchema };
export const customVoiceStatusSchema = z.strictObject({ ...customQuery, requestId: z.uuid() });
export const customVoiceRevokeSchema = z.strictObject({ ...customQuery, id: z.uuid() });

const common = {
  directory: directorySchema,
  requestId: z.uuid(),
  modelRouteId: z.string().trim().min(1).max(128),
  name: z.string().trim().min(1).max(128),
};
const design = z.strictObject({
  ...common, kind: z.literal("design"),
  description: z.string().trim().min(1).max(500),
  previewText: z.string().trim().min(15).max(200),
});
const clone = z.strictObject({
  ...common, kind: z.literal("clone"),
  sourcePath: z.string().min(1).max(2048),
  sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
  start: z.number().nonnegative().max(86400).optional(),
  end: z.number().positive().max(86400).optional(),
  consent: z.literal("authorized-reference-audio-v1"),
});
export const customVoiceStartSchema = z.discriminatedUnion("kind", [design, clone]).refine(input => {
  if (input.kind === "design") return true;
  const { start, end } = input;
  return start === undefined && end === undefined
    || start !== undefined && end !== undefined && end - start >= 5 && end - start <= 25;
}, "授权录音片段须为 5 到 25 秒");

function fail(status: number, message: string): never {
  throw Object.assign(new Error(message), { status });
}

function hash(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function publicState(record?: VoiceCloneEnrollment) {
  return record ? { id: record.id, state: record.state } : { state: "unavailable" };
}

async function customContext(req: Request, directoryInput: string) {
  const actor = requestIdentity(req);
  if (!actor) fail(401, "请先登录创作账号");
  if (actor.role !== "user") fail(403, "请使用普通创作账号登记专属音色");
  const directory = await resolveWorkspace(req, directoryInput);
  const db = await requireVoiceCloneDatabase();
  await db.initializeVoiceCloneEnrollments();
  return { actor, directory, db, workspaceHash: voiceCloneWorkspaceHash(directory) };
}

function aliEndpoint(baseUrl: unknown) {
  let upstream: URL;
  try { upstream = new URL(typeof baseUrl === "string" ? baseUrl.trim() : ""); }
  catch { return fail(503, "阿里云专属音色服务地址未配置"); }
  const validHost = ["dashscope.aliyuncs.com", "dashscope-intl.aliyuncs.com"].includes(upstream.hostname)
    || /^[a-z0-9-]+\.(cn-beijing|ap-southeast-1)\.maas\.aliyuncs\.com$/.test(upstream.hostname);
  if (upstream.protocol !== "https:" || !validHost || upstream.port || !["/", "/api/v1", "/api/v1/"].includes(upstream.pathname) || upstream.search
    || upstream.hash || upstream.username || upstream.password) fail(503, "阿里云专属音色服务地址无效");
  return new URL("/api/v1/services/audio/tts/customization", upstream).href;
}

async function customExecution(actor: NonNullable<ReturnType<typeof requestIdentity>>, modelRouteId: string) {
  const execution = await modelGateway.resolve("audio", "multiTenant", modelRouteId, undefined, undefined, { actor });
  if (!supportsCustomVoiceRoute(execution.route)) fail(403, "请选择支持专属音色的阿里云配音模型");
  const { apiKey, baseUrl } = execution.upstream.config;
  if (typeof apiKey !== "string" || !apiKey.trim()) fail(503, "阿里云专属音色服务凭据未配置");
  return { execution, key: apiKey.trim(), endpoint: aliEndpoint(baseUrl), model: execution.route.upstreamModelId };
}

const vendorVoiceSchema = z.object({
  voice_id: z.string().min(1).max(256),
  target_model: z.string().optional(),
});
const vendorStatusSchema = z.object({
  voice_id: z.string().optional(),
  target_model: z.string().optional(),
  status: z.enum(["DEPLOYING", "OK", "UNDEPLOYED"]),
  gmt_modified: z.string().max(80).optional(),
});
const createResultSchema = z.object({ output: vendorVoiceSchema, usage: z.object({ count: z.literal(1) }).optional() });
const listResultSchema = z.object({ output: z.object({ voice_list: z.array(vendorVoiceSchema).max(10) }) });

async function vendorRequest(endpoint: string, key: string, input: Record<string, unknown>, timeout: number) {
  return fetch(endpoint, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(timeout),
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: "voice-enrollment", input }),
  });
}

type CustomReference = NonNullable<VoiceCloneEnrollment["reference"]["custom"]>;

function matchesVoice(voice: string, metadata: CustomReference) {
  const prefix = metadata.targetModel + (metadata.kind === "design" ? "-vd-" : "-") + metadata.prefix + "-";
  return voice.startsWith(prefix) && /^[a-zA-Z0-9_.-]{1,256}$/.test(voice) && voice.length > prefix.length;
}

function checkConfiguration(record: VoiceCloneEnrollment, configuration: Awaited<ReturnType<typeof customExecution>>) {
  const metadata = record.reference.custom;
  if (!metadata || record.reference.modelRouteId !== configuration.execution.route.id
    || metadata.endpoint !== configuration.endpoint || metadata.targetModel !== configuration.model
    || record.reference.apiKeyHash !== hash(configuration.key)) {
    fail(409, "专属音色登记和当前供应商配置不一致");
  }
  return metadata;
}

async function queryVendorVoice(endpoint: string, key: string, speakerId: string, metadata: CustomReference) {
  const response = await vendorRequest(endpoint, key, { action: "query_voice", voice_id: speakerId }, 12_000);
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    fail(502, "暂时无法查询专属音色，请稍后重试");
  }
  const { output } = z.object({ output: vendorStatusSchema }).parse(await response.json());
  if ((output.voice_id && output.voice_id !== speakerId) || (output.target_model && output.target_model !== metadata.targetModel)) {
    fail(502, "供应商返回的专属音色与登记不一致");
  }
  return output;
}

function customScope(workspace: { actor: { id: string }; workspaceHash: string }, requestId: string) {
  return {
    ownerId: workspace.actor.id, workspaceHash: workspace.workspaceHash,
    sourceSha256: hash(JSON.stringify(["custom-voice", requestId])),
  };
}

export async function startCustomVoice(req: Request, input: z.infer<typeof customVoiceStartSchema>) {
  const { actor, directory, db, workspaceHash } = await customContext(req, input.directory);
  const config = await customExecution(actor, input.modelRouteId);
  const scope = customScope({ actor, workspaceHash }, input.requestId);
  const payloadHash = hash(JSON.stringify(input.kind === "design"
    ? [input.kind, input.name, input.description, input.previewText]
    : [input.kind, input.name, input.sourcePath, input.sourceSha256, input.start, input.end, input.consent]));
  let record = await db.getVoiceCloneEnrollment(scope);
  if (!record) {
    const id = randomUUID();
    await db.initializeVoiceCloneProfiles();
    await db.createVoiceCloneEnrollment({ ...scope, id, slotKey: hash(JSON.stringify(["custom-voice", id])), reference: {
      apiKeyHash: hash(config.key), speakerId: `pending:${id}`, modelRouteId: config.execution.route.id,
      name: input.name, authorizationSource: input.kind === "design" ? "voice-design-text-v1" : input.consent,
      sampleReference: input.kind === "clone" ? input.sourcePath : "", authorizedAt: Date.now(),
      custom: { kind: input.kind, targetModel: config.model, endpoint: config.endpoint, prefix: hash(id).slice(0, 10), payloadHash },
    } });
    record = await db.getVoiceCloneEnrollment(scope);
  }
  if (!record || checkConfiguration(record, config).payloadHash !== payloadHash) fail(409, "专属音色请求已绑定另一份登记");
  if (record.state !== "reserved") return publicState(record);
  const current = record;
  const metadata = checkConfiguration(current, config);
  const vendorInput = input.kind === "design"
    ? { voice_prompt: input.description, preview_text: input.previewText }
    : { audio: "data:audio/wav;base64," + (await extractVoiceCloneSample(directory, input.sourcePath, input.sourceSha256, {
      allowAudio: true,
      range: input.start === undefined || input.end === undefined ? undefined : { start: input.start, end: input.end },
    })).toString("base64") };
  const submittedAt = Date.now();
  if (!await db.transitionVoiceCloneEnrollment(current, { from: "reserved", to: "submitting", submittedAt, remainingBefore: 0 })) {
    return publicState(await db.getVoiceCloneEnrollment(scope));
  }

  const submitting = { ...current, state: "submitting" as const, submittedAt, revision: current.revision + 1 };
  let submissionAttempted = false;
  try {
    const result = await modelGateway.run({
      execution: config.execution,
      context: { actor, requestId: current.id, scope: workspaceHash, payload: { voiceEnrollment: payloadHash } },
      execute: async () => {
        submissionAttempted = true;
        const response = await vendorRequest(config.endpoint, config.key, {
          action: "create_voice", target_model: config.model, prefix: metadata.prefix, ...vendorInput,
        }, 60_000);
        if (!response.ok) {
          await response.body?.cancel().catch(() => {});
          if ([400, 401, 403, 404, 422, 429].includes(response.status)) {
            return { value: "rejected", outcome: { kind: "rejected", delivered: false } as const };
          }
          return { value: "unconfirmed", outcome: { kind: "unknown" } as const };
        }
        const parsed = createResultSchema.safeParse(await response.json());
        if (!parsed.success || !matchesVoice(parsed.data.output.voice_id, metadata)
          || (parsed.data.output.target_model && parsed.data.output.target_model !== config.model)) {
          return { value: "unconfirmed", outcome: { kind: "unknown" } as const };
        }
        await db.transitionVoiceCloneEnrollment(submitting, {
          from: "submitting", to: "submitting", speakerId: parsed.data.output.voice_id,
        });
        return { value: "accepted", outcome: parsed.data.usage
          ? { kind: "usage", usage: { requests: parsed.data.usage.count } } as const : { kind: "unknown" } as const };
      },
      failure: () => submissionAttempted ? { kind: "unknown" } : { kind: "notSubmitted" },
    });
    if (result.value === "rejected") {
      await db.transitionVoiceCloneEnrollment(submitting, { from: "submitting", to: "failed" });
    }
  } catch (cause) {
    // ACT: Once submission was attempted the provider may have created the voice even if its response was lost.
    if (!submissionAttempted) {
      await db.transitionVoiceCloneEnrollment(submitting, { from: "submitting", to: "failed" });
      throw cause;
    }
    console.warn(JSON.stringify({ event: "customVoiceEnrollmentUnconfirmed", enrollmentId: current.id }));
  }
  return publicState(await db.getVoiceCloneEnrollment(scope));
}

export async function customVoiceStatus(req: Request, input: z.infer<typeof customVoiceStatusSchema>) {
  const context = await customContext(req, input.directory);
  const { actor, db } = context;
  const scope = customScope(context, input.requestId);
  let record = await db.getVoiceCloneEnrollment(scope);
  if (!record?.reference.custom) return publicState();
  if (record.state !== "submitting") return publicState(record);
  const config = await customExecution(actor, record.reference.modelRouteId);
  const metadata = checkConfiguration(record, config);
  if (!matchesVoice(record.reference.speakerId, metadata)) {
    const response = await vendorRequest(config.endpoint, config.key, {
      action: "list_voice", prefix: metadata.prefix, page_index: 0, page_size: 10,
    }, 12_000);
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      fail(502, "暂时无法确认专属音色登记，请稍后重试");
    }
    const { output } = listResultSchema.parse(await response.json());
    const matches = output.voice_list.filter(item => matchesVoice(item.voice_id, metadata)
      && (!item.target_model || item.target_model === config.model));
    if (matches.length !== 1) return publicState(record);
    await db.transitionVoiceCloneEnrollment(record, { from: "submitting", to: "submitting", speakerId: matches[0].voice_id });
    record = await db.getVoiceCloneEnrollment(scope);
  }
  if (!record || record.state !== "submitting" || !matchesVoice(record.reference.speakerId, metadata)) return publicState(record);
  const vendor = await queryVendorVoice(config.endpoint, config.key, record.reference.speakerId, metadata);
  const billing = await modelGateway.finalize(record.id, actor.id, { kind: "usage", usage: { requests: 1 } });
  if (billing?.status !== "settled") fail(409, "专属音色登记尚未完成计费结算");
  if (vendor.status === "OK") {
    await db.transitionVoiceCloneEnrollment(record, {
      from: "submitting", to: "ready", at: Date.now(), vendorCreatedAt: Date.now(), vendorRevision: vendor.gmt_modified,
    });
  } else if (vendor.status === "UNDEPLOYED") {
    await db.transitionVoiceCloneEnrollment(record, { from: "submitting", to: "failed" });
  }
  return publicState(await db.getVoiceCloneEnrollment(scope));
}

export async function revokeCustomVoice(req: Request, input: z.infer<typeof customVoiceRevokeSchema>) {
  const { actor, db, workspaceHash } = await customContext(req, input.directory);
  let record = await db.getVoiceCloneEnrollmentById(input.id);
  while (record?.ownerId === actor.id && record.workspaceHash === workspaceHash && record.reference.custom) {
    if (record.state === "revoked") return publicState(record);
    if (record.state === "submitting") fail(409, "请等待登记和计费状态确认后再撤销");
    if (await db.transitionVoiceCloneEnrollment(record, { from: record.state, to: "revoked", at: Date.now() })) {
      return publicState({ ...record, state: "revoked" });
    }
    record = await db.getVoiceCloneEnrollmentById(input.id);
  }
  return fail(404, "此工作区没有对应的专属音色");
}

export async function verifyCustomVoiceBeforeSynthesis(record: VoiceCloneEnrollment, key: unknown, baseUrl: unknown) {
  const metadata = record.reference.custom;
  if (!metadata || record.state !== "ready" || typeof key !== "string" || hash(key.trim()) !== record.reference.apiKeyHash
    || aliEndpoint(baseUrl) !== metadata.endpoint || !matchesVoice(record.reference.speakerId, metadata)) {
    fail(409, "专属音色登记与当前配音配置不匹配");
  }
  const vendor = await queryVendorVoice(metadata.endpoint, key.trim(), record.reference.speakerId, metadata);
  if (vendor.status !== "OK" || (metadata.vendorRevision && vendor.gmt_modified !== metadata.vendorRevision)) {
    fail(409, "供应商的专属音色已变化，请重新登记");
  }
}
