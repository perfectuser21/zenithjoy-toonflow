/// <reference path="../../types.d.ts" />

export const openRouterVideoProviderId = "openRouterVideo";
export const openRouterVideoModelsUrl = "https://openrouter.ai/api/v1/videos/models";
const videosUrl = "https://openrouter.ai/api/v1/videos";
const origins = ["https://openrouter.ai", "https://us.openrouter.ai", "https://eu.openrouter.ai"];
const maxMediaBytes = 100 * 1024 * 1024;
const pollingInterval = 10_000;
// 目录的媒体类型包含首尾帧等输入，独立参考模式以各模型的能力说明为准。
const referenceModes: Record<string, Extract<VideoMode, unknown[]>> = {
  "alibaba/happywan": ["imageReference:50", "videoReference:10", "audioReference:10"],
  "alibaba/happywan-prime": ["imageReference:50", "videoReference:10", "audioReference:10"],
  "alibaba/wan-3.0": ["imageReference:10", "videoReference:5", "audioReference:5"],
  "alibaba/happyhorse-1.0": ["imageReference:9"],
  "alibaba/happyhorse-1.1": ["imageReference:9"],
  "bytedance/seedance-2.0": ["imageReference:9", "videoReference:3", "audioReference:3"],
  "bytedance/seedance-2.0-fast": ["imageReference:9", "videoReference:3", "audioReference:3"],
  "bytedance/seedance-2.0-mini": ["imageReference:9", "videoReference:3", "audioReference:3"],
  "bytedance/seedance-2.5": ["imageReference:50", "videoReference:10", "audioReference:10"],
  "bytedance/seedance-2.5-flash": ["imageReference:50", "videoReference:10", "audioReference:10"],
  "google/gemini-omni-1.1-flash": ["imageReference:10", "videoReference:1"],
  "google/gemini-omni-1.2-flash": ["imageReference:10", "videoReference:1"],
  "heygen/heygen-video-1": ["imageReference:9", "audioReference:1"],
  "minimax/hailuo-3": ["imageReference:9"],
  "x-ai/grok-imagine-video": ["imageReference:7", "videoReference:1"],
  "alibaba/wan-3.0-prime": ["imageReference:10", "videoReference:5", "audioReference:5"],
  "x-ai/grok-imagine-video-1.5": ["imageReference:14"],
};

const referenceTotals: Record<string, number> = {
  "bytedance/seedance-2.5": 50,
  "bytedance/seedance-2.5-flash": 50,
};

const rules = [
  { type: "input", field: "apiKey", title: "OpenRouter API Key", value: "", props: { type: "password", showPassword: true } },
] as const;

type Context = ProviderContext<ProviderConfig<typeof rules>> & { models?: ProviderModel[] };
type ReferenceType = "image" | "video" | "audio";
type FrameType = "first_frame" | "last_frame";
type RequiredReferences = Partial<Record<ReferenceType, number>> & { anyOf?: ReferenceType[] };
type SpecializedVideoModel = {
  requirePrompt: boolean;
  requiredReferences: RequiredReferences;
  mode: Extract<VideoMode, unknown[]>[];
  openRouterRequiresHttps?: boolean;
  rules?: ProviderFormRule[];
};
type VideoTransformTask = "edit" | "extend";
type OpenRouterModel = ProviderModel & {
  openRouterVideoTasks?: VideoTransformTask[];
  openRouterGenerateTask?: boolean;
  openRouterEditTask?: boolean;
  openRouterRequiresHttps?: boolean;
  requirePrompt?: boolean;
  requiredReferences?: RequiredReferences;
  videoResolutions?: string[];
};
type Job = { taskId: string; pollingUrl: string };
type InputReference = { type: "image_url"; image_url: { url: string } }
  | { type: "video_url"; video_url: { url: string } }
  | { type: "audio_url"; audio_url: { url: string } };

const avatarSix: SpecializedVideoModel = {
  requirePrompt: false, requiredReferences: { audio: 1, anyOf: ["image", "video"] },
  mode: [["imageReference:1", "videoReference:1", "audioReference:1"]],
};
const specializedModels = new Map<string, SpecializedVideoModel>([
  ["heygen/heygen-avatar-6", avatarSix],
  ["heygen/heygen-avatar-6-turbo", avatarSix],
  ["heygen/avatar-iv", {
    requirePrompt: false, requiredReferences: { image: 1, audio: 1 },
    mode: [["imageReference:1", "audioReference:1"]], openRouterRequiresHttps: true,
  }],
  ["black-forest-labs/flux-video-edit", {
    requirePrompt: true, requiredReferences: { video: 1 }, mode: [["videoReference:1"]], openRouterRequiresHttps: true,
  }],
  ["black-forest-labs/flux-video-upscale", {
    requirePrompt: false, requiredReferences: { video: 1 }, mode: [["videoReference:1"]], openRouterRequiresHttps: true,
    rules: [
      { type: "inputNumber", field: "upscaleFactor", title: "超分倍数", value: 2, props: { min: 1.5, max: 3, step: 0.1 } },
      { type: "switch", field: "creativeUpscale", title: "创意超分", value: false },
    ],
  }],
  ["runway/aleph-2", {
    requirePrompt: true, requiredReferences: { video: 1 }, mode: [["videoReference:1"]], openRouterRequiresHttps: true,
  }],
]);

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function isModelId(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9-]+\/[a-z0-9._:-]+$/i.test(value) && value.length <= 200;
}

