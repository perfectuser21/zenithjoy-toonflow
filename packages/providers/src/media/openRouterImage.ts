/// <reference path="../../types.d.ts" />

const rules = [
  { type: "input", field: "apiKey", title: "OpenRouter API Key", value: "" as string, props: { type: "password", showPassword: true } },
] as const;

export const openRouterImageProviderId = "openRouterImage";
export const openRouterImageModelsUrl = "https://openrouter.ai/api/v1/models";
const maxReferenceImages = 8;
const maxEncodedBytes = 20 * 1024 * 1024;

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? Object.fromEntries(Object.entries(value)) : {};
}

export function parseOpenRouterImageModels(value: unknown): ProviderModel[] {
  const data = Array.isArray(object(value).data) ? object(value).data as unknown[] : [];
  return data.flatMap(item => {
    const model = object(item);
    const architecture = object(model.architecture);
    const modalities = Array.isArray(architecture.output_modalities) ? architecture.output_modalities : [];
    if (typeof model.id !== "string" || !modalities.includes("image")) return [];
    return [{ id: model.id, label: typeof model.name === "string" ? model.name : model.id, type: "image",
      mode: ["text", "singleImage", "multiReference"], maxReferenceImages } satisfies ProviderModel];
  });
}

function referenceImage(input: MediaInput) {
  if (input.type === "url") {
    const url = URL.parse(input.url);
    if (!url || url.protocol !== "https:" || url.username || url.password || url.hash) throw new Error("OpenRouter 参考图须为安全的 HTTPS 地址");
    return url.href;
  }
  if (!/^image\/(?:png|jpeg|webp)$/.test(input.mimeType)) throw new Error("OpenRouter 参考图须为 PNG、JPEG 或 WebP");
  const data = input.type === "base64" ? input.data : Buffer.from(input.data).toString("base64");
  if (!data.length || data.length > maxEncodedBytes) throw new Error("OpenRouter 参考图为空或过大");
  return `data:${input.mimeType};base64,${data}`;
}

export default {
  id: openRouterImageProviderId,
  label: "OpenRouter 图片",
  version: "1.0.0",
  readme: "通过 OpenRouter 图像模型生成或编辑图片，模型目录按当前 API Key 动态刷新。",
  modelsUrl: openRouterImageModelsUrl,
  rules,
  models: [{ id: "google/gemini-3.1-flash-image", label: "Gemini 3.1 Flash Image", type: "image",
    mode: ["text", "singleImage", "multiReference"], maxReferenceImages }],
  async generateImage(request) {
    const apiKey = typeof this.config.apiKey === "string" && this.config.apiKey.trim();
    if (!apiKey) throw new Error("请填写 OpenRouter API Key");
    if (!request.prompt.trim()) throw new Error("OpenRouter 图片提示词不能为空");
    if (request.mask || (request.n !== undefined && request.n !== 1)) throw new Error("OpenRouter 图片每次生成一张，暂不支持蒙版");
    const images = (request.images ?? []).map(referenceImage);
    if (images.length > maxReferenceImages || images.reduce((size, image) => size + image.length, 0) > maxEncodedBytes) {
      throw new Error(`OpenRouter 图片最多使用 ${maxReferenceImages} 张且总编码不超过 20 MiB`);
    }
    const content = [{ type: "text", text: request.prompt.trim() },
      ...images.map(imageUrl => ({ type: "image_url", image_url: { url: imageUrl } }))];
    const response = await this.tool.fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST", headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: request.model, messages: [{ role: "user", content }], modalities: ["image", "text"] }),
      redirect: "error", signal: this.signal,
    });
    const result: unknown = await response.json().catch(() => undefined);
    if (!response.ok) throw Object.assign(new Error(this.tool.errorMessage(result) || `OpenRouter 图片请求失败 HTTP ${response.status}`), { status: response.status });
    const choices = object(result).choices;
    const message = object(object(Array.isArray(choices) ? choices[0] : undefined).message);
    const outputs = Array.isArray(message.images) ? message.images : [];
    const assets: MediaAsset[] = [];
    for (const item of outputs) {
      const value = object(object(item).image_url).url;
      if (typeof value !== "string") continue;
      if (value.startsWith("data:image/")) {
        const match = /^data:(image\/(?:png|jpeg|webp));base64,([a-z0-9+/]+={0,2})$/i.exec(value);
        if (match && match[2].length <= 32 * 1024 * 1024) {
          assets.push({ type: "base64", mediaType: "image", mimeType: match[1], data: match[2] });
        }
        continue;
      }
      const url = URL.parse(value);
      if (url?.protocol === "https:" && !url.username && !url.password && !url.hash) {
        assets.push({ type: "url", mediaType: "image", mimeType: "image/*", url: url.href });
      }
    }
    if (!assets.length) throw new Error("OpenRouter 没有返回有效图片");
    return assets;
  },
} satisfies ProviderDefinition<typeof rules>;
