/// <reference path="../../types.d.ts" />

const rules = [
  { type: "input", field: "apiKey", title: "ToAPIs API Key", value: "" as string, props: { type: "password", showPassword: true } },
  { type: "input", field: "baseUrl", title: "ToAPIs 站点", value: "https://api.toapis.cn" as string },
] as const;

export const toApisProviderId = "toApis";
export const toApisModelId = "seedance-2";
export const toApisModelsUrl = "https://api.toapis.cn/v1/models?type=all";
const defaultOrigin = "https://api.toapis.cn";
const apiOrigins = [defaultOrigin, "https://api.toapis.com", "https://toapis.cn", "https://toapis.com"];
const pollingInterval = 10_000;
const taskLifetime = 30 * 60_000;
const ratios = ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16", "adaptive"] as const;
const resolutions = ["480p", "720p", "1080p", "4k"] as const;
const imageModels = new Set(["minimax-h3-image", "gpt-image-2.6-flare", "gpt-image-2.6-sunburst"]);
const ttsModelId = "doubao-seed-tts-3-0";
const voiceCloneModelId = "doubao-seed-tts-3-0-voice-clone";
const audioModelId = "doubao-seed-audio-1-5";
const musicModelId = "suno";
const minimaxModels = new Set(["MiniMax-H3", "MiniMax-H3-Highspeed", "MiniMax-H3-Lite", "MiniMax-H3-Max"]);
const wanModels = new Set(["wan3.0-video", "wan3.0-video-prime"]);
const seedanceModels = new Set(["seedance-2", "seedance-2-5", "seedance-2-5-flash", "seedance-2-ext", "seedance-2-fast", "seedance-2-mini"]);
const videoModels = new Set([...seedanceModels, ...minimaxModels, "happyhorse-1.1", ...wanModels]);

export function parseToApisModels(value: unknown): ProviderModel[] {
  const data = Array.isArray(object(value).data) ? object(value).data as unknown[] : [];
  return data.flatMap(item => {
    const model = object(item);
    const id = typeof model.id === "string" ? model.id.trim() : "";
    const known = imageModels.has(id) ? "image" : videoModels.has(id) ? "video"
      : [ttsModelId, voiceCloneModelId, audioModelId, musicModelId].includes(id) ? "audio" : undefined;
    if (!id || !known) return [];
    const existing = builtInModels.find(entry => entry.id === id);
    return [{ ...existing, id, label: existing?.label ?? id, type: known } satisfies ProviderModel];
  });
}

type Context = ProviderContext<ProviderConfig<typeof rules>>;
type RoleInput<Role extends string> = { input: MediaInput; role: Role };
type MediaKind = "image" | "video" | "audio";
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

function authorizedOrigin(context: Context) {
  const value = typeof context.config.baseUrl === "string" ? context.config.baseUrl.trim().replace(/\/$/, "") : "";
  const origin = value || defaultOrigin;
  if (!apiOrigins.includes(origin)) failed("ToAPIs 站点须为官方 HTTPS 地址");
  return origin;
}

function accountHash(value: string) {
  let first = 0x811c9dc5;
  let second = 0x9e3779b9;
  for (const character of value) {
    first = Math.imul(first ^ character.charCodeAt(0), 0x01000193);
    second = Math.imul(second ^ character.charCodeAt(0), 0x85ebca6b);
  }
  return `${(first >>> 0).toString(16).padStart(8, "0")}${(second >>> 0).toString(16).padStart(8, "0")}`;
}

function safeHttpsUrl(value: unknown, description: string) {
  const url = typeof value === "string" ? URL.parse(value) : null;
  if (!url || url.protocol !== "https:" || url.username || url.password || url.hash || !url.hostname) {
    failed(`${description}必须是无凭据的 HTTPS 地址`);
  }
  return url.href;
}