export function openRouterReferenceRequiresHttps(model: string, type: ReferenceType) {
  if (type === "image") return false;
  return type === "video"
    ? !["google/gemini-omni-1.2-flash", "google/gemini-omni-1.1-flash"].includes(model)
    : !["heygen/heygen-video-1", "heygen/heygen-avatar-6", "heygen/heygen-avatar-6-turbo"].includes(model);
}

export function parseOpenRouterVideoModels(value: unknown): OpenRouterModel[] {
  const models = new Map<string, OpenRouterModel>();
  for (const entry of array(object(value).data)) {
    const raw = object(entry);
    const id = raw.id;
    if (!isModelId(id)) continue;
    const tasks = array(raw.supported_tasks);
    const requires = array(raw.required_input_modalities);
    const specialized = specializedModels.get(id);
    if (!specialized && (tasks.length && !tasks.includes("generate")
      || requires.some(type => type !== "text" && type !== "image"))) continue;
    const duration = [...new Set(array(raw.supported_durations).filter(
      (item): item is number => typeof item === "number" && Number.isSafeInteger(item) && item > 0,
    ))].sort((a, b) => a - b);
    const resolution = [...new Set(array(raw.supported_resolutions).filter(
      (item): item is string => typeof item === "string" && /^\d{2,4}p$|^\d{1,2}k$/i.test(item),
    ))];
    const imageRatios = [...new Set(array(raw.supported_aspect_ratios).filter(
      (item): item is string => typeof item === "string" && /^[1-9]\d{0,3}:[1-9]\d{0,3}$/.test(item),
    ))];
    const label = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim().slice(0, 200) : id;
    if (specialized) {
      models.set(id, {
        id, label, type: "video", ...specialized, imageRatios, videoResolutions: resolution,
        ...(tasks.includes("edit") ? { openRouterEditTask: true } : {}),
      });
      continue;
    }
    if (!duration.length || !resolution.length || !imageRatios.length) continue;

    const requiresImage = requires.includes("image");
    const mode: VideoMode[] = requiresImage ? [] : ["text"];
    const frames = array(raw.supported_frame_images);
    if (frames.includes("first_frame")) mode.push("endFrameOptional");
    if (frames.includes("last_frame")) mode.push("startFrameOptional");
    if (frames.includes("first_frame") && frames.includes("last_frame")) mode.push("startEndRequired");

    const inputTypes = array(raw.input_modalities).map(input => object(input).type);
    const videoTasks = tasks.filter((task): task is VideoTransformTask => task === "edit" || task === "extend");
    const references = (referenceModes[id] ?? []).filter(limit => inputTypes.includes(limit.split("Reference:")[0])
      && (id !== "x-ai/grok-imagine-video" || !limit.startsWith("videoReference:") || videoTasks.length > 0));
    if (videoTasks.length && inputTypes.includes("video") && !references.some(limit => limit.startsWith("videoReference:"))) {
      references.push("videoReference:1");
    }
    if (references.length) mode.push(references);
    if (!mode.length) continue;

    const output = array(raw.output_modalities).find(item => object(item).type === "video");
    const supportsAudioChoice = object(object(object(output).supported_parameters).generate_audio).type === "boolean";
    models.set(id, {
      id, label, type: "video", mode, imageRatios, durationResolutionMap: [{ duration, resolution }],
      audio: supportsAudioChoice ? "optional" : raw.generate_audio === true,
      separateFrameModes: true,
      ...(references.length && referenceTotals[id] ? { maxReferenceAssets: referenceTotals[id] } : {}),
      ...(tasks.includes("generate") ? { openRouterGenerateTask: true } : {}),
      ...(inputTypes.includes("video") && videoTasks.length ? {
        openRouterVideoTasks: videoTasks,
        rules: [{ type: "select", field: "openRouterVideoTask", title: "视频任务", value: "generate", options: [
          { label: "生成视频", value: "generate" },
          ...videoTasks.map(value => ({ label: value === "edit" ? "编辑原视频" : "延长原视频", value })),
        ] }],
      } : {}),
    });
  }
  return [...models.values()];
}

function rejected(message: string, status = 400): never {
  throw Object.assign(new Error(message), { code: "MEDIA_TASK_FAILED", status });
}

function authorizedKey(context: Context) {
  const key = typeof context.config.apiKey === "string" && context.config.apiKey.trim();
  if (!key) rejected("请填写 OpenRouter API Key");
  return key;
}

