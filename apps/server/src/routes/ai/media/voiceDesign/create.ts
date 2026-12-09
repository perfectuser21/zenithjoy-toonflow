import { Router } from "express";
import { z } from "zod";
import { success } from "@/lib/responseFormat";
import u from "@/utils";

const inputSchema = z.strictObject({
  directory: z.string().min(1).max(4096),
  providerId: z.string().min(1).max(128),
  modelId: z.enum(["qwen-audio-3.1-tts-plus", "qwen-audio-3.1-tts-flash"]),
  description: z.string().trim().min(1).max(500),
  previewText: z.string().trim().min(15).max(200),
});

export default Router().post("/", async (req, res) => {
  const input = inputSchema.parse(req.body);
  await u.workspace.resolveWorkspace(req, input.directory);
  let configuration: unknown;
  let targetModel: string = input.modelId;
  if (u.multiTenant.modelGateway.enabled()) {
    const actor = u.multiTenant.requestIdentity(req);
    if (!actor) throw Object.assign(new Error("请先登录 Toonflow"), { status: 401 });
    const execution = await u.multiTenant.modelGateway.resolve("audio", input.providerId, input.modelId, undefined,
      { modelId: input.modelId, description: input.description }, { actor: { id: actor.id, role: actor.role } });
    if (execution.route.target !== "backend" || execution.route.providerId !== "aliyun"
      || !["qwen-audio-3.1-tts-plus", "qwen-audio-3.1-tts-flash"].includes(execution.route.upstreamModelId)) {
      throw Object.assign(new Error("当前账号未开通阿里云音色设计模型"), { status: 403 });
    }
    configuration = execution.upstream.config;
    targetModel = execution.route.upstreamModelId;
  } else {
    if (input.providerId !== "aliyun") throw Object.assign(new Error("所选模型不支持音色设计"), { status: 400 });
    const settings = u.conf.get("settings", {});
    const configurations = settings && typeof settings === "object" && "mediaProviderConfigs" in settings
      ? settings.mediaProviderConfigs : undefined;
    configuration = configurations && typeof configurations === "object" && "aliyun" in configurations
      ? configurations.aliyun : undefined;
  }
  if (!configuration || typeof configuration !== "object") throw Object.assign(new Error("请先配置阿里云百炼供应商"), { status: 503 });
  const apiKey = "apiKey" in configuration && typeof configuration.apiKey === "string" ? configuration.apiKey.trim() : "";
  const baseUrl = "baseUrl" in configuration && typeof configuration.baseUrl === "string" ? configuration.baseUrl.trim().replace(/\/$/, "") : "";
  if (!apiKey || !baseUrl) throw Object.assign(new Error("阿里云百炼供应商配置不完整"), { status: 503 });
  const url = new URL(`${baseUrl}/api/v1/services/audio/tts/customization`);
  if (url.protocol !== "https:" || url.username || url.password
    || !/^[a-z0-9-]+\.(cn-beijing|ap-southeast-1)\.maas\.aliyuncs\.com$/.test(url.hostname)) {
    throw Object.assign(new Error("音色设计需要阿里云百炼北京或新加坡业务空间专属域名"), { status: 400 });
  }
  const signal = AbortSignal.timeout(5 * 60 * 1000);
  const request = (body: object) => fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify(body), signal,
  });
  const response = await request({ model: "voice-enrollment", input: { action: "create_voice", target_model: targetModel,
    voice_prompt: input.description, preview_text: input.previewText, prefix: "toonflow", language_hints: ["zh"] },
  parameters: { sample_rate: 24000, response_format: "wav" } });
  const payload: unknown = await response.json().catch(() => null);
  const output = payload && typeof payload === "object" && "output" in payload && payload.output && typeof payload.output === "object" ? payload.output : undefined;
  const voiceId = output && "voice_id" in output && typeof output.voice_id === "string" ? output.voice_id : "";
  if (!response.ok || !voiceId) throw Object.assign(new Error(`阿里云音色设计失败（HTTP ${response.status}）`), { status: response.status || 502 });
  while (true) {
    await new Promise(resolve => setTimeout(resolve, 2000));
    const statusResponse = await request({ model: "voice-enrollment", input: { action: "query_voice", voice_id: voiceId } });
    const statusPayload: unknown = await statusResponse.json().catch(() => null);
    const statusOutput = statusPayload && typeof statusPayload === "object" && "output" in statusPayload
      && statusPayload.output && typeof statusPayload.output === "object" ? statusPayload.output : undefined;
    const status = statusOutput && "status" in statusOutput ? statusOutput.status : undefined;
    if (!statusResponse.ok) throw Object.assign(new Error(`查询阿里云音色状态失败（HTTP ${statusResponse.status}）`), { status: statusResponse.status });
    if (status === "OK") break;
    if (status === "UNDEPLOYED") throw Object.assign(new Error("阿里云未通过此音色描述，请调整后重试"), { status: 422 });
    if (status !== "DEPLOYING") throw Object.assign(new Error("阿里云返回了未知的音色状态"), { status: 502 });
  }
  res.set("Cache-Control", "no-store").json(success({ voiceId }));
});