const uploadSpecs = {
  image: { path: "images", maxBytes: 30_000_000, extensions: { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" } },
  video: { path: "videos", maxBytes: 50_000_000, extensions: { "video/mp4": "mp4", "video/quicktime": "mov" } },
  audio: { path: "audios", maxBytes: 15_000_000, extensions: { "audio/mpeg": "mp3", "audio/mp3": "mp3", "audio/wav": "wav", "audio/x-wav": "wav" } },
} satisfies Record<MediaKind, { path: string; maxBytes: number; extensions: Record<string, string> }>;

function uploadAsset(input: MediaInput, kind: MediaKind) {
  if (input.type === "url") return { url: safeHttpsUrl(input.url, "ToAPIs 参考素材") };
  const spec = uploadSpecs[kind];
  const extensions: Record<string, string> = spec.extensions;
  const extension = extensions[input.mimeType];
  if (!extension) failed("ToAPIs Seedance 2 不支持此参考素材格式");
  if (input.type === "base64" && (input.data.length > Math.ceil(spec.maxBytes / 3) * 4
    || input.data.length % 4 !== 0 || !/^[a-z0-9+/]+={0,2}$/i.test(input.data))) {
    failed("ToAPIs Seedance 2 参考素材为空、格式无效或超过大小限制");
  }
  const bytes = input.type === "base64" ? Buffer.from(input.data, "base64") : Buffer.from(input.data);
  if (!bytes.length || bytes.length > spec.maxBytes) failed("ToAPIs Seedance 2 参考素材为空或超过大小限制");
  return { spec, file: new Blob([bytes], { type: input.mimeType }), name: `reference.${extension}` };
}

async function uploadRoleInputs<Role extends string>(context: Context, apiOrigin: string, apiKey: string, values: RoleInput<Role>[], kind: MediaKind) {
  const assets: { role: Role; url: string }[] = [];
  for (const { input, role } of values) {
    context.signal?.throwIfAborted();
    const prepared = uploadAsset(input, kind);
    if ("url" in prepared && prepared.url) {
      assets.push({ role, url: prepared.url });
      continue;
    }
    if (!prepared.file) failed("ToAPIs 参考素材不可用");
    const body = new FormData();
    body.set("file", prepared.file, prepared.name);
    const response = await context.tool.fetch(`${apiOrigin}/v1/uploads/${prepared.spec.path}`, {
      method: "POST", headers: { Authorization: `Bearer ${apiKey}` }, body, redirect: "error",
      signal: AbortSignal.any([context.signal ?? new AbortController().signal, AbortSignal.timeout(90_000)]),
    });
    const result = object(await response.json().catch(() => undefined));
    if (!response.ok || result.success !== true) {
      failed(`ToAPIs 参考素材上传失败 HTTP ${response.status}`, response.ok ? 502 : response.status);
    }
    assets.push({ role, url: safeHttpsUrl(object(result.data).url, "ToAPIs 上传结果") });
  }
  return assets;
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
    const first = { input: request.firstFrame!, role: "first_frame" as const };
    if (!request.lastFrame) return { kind: "frame", imageWithRoles: [first] };
    return { kind: "frame", imageWithRoles: [first, { input: request.lastFrame, role: "last_frame" }] };
  }
  if (!hasReferences) return { kind: "text" };
  const limits = wanModels.has(request.model) ? { image: 10, video: 5, audio: 5 }
    : request.model === "happyhorse-1.1" ? { image: 9, video: 1, audio: 0 }
      : { image: 9, video: 3, audio: 3 };
  if (images.length > limits.image) failed(`ToAPIs 所选模型最多支持 ${limits.image} 张参考图`);
  if (videos.length > limits.video) failed(`ToAPIs 所选模型最多支持 ${limits.video} 个参考视频`);
  if (audios.length > limits.audio) failed(`ToAPIs 所选模型最多支持 ${limits.audio} 段参考音频`);
  if (audios.length && !images.length && !videos.length) failed("ToAPIs Seedance 2 的参考音频不能单独使用");
  return {
    kind: "reference",
    imageWithRoles: images.map(input => ({ input, role: "reference_image" })),
    videoWithRoles: videos.map(input => ({ input, role: "reference_video" })),
    audioWithRoles: audios.map(input => ({ input, role: "reference_audio" })),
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
    if (!("index" in reference)) failed(`ToAPIs Seedance 2 无法识别提示词中的素材引用 ${marker}`);
    const items = { image: request.images, video: request.videos, audio: request.audios };
    if (!Number.isSafeInteger(reference.index) || reference.index < 0 || !items[reference.type]?.[reference.index]) {
      failed(`ToAPIs Seedance 2 的素材引用 ${marker} 没有对应素材`);
    }
    return `${reference.type === "image" ? "图片" : reference.type === "video" ? "视频" : "音频"}${reference.index + 1}`;
  });
}