function referenceUrl(input: MediaInput, type: ReferenceType, model: string) {
  if (input.type === "url") {
    const url = URL.parse(input.url);
    if (url?.protocol !== "https:" || url.username || url.password || url.hash) rejected("OpenRouter 的引用素材须为有效 HTTPS 地址");
    return url.href;
  }
  if (openRouterReferenceRequiresHttps(model, type)) rejected("该 OpenRouter 模型仅接受 HTTPS 地址格式的该类参考素材");
  if (!new RegExp(`^${type}/[a-z0-9.+-]+$`, "i").test(input.mimeType)) rejected("OpenRouter 引用素材类型无效");
  const data = input.type === "base64" ? input.data : Buffer.from(input.data).toString("base64");
  if (!data || data.length > Math.ceil(maxMediaBytes / 3) * 4 || data.length % 4 !== 0 || !/^[a-z0-9+/]+={0,2}$/i.test(data)) {
    rejected("OpenRouter 引用素材为空、无效或超过 100 MB");
  }
  return `data:${input.mimeType};base64,${data}`;
}

function frameInput(input: MediaInput, frame_type: FrameType, model: string) {
  return { type: "image_url" as const, image_url: { url: referenceUrl(input, "image", model) }, frame_type };
}

function referenceInput(input: MediaInput, type: ReferenceType, model: string): InputReference {
  const value = { url: referenceUrl(input, type, model) };
  switch (type) {
    case "image": return { type: "image_url", image_url: value };
    case "video": return { type: "video_url", video_url: value };
    case "audio": return { type: "audio_url", audio_url: value };
  }
}

function buildSubmission(model: OpenRouterModel, request: VideoRequest) {
  const { duration, ratio, mode, other } = request;
  const requestedTask = other?.openRouterVideoTask;
  const transform = requestedTask === "edit" || requestedTask === "extend" ? requestedTask : undefined;
  if (requestedTask !== undefined && requestedTask !== "generate" && (!transform || !model.openRouterVideoTasks?.includes(transform))) {
    rejected("OpenRouter 所选模型不支持该视频任务");
  }
  const grokTransform = Boolean(transform && model.id === "x-ai/grok-imagine-video");
  const omitAspectRatio = grokTransform || Boolean(transform && model.id.startsWith("google/gemini-omni-"));
  if (grokTransform && transform === "extend" && (duration === undefined || !Number.isInteger(duration) || duration < 2 || duration > 10)) {
    rejected("Grok 延长视频须选择 2 到 10 秒");
  }
  const resolution = grokTransform ? undefined : request.resolution?.toLowerCase();
  const specialized = model.requiredReferences;
  const resolutions = specialized ? model.videoResolutions : model.durationResolutionMap
    ?.filter(row => duration !== undefined && row.duration.includes(duration)).flatMap(row => row.resolution);
  const acceptedResolution = resolutions?.find(value => value.toLowerCase() === resolution);
  if (specialized) {
    if (resolution && !acceptedResolution && model.videoResolutions?.length) rejected("OpenRouter 所选模型不支持该分辨率");
  } else if (!grokTransform && !acceptedResolution) rejected("OpenRouter 所选模型不支持该时长和分辨率组合");
  if (!omitAspectRatio && (specialized ? (model.imageRatios?.length && ratio && !model.imageRatios.includes(ratio))
    : (!ratio || !model.imageRatios?.includes(ratio)))) {
    rejected("OpenRouter 所选模型不支持该画面比例");
  }

  const first = request.firstFrame;
  const last = request.lastFrame;
  const groups = { image: request.images ?? [], video: request.videos ?? [], audio: request.audios ?? [] };
  const types = ["image", "video", "audio"] as const;
  const hasFrame = Boolean(first || last);
  const hasReference = types.some(type => groups[type].length);
  if (transform && (hasFrame || groups.video.length !== 1 || grokTransform && (groups.image.length || groups.audio.length))) {
    rejected("编辑或延长视频需要一段原视频，不能和首尾帧一起提交");
  }
  if (!transform && model.id === "x-ai/grok-imagine-video" && groups.video.length) {
    rejected("Grok 接入原视频后，请选择编辑视频或延长视频");
  }
  if (specialized && (types.some(type => groups[type].length < (specialized[type] ?? 0))
    || specialized.anyOf?.length && !specialized.anyOf.some(type => groups[type].length))) {
    rejected("OpenRouter 所选模型缺少必需的图像、视频或音频素材");
  }
  if (hasFrame && hasReference) rejected("OpenRouter 首尾帧与参考素材不能同时提交");
  const modes = model.mode ?? [];
  const hasFirst = modes.includes("endFrameOptional");
  const hasLast = modes.includes("startFrameOptional");
  const actualMode = first && last ? "startEndRequired" : first ? "endFrameOptional" : last ? "startFrameOptional" : "text";
  if (first && !hasFirst || last && !hasLast || hasFrame && !modes.includes(actualMode)) {
    rejected("OpenRouter 所选模型不支持该首尾帧组合");
  }
  if (mode !== undefined && (hasReference ? !Array.isArray(mode) : mode !== actualMode)) {
    rejected("OpenRouter 生成模式与提供的素材不一致");
  }
  if (!hasFrame && !hasReference && !modes.includes("text")) rejected("OpenRouter 所选模型需要提供图片");
  if (hasReference) {
    const maxReferences = model.maxReferenceAssets ?? referenceTotals[model.id];
    if (maxReferences && groups.image.length + groups.video.length + groups.audio.length > maxReferences) {
      rejected(`OpenRouter 所选模型的参考素材合计最多 ${maxReferences} 个`);
    }
    const supported = modes.find(Array.isArray) ?? [];
    if (types.some(type => groups[type].length > Number(
      supported.find(item => item.startsWith(`${type}Reference:`))?.split(":")[1] ?? 0,
    ))) rejected("OpenRouter 所选模型不支持该参考素材类型或数量");
  }

  const frameImages = [
    ...(first ? [frameInput(first, "first_frame", request.model)] : []),
    ...(last ? [frameInput(last, "last_frame", request.model)] : []),
  ];
  const inputs = types.flatMap(type => groups[type].map(input => referenceInput(input, type, request.model)));
  const prompt = request.prompt.replace(/\{\{ref (\d+)\}\}/g, (marker, number: string) => {
    const reference = request.referenceOrder?.[Number(number) - 1];
    if (reference?.type === "firstFrame" && first) return "首帧";
    if (reference?.type === "lastFrame" && last) return "尾帧";
    if (reference?.type === "text") return `参考 ${number}`;
    if (reference && "index" in reference && groups[reference.type][reference.index]) {
      return `${{ image: "参考图片", video: "参考视频", audio: "参考音频" }[reference.type]} ${reference.index + 1}`;
    }
    return rejected(`OpenRouter 无法识别提示词中的素材引用 ${marker}`);
  }).trim();
  if (!prompt && model.requirePrompt !== false) rejected("请填写 OpenRouter 视频提示词");

  const upscaleFactor = other?.upscaleFactor;
  const creativeUpscale = other?.creativeUpscale;
  const upscale = model.id === "black-forest-labs/flux-video-upscale";
  const avatarFour = model.id === "heygen/avatar-iv";
  if (upscale && (upscaleFactor !== undefined && (typeof upscaleFactor !== "number" || !Number.isFinite(upscaleFactor)
    || upscaleFactor < 1.5 || upscaleFactor > 3) || creativeUpscale !== undefined && typeof creativeUpscale !== "boolean")) {
    rejected("FLUX 视频超分倍数须为 1.5 到 3，创意模式须为开或关");
  }

  return {
    model: request.model,
    ...(prompt && !avatarFour ? { prompt } : {}),
    ...(prompt && avatarFour ? { provider: { options: { heygen: { motion_prompt: prompt } } } } : {}),
    ...(!specialized && duration !== undefined && !(grokTransform && transform === "edit") ? { duration } : {}),
    ...(acceptedResolution ? { resolution: acceptedResolution } : {}),
    ...(!omitAspectRatio && model.imageRatios?.length && ratio ? { aspect_ratio: ratio } : {}),
    ...(transform ? { task: transform } : model.openRouterEditTask ? { task: "edit" } : model.openRouterGenerateTask ? { task: "generate" } : {}),
    ...(upscale && upscaleFactor !== undefined ? { upscale_factor: upscaleFactor } : {}),
    ...(upscale && creativeUpscale !== undefined ? { creativity: creativeUpscale ? 1 : 0 } : {}),
    ...(frameImages.length ? { frame_images: frameImages } : {}),
    ...(inputs.length ? { input_references: inputs } : {}),
    ...(!grokTransform && model.audio === "optional" && request.generateAudio !== undefined ? { generate_audio: request.generateAudio } : {}),
  };
}

