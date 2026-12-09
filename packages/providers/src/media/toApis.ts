/// <reference path="../../types.d.ts" />

const rules = [
  { type: "input", field: "apiKey", title: "ToAPIs API Key", value: "" as string, props: { type: "password", showPassword: true } },
] as const;

export const toApisProviderId = "toApis";
export const toApisModelId = "seedance-2";
const apiOrigin = "https://api.toapis.cn";
const pollingInterval = 10_000;
const taskLifetime = 30 * 60_000;
const ratios = ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16", "adaptive"] as const;
const resolutions = ["480p", "720p", "1080p", "4k"] as const;

type Context = ProviderContext<ProviderConfig<typeof rules>>;
type RoleInput<Role extends string> = { url: string; role: Role };
type RequestMode =
  | { kind: "text" }
  | { kind: "frame"; imageWithRoles: [RoleInput<"first_frame">] | [RoleInput<"first_frame">, RoleInput<"last_frame">] }
  | { kind: "reference"; imageWithRoles: RoleInput<"reference_image">[]; videoWithRoles: RoleInput<"reference_video">[]; audioWithRoles: RoleInput<"reference_audio">[] };

function failed(message: string, status = 400): never {
  throw Object.assign(new Error(message), { code: "MEDIA_TASK_FAILED", status });
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? Object.fromEntries(Object.entries(value)) : {};
}

function authorizedKey(context: Context) {
  const apiKey = typeof context.config.apiKey === "string" && context.config.apiKey.trim();
  if (!apiKey) failed("请填写 ToAPIs API Key");
  return apiKey;
}

function safeHttpsUrl(value: unknown, description: string) {
  const url = typeof value === "string" ? URL.parse(value) : null;
  if (!url || url.protocol !== "https:" || url.username || url.password || url.hash || !url.hostname) {
    failed(`${description}必须是无凭据的 HTTPS 地址`);
  }
  return url.href;
}

function mediaUrl(input: MediaInput, description: string) {
  if (input.type !== "url") failed(`${description}暂仅支持已授权的短期 HTTPS 地址`);
  return safeHttpsUrl(input.url, description);
}

function requestMode(request: VideoRequest): RequestMode {
  const images = request.images ?? [];
  const videos = request.videos ?? [];
  const audios = request.audios ?? [];
  const hasFrames = !!request.firstFrame || !!request.lastFrame;
  const hasReferences = images.length > 0 || videos.length > 0 || audios.length > 0;
  if (request.mode !== undefined) {
    const matches = request.mode === "text" ? !hasFrames && !hasReferences
      : request.mode === "endFrameOptional" ? !!request.firstFrame && !hasReferences
      : request.mode === "startEndRequired" ? !!request.firstFrame && !!request.lastFrame && !hasReferences
      : Array.isArray(request.mode) ? hasReferences && !hasFrames : false;
    if (!matches) failed("ToAPIs Seedance 2 的生成模式与输入素材不一致");
  }
  if (hasFrames && hasReferences) failed("ToAPIs Seedance 2 的首尾帧与参考素材不能混用");
  if (request.lastFrame && !request.firstFrame) failed("ToAPIs Seedance 2 使用尾帧时必须同时提供首帧");
  if (hasFrames) {
    const first = { url: mediaUrl(request.firstFrame!, "首帧"), role: "first_frame" as const };
    if (!request.lastFrame) return { kind: "frame", imageWithRoles: [first] };
    return { kind: "frame", imageWithRoles: [first, { url: mediaUrl(request.lastFrame, "尾帧"), role: "last_frame" }] };
  }
  if (!hasReferences) return { kind: "text" };
  if (images.length > 9) failed("ToAPIs Seedance 2 最多支持 9 张参考图");
  if (videos.length > 3) failed("ToAPIs Seedance 2 最多支持 3 个参考视频");
  if (audios.length > 3) failed("ToAPIs Seedance 2 最多支持 3 段参考音频");
  if (audios.length && !images.length && !videos.length) failed("ToAPIs Seedance 2 的参考音频不能单独使用");
  return {
    kind: "reference",
    imageWithRoles: images.map(input => ({ url: mediaUrl(input, "参考图"), role: "reference_image" })),
    videoWithRoles: videos.map(input => ({ url: mediaUrl(input, "参考视频"), role: "reference_video" })),
    audioWithRoles: audios.map(input => ({ url: mediaUrl(input, "参考音频"), role: "reference_audio" })),
  };
}

function prompt(request: VideoRequest) {
  const text = request.prompt.trim();
  if (!text) failed("ToAPIs Seedance 2 的提示词不能为空");
  return text.replace(/\{\{ref (\d+)\}\}/g, (marker, number: string) => {
    const reference = request.referenceOrder?.[Number(number) - 1];
    if (!reference) failed(`ToAPIs Seedance 2 无法识别提示词中的素材引用 ${marker}`);
    if (reference.type === "firstFrame") return "首帧";
    if (reference.type === "lastFrame") return "尾帧";
    if (reference.type === "text") return `参考 ${number}`;
    const sameTypeBefore = request.referenceOrder!.slice(0, Number(number)).filter(item => item.type === reference.type).length;
    return `${reference.type === "image" ? "图片" : reference.type === "video" ? "视频" : "音频"}${sameTypeBefore}`;
  });
}

