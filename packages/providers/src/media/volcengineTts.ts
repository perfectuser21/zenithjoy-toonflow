/// <reference path="../../types.d.ts" />

const rules = [
  { type: "input", field: "appId", title: "App ID", value: "" as string },
  { type: "input", field: "accessKey", title: "Access Key", value: "" as string, props: { type: "password", showPassword: true } },
] as const;

const endpoint = "https://openspeech.bytedance.com/api/v1/tts";

function requireText(value: unknown, name: string) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${name}不能为空`);
  return value.trim();
}

function ratio(value: number | undefined, convert: (value: number) => number, name: string) {
  if (value === undefined) return undefined;
  const result = convert(value);
  if (!Number.isFinite(result) || result < 0.1 || result > 3) throw new Error(`${name}超出火山语音合成支持范围`);
  return result;
}

export default {
  id: "volcengineTts",
  label: "火山引擎语音合成",
  version: "1.0.0",
  readme: "使用火山引擎预设音色合成文案配音。当前不支持声音克隆。",
  rules,
  models: [{
    id: "volcanoTts",
    label: "火山预设语音合成",
    type: "audio",
    voices: [
      { title: "通用女声", voice: "BV001_streaming" },
      { title: "通用男声", voice: "BV002_streaming" },
    ],
  }],
  async generateAudio(request) {
    if (request.model !== "volcanoTts") throw new Error("火山语音合成不支持所选模型");
    if (request.audios?.length) {
      throw Object.assign(new Error("克隆音色尚未接入服务端授权档案与可用供应商，请改用预设音色"), { status: 403 });
    }
    if (request.images?.length) throw new Error("火山语音合成不支持图片参考");
    if (request.format && request.format !== "mp3") throw new Error("火山语音合成当前仅支持 mp3 输出");
    const appId = requireText(this.config.appId, "App ID");
    const accessKey = requireText(this.config.accessKey, "Access Key");
    const text = requireText(request.text ?? request.prompt, "配音文本");
    const speedRatio = ratio(request.speed, value => value, "语速");
    const volumeRatio = ratio(request.volume, value => 10 ** (value / 20), "音量");
    const pitchRatio = ratio(request.pitch, value => 2 ** (value / 12), "音调");
    const response = await this.tool.fetch(endpoint, {
      method: "POST",
      headers: { Authorization: `Bearer; ${accessKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        app: { appid: appId, token: accessKey, cluster: "volcano_tts" },
        user: { uid: "toonflow" },
        audio: {
          voice_type: request.voice?.trim() || "BV001_streaming",
          encoding: "mp3",
          ...(speedRatio === undefined ? {} : { speed_ratio: speedRatio }),
          ...(volumeRatio === undefined ? {} : { volume_ratio: volumeRatio }),
          ...(pitchRatio === undefined ? {} : { pitch_ratio: pitchRatio }),
          ...(request.sampleRate === undefined ? {} : { rate: request.sampleRate }),
        },
        request: { reqid: this.tool.randomUUID(), text, operation: "query" },
      }),
      redirect: "error",
      signal: this.signal,
    });
    if (!response.ok) throw Object.assign(new Error(`火山语音合成请求失败 HTTP ${response.status}`), { status: response.status });
    const payload: unknown = await response.json();
    if (!payload || typeof payload !== "object") throw new Error("火山语音合成响应无效");
    const result = payload as { code?: unknown; message?: unknown; data?: unknown };
    if (result.code !== 3000) {
      throw new Error(typeof result.message === "string" && result.message.trim() ? result.message : "火山语音合成失败");
    }
    if (typeof result.data !== "string" || !result.data.length) throw new Error("火山语音合成未返回音频");
    return [{ type: "base64", data: result.data, mimeType: "audio/mpeg", mediaType: "audio" }];
  },
} satisfies ProviderDefinition<typeof rules>;