function isJobId(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
}

function validatedJobUrl(value: unknown, taskId: string, content = false, expectedOrigin?: string) {
  const url = typeof value === "string" && URL.parse(value);
  if (!url || !origins.includes(url.origin) || expectedOrigin && url.origin !== expectedOrigin
    || url.username || url.password || url.hash
    || url.pathname !== `/api/v1/videos/${taskId}${content ? "/content" : ""}`
    || (content ? !/^\?index=\d{1,5}$/.test(url.search) : Boolean(url.search))) {
    throw new Error("OpenRouter 返回的任务地址无效");
  }
  return url;
}

function withTimeout(signal: AbortSignal | undefined, milliseconds: number) {
  const timeout = AbortSignal.timeout(milliseconds);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function wait(signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const aborted = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", aborted);
      resolve();
    }, pollingInterval);
    signal.addEventListener("abort", aborted, { once: true });
  });
}

async function readVideo(response: Response): Promise<MediaAsset> {
  if (!response.ok) throw new Error(`OpenRouter 下载视频失败 HTTP ${response.status}`);
  const contentType = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  const reader = response.body?.getReader();
  if (!reader) throw new Error("OpenRouter 返回了空视频");
  if (Number(response.headers.get("content-length")) > maxMediaBytes
    || contentType && !contentType.startsWith("video/") && contentType !== "application/octet-stream") {
    await reader.cancel();
    throw new Error("OpenRouter 返回的视频格式错误或超过 100 MB");
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxMediaBytes) {
      await reader.cancel();
      throw new Error("OpenRouter 返回的视频超过 100 MB");
    }
    chunks.push(value);
  }
  if (!size) throw new Error("OpenRouter 返回了空视频");
  const mimeType = contentType?.startsWith("video/") ? contentType : "video/mp4";
  return { type: "binary", mediaType: "video", data: Buffer.concat(chunks, size), mimeType };
}