function requestBody(request: VideoRequest) {
  if (request.model !== toApisModelId) failed("ToAPIs 供应商仅支持 seedance-2");
  if (!Number.isInteger(request.duration) || request.duration! < 4 || request.duration! > 15) {
    failed("ToAPIs Seedance 2 的时长须为 4 到 15 秒的整数");
  }
  const aspectRatio = request.ratio ?? "adaptive";
  if (!ratios.some(value => value === aspectRatio)) failed("ToAPIs Seedance 2 的画面比例无效");
  const resolution = request.resolution?.toLowerCase() ?? "720p";
  if (!resolutions.some(value => value === resolution)) failed("ToAPIs Seedance 2 的分辨率须为 480p、720p、1080p 或 4k");
  const mode = requestMode(request);
  return {
    model: toApisModelId,
    prompt: prompt(request),
    duration: request.duration,
    aspect_ratio: aspectRatio,
    resolution,
    ...(request.generateAudio === undefined ? {} : { generate_audio: request.generateAudio }),
    ...(request.watermark === undefined ? {} : { watermark: request.watermark }),
    ...(mode.kind === "frame" ? { image_with_roles: mode.imageWithRoles } : {}),
    ...(mode.kind === "reference" ? {
      ...(mode.imageWithRoles.length ? { image_with_roles: mode.imageWithRoles } : {}),
      ...(mode.videoWithRoles.length ? { video_with_roles: mode.videoWithRoles } : {}),
      ...(mode.audioWithRoles.length ? { audio_with_roles: mode.audioWithRoles } : {}),
    } : {}),
  };
}

function validTaskId(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9][a-z0-9._-]{0,127}$/i.test(value);
}

function completedUrl(value: unknown) {
  const result = object(object(value).result);
  const item = object(Array.isArray(result.data) ? result.data[0] : undefined);
  for (const candidate of [item.url, item.fallback_url]) {
    try { return safeHttpsUrl(candidate, "ToAPIs Seedance 2 的视频结果"); } catch { /* 尝试供应商备用地址 */ }
  }
  failed("ToAPIs Seedance 2 完成任务没有返回安全的视频地址", 502);
}

async function waitForVideo(context: Context, apiKey: string, taskId: string, deadline: number): Promise<MediaAsset[]> {
  while (Date.now() < deadline) {
    context.signal?.throwIfAborted();
    const response = await context.tool.fetch(`${apiOrigin}/v1/videos/generations/${encodeURIComponent(taskId)}`, {
      headers: { Authorization: `Bearer ${apiKey}` }, redirect: "error",
      signal: AbortSignal.any([context.signal ?? new AbortController().signal, AbortSignal.timeout(45_000)]),
    });
    if (!response.ok) throw new Error(`查询 ToAPIs Seedance 2 任务失败 HTTP ${response.status}`);
    const result: unknown = await response.json();
    const task = object(result);
    if (task.id !== taskId) throw new Error("ToAPIs Seedance 2 返回的任务身份不匹配");
    if (task.status === "completed") {
      return [{ type: "url", mediaType: "video", mimeType: "video/mp4", url: completedUrl(result) }];
    }
    if (task.status === "failed") failed(context.tool.errorMessage(task.error) || "ToAPIs Seedance 2 视频生成失败", 422);
    if (task.status !== "queued" && task.status !== "in_progress") throw new Error("ToAPIs Seedance 2 返回了未知任务状态");
    await new Promise(resolve => setTimeout(resolve, pollingInterval));
  }
  throw new Error("ToAPIs Seedance 2 查询已到时限，可恢复原任务");
}

export default {
  id: toApisProviderId,
  label: "ToAPIs",
  version: "1.0.0",
  readme: "使用 ToAPIs API Key 接入 Seedance 2。素材仅接受已授权的短期 HTTPS 地址，不上传或保存本地素材。",
  rules,
  models: [{
    id: toApisModelId,
    label: "Seedance 2",
    type: "video",
    mode: ["text", "endFrameOptional", "startEndRequired", ["imageReference:9", "videoReference:3", "audioReference:3"]],
    audio: "optional",
    imageRatios: [...ratios],
    durationResolutionMap: [{ duration: [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15], resolution: [...resolutions] }],
  }],
  async generateVideo(request) {
    const apiKey = authorizedKey(this);
    const body = requestBody(request);
    if (!this.saveTaskData) failed("ToAPIs Seedance 2 需要支持持久化的媒体任务", 409);
    await this.saveTaskData({ kind: toApisProviderId, state: "submitting" });
    const response = await this.tool.fetch(`${apiOrigin}/v1/videos/generations`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.any([this.signal ?? new AbortController().signal, AbortSignal.timeout(45_000)]),
    });
    if (!response.ok) {
      const detail: unknown = await response.json().catch(() => undefined);
      const message = this.tool.errorMessage(detail) || `ToAPIs Seedance 2 提交失败 HTTP ${response.status}`;
      if (response.status >= 400 && response.status < 500 && ![408, 409, 425, 429].includes(response.status)) {
        failed(message, response.status);
      }
      throw new Error(`ToAPIs Seedance 2 提交结果未知：${message}`);
    }
    const taskId = object(await response.json()).id;
    if (!validTaskId(taskId)) throw new Error("ToAPIs Seedance 2 提交结果缺少有效任务 ID，请核对供应商任务");
    const deadline = Date.now() + taskLifetime;
    await this.saveTaskData({ kind: toApisProviderId, state: "accepted", taskId, deadline });
    return waitForVideo(this, apiKey, taskId, deadline);
  },
  async resumeTask(data) {
    if (data.kind === toApisProviderId && data.state === "submitting") {
      throw new Error("ToAPIs Seedance 2 提交结果未知，为避免重复计费不能重新提交，请先在供应商后台核对");
    }
    if (data.kind !== toApisProviderId || data.state !== "accepted" || !validTaskId(data.taskId)
      || typeof data.deadline !== "number" || !Number.isSafeInteger(data.deadline)) {
      throw new Error("ToAPIs Seedance 2 缺少已接单的任务 ID，请核对供应商任务");
    }
    return waitForVideo(this, authorizedKey(this), data.taskId, data.deadline);
  },
} satisfies ProviderDefinition<typeof rules>;