async function requestBody(context: Context, apiOrigin: string, apiKey: string, request: VideoRequest) {
  if (!videoModels.has(request.model)) failed("ToAPIs 不支持所选视频模型");
  const duration = request.duration;
  const minDuration = wanModels.has(request.model) ? 2 : request.model.startsWith("MiniMax-H3-Max") ? 5
    : request.model === "happyhorse-1.1" ? 3 : 4;
  const maxDuration = wanModels.has(request.model) ? 30 : 15;
  if (!Number.isInteger(duration) || duration! < minDuration || duration! > maxDuration) {
    failed(`ToAPIs 所选模型的时长须为 ${minDuration} 到 ${maxDuration} 秒的整数`);
  }
  const supportsAdaptive = apiOrigin.endsWith(".cn");
  const aspectRatio = request.ratio ?? (supportsAdaptive ? "adaptive" : "16:9");
  if (!ratios.some(value => value === aspectRatio) || (aspectRatio === "adaptive" && !supportsAdaptive)) {
    failed("ToAPIs Seedance 2 的画面比例无效");
  }
  const resolution = request.resolution?.toLowerCase() ?? "720p";
  if (!resolutions.some(value => value === resolution) && !["2k", "768p"].includes(resolution)) {
    failed("ToAPIs 所选模型不支持该分辨率");
  }
  const mode = requestMode(request);
  const renderedPrompt = prompt(request);
  const imageWithRoles = mode.kind === "frame" ? mode.imageWithRoles : mode.kind === "reference" ? mode.imageWithRoles : [];
  const videoWithRoles = mode.kind === "reference" ? mode.videoWithRoles : [];
  const audioWithRoles = mode.kind === "reference" ? mode.audioWithRoles : [];
  const uploadedImages = imageWithRoles.length ? await uploadRoleInputs(context, apiOrigin, apiKey, imageWithRoles, "image") : [];
  const uploadedVideos = videoWithRoles.length ? await uploadRoleInputs(context, apiOrigin, apiKey, videoWithRoles, "video") : [];
  const uploadedAudios = audioWithRoles.length ? await uploadRoleInputs(context, apiOrigin, apiKey, audioWithRoles, "audio") : [];
  if (request.model === "happyhorse-1.1") {
    if (uploadedAudios.length) failed("HappyHorse 不支持参考音频");
    const action = uploadedVideos.length ? "video-edit" : mode.kind === "frame" ? "image-to-video"
      : uploadedImages.length ? "reference-to-video" : "text-to-video";
    return { model: request.model, action, prompt: renderedPrompt, duration, resolution: resolution.toUpperCase(),
      aspect_ratio: aspectRatio, watermark: request.watermark ?? false,
      ...(mode.kind === "frame" ? { image_urls: uploadedImages.map(item => item.url) } : {}),
      ...(mode.kind === "reference" && uploadedImages.length ? { reference_images: uploadedImages.map(item => item.url) } : {}),
      ...(uploadedVideos[0] ? { url: uploadedVideos[0].url } : {}) };
  }
  if (wanModels.has(request.model)) {
    return { model: request.model, prompt: renderedPrompt, duration, ratio: aspectRatio, resolution,
      audio: request.generateAudio ?? true, watermark: request.watermark ?? false,
      ...(uploadedImages.length ? { image_with_roles: uploadedImages } : {}),
      ...(uploadedVideos.length ? { video_list: uploadedVideos.map(item => ({ video_url: item.url })) } : {}),
      ...(uploadedAudios.length ? { audio_with_roles: uploadedAudios } : {}) };
  }
  return {
    model: request.model,
    prompt: renderedPrompt,
    duration,
    aspect_ratio: aspectRatio,
    resolution: minimaxModels.has(request.model) ? resolution.toUpperCase() : resolution,
    ...(request.generateAudio === undefined ? {} : { generate_audio: request.generateAudio }),
    ...(request.watermark === undefined ? {} : { watermark: request.watermark }),
    ...(uploadedImages.length ? { image_with_roles: uploadedImages } : {}),
    ...(uploadedVideos.length ? { video_with_roles: uploadedVideos } : {}),
    ...(uploadedAudios.length ? { audio_with_roles: uploadedAudios } : {}),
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

async function waitForVideo(context: Context, apiOrigin: string, apiKey: string, taskId: string, deadline: number): Promise<MediaAsset[]> {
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

type AsyncKind = "image" | "audio" | "music";

function resultUrls(value: unknown, kind: AsyncKind) {
  const payload = object(value);
  const result = object(payload.result);
  const candidates = kind === "audio" ? object(result).audios : object(result).data;
  const legacyMusic = object(object(payload.data).result).music;
  const rows = Array.isArray(candidates) ? candidates : Array.isArray(legacyMusic) ? legacyMusic : [];
  return rows.flatMap(item => {
    const row = object(item);
    const candidate = row.url ?? row.audio_url;
    try { return [safeHttpsUrl(candidate, "ToAPIs 生成结果")]; } catch { return []; }
  });
}

async function waitForAssets(context: Context, apiOrigin: string, apiKey: string, taskId: string, deadline: number, kind: AsyncKind) {
  const resource = kind === "image" ? "images/generations" : kind === "audio" ? "audios/generations" : "music/tasks";
  while (Date.now() < deadline) {
    context.signal?.throwIfAborted();
    const response = await context.tool.fetch(`${apiOrigin}/v1/${resource}/${encodeURIComponent(taskId)}`, {
      headers: { Authorization: `Bearer ${apiKey}` }, redirect: "error",
      signal: AbortSignal.any([context.signal ?? new AbortController().signal, AbortSignal.timeout(45_000)]),
    });
    if (!response.ok) throw new Error(`查询 ToAPIs ${kind} 任务失败 HTTP ${response.status}`);
    const result: unknown = await response.json();
    const task = object(result);
    if (task.id !== undefined && task.id !== taskId && task.task_id !== taskId) throw new Error("ToAPIs 返回的任务身份不匹配");
    if (task.status === "completed") {
      const urls = resultUrls(result, kind);
      if (!urls.length) failed("ToAPIs 完成任务没有返回安全的媒体地址", 502);
      return urls.map(url => ({ type: "url" as const, mediaType: kind === "image" ? "image" as const : "audio" as const,
        mimeType: kind === "image" ? "image/*" : "audio/*", url }));
    }
    if (task.status === "failed") failed(context.tool.errorMessage(task.error) || `ToAPIs ${kind} 生成失败`, 422);
    if (!["pending", "queued", "processing", "in_progress", "submitted"].includes(String(task.status))) {
      throw new Error(`ToAPIs ${kind} 返回了未知任务状态`);
    }
    await new Promise(resolve => setTimeout(resolve, pollingInterval));
  }
  throw new Error(`ToAPIs ${kind} 查询已到时限，可恢复原任务`);
}

async function submitAsync(context: Context, apiOrigin: string, apiKey: string, kind: AsyncKind, path: string, body: unknown) {
  if (!context.saveTaskData) failed("ToAPIs 异步生成需要支持持久化的媒体任务", 409);
  await context.saveTaskData({ kind: toApisProviderId, mediaKind: kind, state: "submitting" });
  const response = await context.tool.fetch(`${apiOrigin}${path}`, {
    method: "POST", headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify(body), redirect: "error",
    signal: AbortSignal.any([context.signal ?? new AbortController().signal, AbortSignal.timeout(45_000)]),
  });
  const payload: unknown = await response.json().catch(() => undefined);
  if (!response.ok) {
    const message = context.tool.errorMessage(payload) || `ToAPIs ${kind} 提交失败 HTTP ${response.status}`;
    if (response.status >= 400 && response.status < 500 && ![408, 409, 425, 429].includes(response.status)) failed(message, response.status);
    throw new Error(`ToAPIs ${kind} 提交结果未知：${message}`);
  }
  const data = object(payload);
  const first = object(Array.isArray(data.data) ? data.data[0] : undefined);
  const taskId = data.id ?? data.task_id ?? first.task_id;
  if (!validTaskId(taskId)) throw new Error(`ToAPIs ${kind} 提交结果缺少有效任务 ID，请核对供应商任务`);
  const deadline = Date.now() + taskLifetime;
  await context.saveTaskData({ kind: toApisProviderId, mediaKind: kind, state: "accepted", taskId, deadline, apiOrigin,
    accountHash: accountHash(apiKey) });
  return waitForAssets(context, apiOrigin, apiKey, taskId, deadline, kind);
}

const ttsVoices = [
  { title: "团子", voice: "multi_female_tuanzi_v3_uranus_bigtts" },
  { title: "VV", voice: "multi_female_vv_v3_uranus_bigtts" },
  { title: "小荷", voice: "multi_female_xiaohe_v3_uranus_bigtts" },
  { title: "Dacey", voice: "multi_female_dacey_v3_uranus_bigtts" },
  { title: "Alex", voice: "multi_male_alex_v3_uranus_bigtts" },
  { title: "M191", voice: "multi_male_m191_v3_uranus_bigtts" },
];

const builtInModels = [
  { id: "minimax-h3-image", label: "MiniMax H3 Image", type: "image", mode: ["text", "singleImage", "multiReference"],
    maxReferenceImages: 16, imageSizes: ["1K", "2K", "4K"], imageRatios: ["1:1", "4:3", "16:9", "3:4", "9:16"] },
  { id: "gpt-image-2.6-flare", label: "GPT Image 2.6 Flare", type: "image", mode: ["text", "singleImage", "multiReference"],
    maxReferenceImages: 16, imageSizes: ["1K", "2K", "4K"], imageRatios: ["1:1", "3:2", "2:3", "16:9", "9:16", "21:9"] },
  { id: "gpt-image-2.6-sunburst", label: "GPT Image 2.6 Sunburst", type: "image", mode: ["text", "singleImage", "multiReference"],
    maxReferenceImages: 16, imageSizes: ["1K", "2K", "4K"], imageRatios: ["1:1", "3:2", "2:3", "16:9", "9:16", "21:9"] },
  ...["seedance-2", "seedance-2-5", "seedance-2-5-flash", "seedance-2-ext", "seedance-2-fast", "seedance-2-mini"].map(id => ({
    id, label: id, type: "video" as const, mode: ["text", "endFrameOptional", "startEndRequired", ["imageReference:9", "videoReference:3", "audioReference:3"]] as VideoMode[],
    audio: "optional" as const, imageRatios: [...ratios], durationResolutionMap: [{ duration: [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15], resolution: [...resolutions] }],
  })),
  ...["MiniMax-H3", "MiniMax-H3-Highspeed", "MiniMax-H3-Lite", "MiniMax-H3-Max"].map(id => ({
    id, label: id, type: "video" as const, mode: ["text", "endFrameOptional", "startEndRequired", ["imageReference:9", "videoReference:3", "audioReference:3"]] as VideoMode[],
    audio: "optional" as const, imageRatios: [...ratios], videoResolutions: ["480P", "768P", "1080P", "2K"],
  })),
  { id: "happyhorse-1.1", label: "HappyHorse 1.1", type: "video", mode: ["text", "endFrameOptional", ["imageReference:9", "videoReference:1"]],
    imageRatios: ["16:9", "9:16", "1:1", "4:3", "3:4", "4:5", "5:4", "21:9"], videoResolutions: ["720P", "1080P"] },
  ...["wan3.0-video", "wan3.0-video-prime"].map(id => ({ id, label: id, type: "video" as const,
    mode: ["text", "endFrameOptional", "startEndRequired", ["imageReference:10", "videoReference:5", "audioReference:5"]] as VideoMode[],
    audio: "optional" as const, imageRatios: ["adaptive", "16:9", "9:16", "1:1", "4:3", "3:4", "21:9"], videoResolutions: ["480p", "720p", "1080p"] })),
  { id: ttsModelId, label: "Seed TTS 3.0", type: "audio", voices: ttsVoices },
  { id: voiceCloneModelId, label: "Seed TTS 3.0 Voice Clone", type: "audio" },
  { id: audioModelId, label: "Seed Audio 1.5", type: "audio" },
  { id: musicModelId, label: "Suno Music", type: "audio" },
] satisfies ProviderModel[];

export default {
  id: toApisProviderId,
  label: "ToAPIs",
  version: "2.0.0",
  readme: "使用 ToAPIs API Key 接入图像、视频和音频模型。模型目录按当前密钥动态过滤；工作区素材通过 ToAPIs 官方上传接口换取参考链接。",
  modelsUrl: toApisModelsUrl,
  rules,
  models: builtInModels,
  async generateImage(request) {
    if (!imageModels.has(request.model)) failed("ToAPIs 不支持所选图像模型");
    if (!request.prompt.trim()) failed("ToAPIs 图像提示词不能为空");
    if (request.mask) failed("ToAPIs 当前图像适配不支持蒙版");
    const images = request.images ?? [];
    if (images.length > 16) failed("ToAPIs 图像编辑最多支持 16 张参考图");
    const apiKey = authorizedKey(this);
    const apiOrigin = authorizedOrigin(this);
    const uploaded = await uploadRoleInputs(this, apiOrigin, apiKey,
      images.map(input => ({ input, role: "reference_image" as const })), "image");
    const body = { model: request.model, prompt: request.prompt.trim(), n: request.n ?? 1,
      ...(request.model === "minimax-h3-image"
        ? { resolution: (request.size ?? "2K").toUpperCase(), aspect_ratio: request.ratio ?? "auto",
          output_format: request.outputFormat ?? "png", ...(uploaded.length ? { image_urls: uploaded.map(item => item.url) } : {}) }
        : { quality: "high", size: request.ratio ?? "1:1", resolution: (request.size ?? "1K").toUpperCase(),
          output_format: request.outputFormat ?? "png", ...(uploaded.length ? { reference_images: uploaded.map(item => item.url) } : {}) }) };
    return submitAsync(this, apiOrigin, apiKey, "image", uploaded.length ? "/v1/images/edits" : "/v1/images/generations", body);
  },
  async generateVideo(request) {
    const apiKey = authorizedKey(this);
    const apiOrigin = authorizedOrigin(this);
    if (!this.saveTaskData) failed("ToAPIs Seedance 2 需要支持持久化的媒体任务", 409);
    const body = await requestBody(this, apiOrigin, apiKey, request);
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
    await this.saveTaskData({ kind: toApisProviderId, state: "accepted", taskId, deadline, apiOrigin,
      accountHash: accountHash(apiKey) });
    return waitForVideo(this, apiOrigin, apiKey, taskId, deadline);
  },
  async generateAudio(request) {
    const apiKey = authorizedKey(this);
    const apiOrigin = authorizedOrigin(this);
    const text = typeof (request.text ?? request.prompt) === "string" ? (request.text ?? request.prompt)!.trim() : "";
    if (!text) failed("ToAPIs 音频提示词不能为空");
    if (request.model === ttsModelId || request.model === voiceCloneModelId) {
      if (request.audios?.length || request.images?.length) {
        failed("ToAPIs Seed TTS 3.0 当前不支持画布参考素材");
      }
      const voice = request.voice?.trim();
      if (request.model === voiceCloneModelId) {
        if (request.authorizedVoice?.kind !== "custom" || !voice) failed("ToAPIs 复刻音色须使用本人已授权的音色档案");
      } else if (request.authorizedVoice || !voice || !ttsVoices.some(item => item.voice === voice)) {
        failed("请选择 ToAPIs Seed TTS 3.0 的预置音色");
      }
      const format = request.format === "opus" ? "ogg_opus" : request.format ?? "mp3";
      if (!["mp3", "pcm", "ogg_opus"].includes(format)) failed("ToAPIs Seed TTS 3.0 不支持该输出格式");
      const response = await this.tool.fetch(`${apiOrigin}/v1/audio/speech`, {
        method: "POST", redirect: "error", signal: this.signal,
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: request.model, input: text, voice, response_format: format,
          ...(request.speed === undefined ? {} : { speed: request.speed }),
          metadata: { language_code: request.language ?? "auto", ...(request.sampleRate ? { sample_rate: request.sampleRate } : {}),
            text_normalization: request.normalizeText ?? true } }),
      });
      if (!response.ok) throw Object.assign(new Error(`ToAPIs 语音合成请求失败 HTTP ${response.status}`), { status: response.status });
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (!bytes.length || bytes.length > 100 * 1024 * 1024) throw new Error("ToAPIs 返回的音频为空或过大");
      const mimeType = format === "mp3" ? "audio/mpeg" : format === "pcm" ? "audio/pcm" : "audio/ogg";
      return [{ mediaType: "audio", type: "base64", data: Buffer.from(bytes).toString("base64"), mimeType }];
    }
    if (request.model === audioModelId) {
      if (request.authorizedVoice) failed("ToAPIs Seed Audio 1.5 不支持自定义复刻音色");
      return submitAsync(this, apiOrigin, apiKey, "audio", "/v1/audios/generations", {
        model: audioModelId, prompt: text, output_format: request.format ?? "wav",
        audio_config: { ...(request.sampleRate ? { sample_rate: request.sampleRate } : {}),
          ...(request.speed === undefined ? {} : { speech_rate: Math.round((request.speed - 1) * 100) }),
          ...(request.pitch === undefined ? {} : { pitch_rate: request.pitch }) },
      });
    }
    if (request.model === musicModelId) {
      if (request.audios?.length || request.images?.length || request.authorizedVoice) failed("ToAPIs 音乐生成不支持画布参考素材或自定义音色");
      return submitAsync(this, apiOrigin, apiKey, "music", "/v1/music/generations/generation", {
        model: musicModelId, prompt: text, instrumental: request.other?.instrumental === true,
        ...(typeof request.other?.version === "string" ? { version: request.other.version } : {}),
      });
    }
    failed("ToAPIs 不支持所选音频模型");
  },
  async resumeTask(data) {
    if (data.kind === toApisProviderId && data.state === "submitting") {
      throw new Error("ToAPIs Seedance 2 提交结果未知，为避免重复计费不能重新提交，请先在供应商后台核对");
    }
    if (data.kind !== toApisProviderId || data.state !== "accepted" || !validTaskId(data.taskId)
      || typeof data.deadline !== "number" || !Number.isSafeInteger(data.deadline)) {
      throw new Error("ToAPIs 缺少已接单的任务 ID，请核对供应商任务");
    }
    const apiOrigin = authorizedOrigin(this);
    if (apiOrigin !== (data.apiOrigin ?? defaultOrigin)) throw new Error("ToAPIs 站点已变化，请在原站点查询该任务");
    const apiKey = authorizedKey(this);
    if (typeof data.accountHash === "string" && data.accountHash !== accountHash(apiKey)) {
      throw new Error("ToAPIs API Key 已变化，请使用原账号查询该任务");
    }
    if (["image", "audio", "music"].includes(String(data.mediaKind))) {
      return waitForAssets(this, apiOrigin, apiKey, data.taskId, data.deadline, data.mediaKind as AsyncKind);
    }
    return waitForVideo(this, apiOrigin, apiKey, data.taskId, data.deadline);
  },
} satisfies ProviderDefinition<typeof rules>;