async function poll(context: Context, apiKey: string, job: Job): Promise<MediaAsset[]> {
  const url = validatedJobUrl(job.pollingUrl, job.taskId);
  const signal = withTimeout(context.signal, 30 * 60_000);
  const headers = { Authorization: `Bearer ${apiKey}` };
  while (!signal.aborted) {
    const response = await context.tool.fetch(url.href, {
      headers, redirect: "error", signal: withTimeout(signal, 45_000),
    });
    if (response.status === 429) {
      await response.body?.cancel();
      await wait(signal);
      continue;
    }
    if (!response.ok) throw new Error(`OpenRouter 查询任务失败 HTTP ${response.status}`);
    const result = object(await response.json());
    if (result.id !== job.taskId) throw new Error("OpenRouter 返回的任务身份不匹配");
    switch (result.status) {
      case "completed": {
        const contentUrl = validatedJobUrl(array(result.unsigned_urls)[0], job.taskId, true, url.origin);
        const video = await context.tool.fetch(contentUrl.href, {
          headers, redirect: "error", signal: withTimeout(signal, 120_000),
        });
        if (video.status === 410) rejected("OpenRouter 视频已过供应商保留期", 410);
        return [await readVideo(video)];
      }
      case "failed":
      case "cancelled":
      case "expired":
        return rejected(context.tool.errorMessage(result.error) || "OpenRouter 视频任务已结束且未生成可用视频", 422);
      case "pending":
      case "in_progress":
        await wait(signal);
        break;
      default:
        throw new Error("OpenRouter 返回了未知任务状态");
    }
  }
  context.signal?.throwIfAborted();
  throw new Error("OpenRouter 查询达到时限，可恢复原任务");
}

export default {
  id: "openRouterVideo",
  label: "OpenRouter 视频",
  version: "1.0.0",
  modelsUrl: "https://openrouter.ai/api/v1/videos/models",
  readme: "使用 OpenRouter API Key。各模型的首尾帧、参考素材、比例和时长按 OpenRouter 目录配置。",
  rules,
  // 启动目录快照，供应商配置可通过 OpenRouter 模型列表刷新。
  models: [
    {
      id: "alibaba/happywan-prime", label: "Alibaba: HappyWan Prime", type: "video",
      mode: ["text", "endFrameOptional", "startFrameOptional", "startEndRequired", ["imageReference:50", "videoReference:10", "audioReference:10"]], separateFrameModes: true,
      imageRatios: ["16:9", "4:3", "1:1", "3:4", "9:16", "21:9"], audio: "optional",
      durationResolutionMap: [{
        duration: [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45],
        resolution: ["480p", "720p", "1080p"],
      }],
      openRouterGenerateTask: true,
      openRouterVideoTasks: ["edit", "extend"],
      rules: [{ type: "select", field: "openRouterVideoTask", title: "视频任务", value: "generate", options: [
        { label: "生成视频", value: "generate" }, { label: "编辑原视频", value: "edit" }, { label: "延长原视频", value: "extend" },
      ] }],
    },
    {
      id: "alibaba/happywan", label: "Alibaba: HappyWan", type: "video",
      mode: ["text", "endFrameOptional", "startFrameOptional", "startEndRequired", ["imageReference:50", "videoReference:10", "audioReference:10"]], separateFrameModes: true,
      imageRatios: ["16:9", "4:3", "1:1", "3:4", "9:16", "21:9"], audio: "optional",
      durationResolutionMap: [{
        duration: [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45],
        resolution: ["480p", "720p", "1080p"],
      }],
      openRouterGenerateTask: true,
      openRouterVideoTasks: ["edit", "extend"],
      rules: [{ type: "select", field: "openRouterVideoTask", title: "视频任务", value: "generate", options: [
        { label: "生成视频", value: "generate" }, { label: "编辑原视频", value: "edit" }, { label: "延长原视频", value: "extend" },
      ] }],
    },
    {
      id: "bytedance/seedance-2.5-flash", label: "ByteDance: Seedance 2.5 Flash", type: "video",
      mode: ["text", "endFrameOptional", "startFrameOptional", "startEndRequired", ["imageReference:50", "videoReference:10", "audioReference:10"]], separateFrameModes: true, maxReferenceAssets: 50,
      imageRatios: ["16:9", "4:3", "1:1", "3:4", "9:16", "21:9"], audio: "optional",
      durationResolutionMap: [{
        duration: [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30],
        resolution: ["480p", "720p"],
      }],
    },
    {
      id: "google/gemini-omni-1.2-flash", label: "Google: Gemini Omni 1.2 Flash", type: "video",
      mode: ["text", "endFrameOptional", "startFrameOptional", "startEndRequired", ["imageReference:10", "videoReference:1"]], separateFrameModes: true,
      imageRatios: ["16:9", "9:16"], audio: true,
      durationResolutionMap: [{ duration: [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15], resolution: ["720p", "1080p", "4K", "360p"] }],
      openRouterGenerateTask: true,
      openRouterVideoTasks: ["edit", "extend"],
      rules: [{ type: "select", field: "openRouterVideoTask", title: "视频任务", value: "generate", options: [
        { label: "生成视频", value: "generate" }, { label: "编辑原视频", value: "edit" }, { label: "延长原视频", value: "extend" },
      ] }],
    },
    {
      id: "google/gemini-omni-1.1-flash", label: "Google: Gemini Omni 1.1 Flash", type: "video",
      mode: ["text", "endFrameOptional", "startFrameOptional", "startEndRequired", ["imageReference:10", "videoReference:1"]], separateFrameModes: true,
      imageRatios: ["16:9", "9:16"], audio: true,
      durationResolutionMap: [{ duration: [3, 4, 5, 6, 7, 8, 9, 10], resolution: ["720p", "1080p", "4K", "360p"] }],
      openRouterGenerateTask: true,
      openRouterVideoTasks: ["edit", "extend"],
      rules: [{ type: "select", field: "openRouterVideoTask", title: "视频任务", value: "generate", options: [
        { label: "生成视频", value: "generate" }, { label: "编辑原视频", value: "edit" }, { label: "延长原视频", value: "extend" },
      ] }],
    },
    {
      id: "tbc/mischief-1", label: "TBC: mischief 1", type: "video",
      mode: ["endFrameOptional"], separateFrameModes: true,
      imageRatios: ["16:9"], audio: false,
      durationResolutionMap: [{ duration: [3, 5], resolution: ["480p", "720p"] }],
    },
    {
      id: "x-ai/grok-imagine-video-1.5-lite", label: "SpaceXSI: Grok Imagine Video 1.5 Lite", type: "video",
      mode: ["text", "endFrameOptional"], separateFrameModes: true,
      imageRatios: ["16:9", "9:16", "1:1", "4:3", "3:4", "3:2", "2:3", "21:9", "5:2"], audio: "optional",
      durationResolutionMap: [{ duration: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15], resolution: ["480p", "720p", "1080p"] }],
    },
    {
      id: "heygen/heygen-video-1", label: "HeyGen: HeyGen Video", type: "video",
      mode: ["text", "endFrameOptional", ["imageReference:9", "audioReference:1"]], separateFrameModes: true,
      imageRatios: ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"], audio: true,
      durationResolutionMap: [{
        duration: [5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30],
        resolution: ["480p", "768p", "1080p", "2K"],
      }],
    },
    {
      id: "minimax/hailuo-3-max", label: "MiniMax: H3 Max", type: "video",
      mode: ["text", "endFrameOptional", "startFrameOptional", "startEndRequired"], separateFrameModes: true,
      imageRatios: ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"], audio: false,
      durationResolutionMap: [{ duration: [5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15], resolution: ["768p", "480p"] }],
    },
    {
      id: "alibaba/wan-3.0-prime", label: "Alibaba: Wan 3.0 Prime", type: "video",
      mode: ["text", "endFrameOptional", "startFrameOptional", "startEndRequired", ["imageReference:10", "videoReference:5", "audioReference:5"]], separateFrameModes: true,
      imageRatios: ["16:9", "4:3", "1:1", "3:4", "9:16", "21:9"], audio: "optional",
      durationResolutionMap: [{
        duration: [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30],
        resolution: ["480p", "720p", "1080p"],
      }],
    },
    {
      id: "alibaba/wan-3.0", label: "Alibaba: Wan 3.0", type: "video",
      mode: ["text", "endFrameOptional", "startFrameOptional", "startEndRequired", ["imageReference:10", "videoReference:5", "audioReference:5"]], separateFrameModes: true,
      imageRatios: ["16:9", "4:3", "1:1", "3:4", "9:16", "21:9"], audio: "optional",
      durationResolutionMap: [{
        duration: [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30],
        resolution: ["480p", "720p", "1080p"],
      }],
    },
    {
      id: "bytedance/seedance-2.0-mini", label: "ByteDance: Seedance 2.0 Mini", type: "video",
      mode: ["text", "endFrameOptional", "startFrameOptional", "startEndRequired", ["imageReference:9", "videoReference:3", "audioReference:3"]], separateFrameModes: true,
      imageRatios: ["1:1", "3:4", "9:16", "4:3", "16:9", "21:9", "9:21"], audio: "optional",
      durationResolutionMap: [{ duration: [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15], resolution: ["480p", "720p"] }],
    },
    {
      id: "bytedance/seedance-2.5", label: "ByteDance: Seedance 2.5", type: "video",
      mode: ["text", "endFrameOptional", "startFrameOptional", "startEndRequired", ["imageReference:50", "videoReference:10", "audioReference:10"]], separateFrameModes: true, maxReferenceAssets: 50,
      imageRatios: ["16:9", "4:3", "1:1", "3:4", "9:16", "21:9"], audio: "optional",
      durationResolutionMap: [{
        duration: [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30],
        resolution: ["480p", "720p", "1080p"],
      }],
    },
    {
      id: "black-forest-labs/flux-3-video", label: "Black Forest Labs: FLUX 3 Video", type: "video",
      mode: ["text", "endFrameOptional", "startFrameOptional", "startEndRequired"], separateFrameModes: true,
      imageRatios: ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16", "2:1", "9:21"], audio: "optional",
      durationResolutionMap: [{ duration: [5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20], resolution: ["720p", "1080p", "2K", "4K"] }],
    },
    {
      id: "minimax/hailuo-3", label: "MiniMax: H3", type: "video",
      mode: ["text", "endFrameOptional", "startFrameOptional", "startEndRequired", ["imageReference:9"]], separateFrameModes: true,
      imageRatios: ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"], audio: "optional",
      durationResolutionMap: [{ duration: [5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15], resolution: ["2K"] }],
    },
    {
      id: "runway/gen-4.5", label: "Runway: Gen-4.5", type: "video",
      mode: ["text", "endFrameOptional"], separateFrameModes: true,
      imageRatios: ["16:9", "9:16"], audio: false,
      durationResolutionMap: [{ duration: [2, 3, 4, 5, 6, 7, 8, 9, 10], resolution: ["720p"] }],
    },
    {
      id: "x-ai/grok-imagine-video-1.5", label: "SpaceXSI: Grok Imagine Video 1.5", type: "video",
      mode: ["text", "endFrameOptional", "startFrameOptional", "startEndRequired", ["imageReference:14"]], separateFrameModes: true,
      imageRatios: ["16:9", "9:16", "1:1", "4:3", "3:4", "3:2", "2:3", "21:9", "5:2"], audio: "optional",
      durationResolutionMap: [{ duration: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15], resolution: ["480p", "720p", "1080p"] }],
    },
    {
      id: "alibaba/happyhorse-1.1", label: "Alibaba: HappyHorse 1.1", type: "video",
      mode: ["text", "endFrameOptional", ["imageReference:9"]], separateFrameModes: true,
      imageRatios: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9", "9:21"], audio: true,
      durationResolutionMap: [{ duration: [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15], resolution: ["720p", "1080p"] }],
    },
    {
      id: "alibaba/happyhorse-1.0", label: "Alibaba: HappyHorse 1.0", type: "video",
      mode: ["text", "endFrameOptional", ["imageReference:9"]], separateFrameModes: true,
      imageRatios: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9", "9:21"], audio: true,
      durationResolutionMap: [{ duration: [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15], resolution: ["720p", "1080p"] }],
    },
    {
      id: "x-ai/grok-imagine-video", label: "SpaceXSI: Grok Imagine Video", type: "video",
      mode: ["text", "endFrameOptional", ["imageReference:7", "videoReference:1"]], separateFrameModes: true,
      imageRatios: ["16:9", "9:16", "1:1", "4:3", "3:4", "3:2", "2:3", "21:9", "5:2"], audio: "optional",
      durationResolutionMap: [{ duration: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15], resolution: ["480p", "720p"] }],
      openRouterGenerateTask: true,
      openRouterVideoTasks: ["edit", "extend"],
      rules: [{ type: "select", field: "openRouterVideoTask", title: "视频任务", value: "generate", options: [
        { label: "生成视频", value: "generate" }, { label: "编辑原视频", value: "edit" }, { label: "延长原视频", value: "extend" },
      ] }],
    },
    {
      id: "google/veo-3.1-fast", label: "Google: Veo 3.1 Fast", type: "video",
      mode: ["text", "endFrameOptional", "startFrameOptional", "startEndRequired"], separateFrameModes: true,
      imageRatios: ["16:9", "9:16"], audio: "optional",
      durationResolutionMap: [{ duration: [4, 6, 8], resolution: ["720p", "1080p", "4K"] }],
    },
    {
      id: "google/veo-3.1-lite", label: "Google: Veo 3.1 Lite", type: "video",
      mode: ["text", "endFrameOptional", "startFrameOptional", "startEndRequired"], separateFrameModes: true,
      imageRatios: ["16:9", "9:16"], audio: "optional",
      durationResolutionMap: [{ duration: [4, 6, 8], resolution: ["720p", "1080p"] }],
    },
    {
      id: "minimax/hailuo-2.3", label: "MiniMax: Hailuo 2.3", type: "video",
      mode: ["text", "endFrameOptional"], separateFrameModes: true,
      imageRatios: ["16:9"], audio: false,
      durationResolutionMap: [{ duration: [6, 10], resolution: ["1080p"] }],
    },
    {
      id: "bytedance/seedance-2.0-fast", label: "ByteDance: Seedance 2.0 Fast", type: "video",
      mode: ["text", "endFrameOptional", "startFrameOptional", "startEndRequired", ["imageReference:9", "videoReference:3", "audioReference:3"]], separateFrameModes: true,
      imageRatios: ["1:1", "3:4", "9:16", "4:3", "16:9", "21:9", "9:21"], audio: "optional",
      durationResolutionMap: [{ duration: [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15], resolution: ["480p", "720p"] }],
    },
    {
      id: "bytedance/seedance-2.0", label: "ByteDance: Seedance 2.0", type: "video",
      mode: ["text", "endFrameOptional", "startFrameOptional", "startEndRequired", ["imageReference:9", "videoReference:3", "audioReference:3"]], separateFrameModes: true,
      imageRatios: ["1:1", "3:4", "9:16", "4:3", "16:9", "21:9", "9:21"], audio: "optional",
      durationResolutionMap: [{ duration: [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15], resolution: ["480p", "720p", "1080p", "4K"] }],
    },
    {
      id: "google/veo-3.1", label: "Google: Veo 3.1", type: "video",
      mode: ["text", "endFrameOptional", "startFrameOptional", "startEndRequired"], separateFrameModes: true,
      imageRatios: ["16:9", "9:16"], audio: "optional",
      durationResolutionMap: [{ duration: [4, 6, 8], resolution: ["720p", "1080p", "4K"] }],
    },
    {
      id: "heygen/heygen-avatar-6-turbo", label: "HeyGen: Avatar 6 Turbo", type: "video",
      mode: [["imageReference:1", "videoReference:1", "audioReference:1"]], requirePrompt: false,
      requiredReferences: { audio: 1, anyOf: ["image", "video"] }, imageRatios: [], videoResolutions: ["1080p", "2K"],
    },
    {
      id: "heygen/heygen-avatar-6", label: "HeyGen: Avatar 6", type: "video",
      mode: [["imageReference:1", "videoReference:1", "audioReference:1"]], requirePrompt: false,
      requiredReferences: { audio: 1, anyOf: ["image", "video"] }, imageRatios: [], videoResolutions: ["1080p", "2K"],
    },
    {
      id: "black-forest-labs/flux-video-edit", label: "Black Forest Labs: FLUX Video Edit", type: "video",
      mode: [["videoReference:1"]], requirePrompt: true, requiredReferences: { video: 1 },
      openRouterRequiresHttps: true, imageRatios: [], videoResolutions: [], openRouterEditTask: true,
    },
    {
      id: "heygen/avatar-iv", label: "HeyGen: Avatar IV", type: "video",
      mode: [["imageReference:1", "audioReference:1"]], requirePrompt: false, requiredReferences: { image: 1, audio: 1 },
      openRouterRequiresHttps: true, imageRatios: ["16:9", "9:16", "1:1"], videoResolutions: ["720p", "1080p"],
    },
    {
      id: "black-forest-labs/flux-video-upscale", label: "Black Forest Labs: FLUX Video Upscale", type: "video",
      mode: [["videoReference:1"]], requirePrompt: false, requiredReferences: { video: 1 },
      openRouterRequiresHttps: true, imageRatios: [], videoResolutions: [],
      rules: [
        { type: "inputNumber", field: "upscaleFactor", title: "超分倍数", value: 2, props: { min: 1.5, max: 3, step: 0.1 } },
        { type: "switch", field: "creativeUpscale", title: "创意超分", value: false },
      ],
    },
    {
      id: "runway/aleph-2", label: "Runway: Aleph 2.0", type: "video",
      mode: [["videoReference:1"]], requirePrompt: true, requiredReferences: { video: 1 },
      openRouterRequiresHttps: true, imageRatios: ["16:9", "4:3", "3:2", "1:1", "2:3", "3:4", "9:16", "21:9"], videoResolutions: [],
    },
  ] as OpenRouterModel[],
  async generateVideo(this: Context, request) {
    const apiKey = authorizedKey(this);
    const model = (this.models ?? []).find(item => item.id === request.model && item.type === "video");
    if (!model) rejected("OpenRouter 视频模型未在当前供应商配置中启用");
    const submission = buildSubmission(model, request);
    const body = JSON.stringify(submission);
    if (Buffer.byteLength(body) > maxMediaBytes) rejected("OpenRouter 请求体不能超过 100 MB，请缩小引用素材");
    if (!this.saveTaskData) rejected("OpenRouter 视频需要支持持久化的媒体任务", 409);
    await this.saveTaskData({ kind: openRouterVideoProviderId, state: "submitting" });
    const response = await this.tool.fetch(videosUrl, {
      method: "POST", body, redirect: "error", signal: withTimeout(this.signal, 45_000),
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    });
    if (!response.ok) {
      const result = object(await response.json().catch(() => undefined));
      const error = object(result.error);
      const message = this.tool.errorMessage(error) || `HTTP ${response.status}`;
      if (error.code === response.status && [400, 401, 402, 403, 404, 409, 413, 429].includes(response.status)) {
        rejected(`OpenRouter 提交失败：${message}`, response.status);
      }
      throw new Error(`OpenRouter 提交结果未知：${message}`);
    }
    const result = object(await response.json());
    if (!isJobId(result.id)) throw new Error("OpenRouter 提交结果缺少有效任务 ID");
    const job = {
      taskId: result.id, pollingUrl: validatedJobUrl(result.polling_url, result.id).href,
    };
    await this.saveTaskData({ kind: openRouterVideoProviderId, state: "accepted", ...job });
    return poll(this, apiKey, job);
  },
  async resumeTask(data) {
    const { taskId, pollingUrl } = data;
    if (data.kind !== openRouterVideoProviderId || data.state !== "accepted" || !isJobId(taskId)
      || typeof pollingUrl !== "string") {
      throw new Error("OpenRouter 缺少已接单的任务 ID，请核对供应商任务");
    }
    return poll(this, authorizedKey(this), { taskId, pollingUrl });
  },
} satisfies ProviderDefinition<typeof rules>;
