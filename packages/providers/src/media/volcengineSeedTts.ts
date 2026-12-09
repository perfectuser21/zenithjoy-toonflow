/// <reference path="../../types.d.ts" />

const rules = [
  { type: "input", field: "apiKey", title: "API Key", value: "" as string, props: { type: "password", showPassword: true } },
] as const;

const endpoint = "https://voice.cn-beijing.volces.com/api/v3/text-to-speech";
const modelId = "doubao-seed-tts-3.0";

function requireText(value: unknown, name: string) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${name}不能为空`);
  return value.trim();
}

function ratio(value: number | undefined, name: string) {
  if (value === undefined) return undefined;
  if (!Number.isFinite(value) || value < 0.5 || value > 2) throw new Error(`${name}超出火山语音合成支持范围`);
  return value;
}

function parseAudio(body: string) {
  const chunks: Uint8Array[] = [];
  let completed = false;
  for (const line of body.split("\n").map(value => value.trim()).filter(Boolean)) {
    let message: unknown;
    try { message = JSON.parse(line); } catch { throw new Error("火山语音合成响应格式无效"); }
    if (!message || typeof message !== "object") throw new Error("火山语音合成响应格式无效");
    const { event, audio, reason, message: detail } = message as { event?: unknown; audio?: unknown; reason?: unknown; message?: unknown };
    if (event === "final" && reason === "TTS_STREAM_FINAL_REASON_CLOSED") completed = true;
    else if (event === "error") throw new Error(typeof detail === "string" && detail.trim() ? detail : "火山语音合成失败");
    if (event === "audio" && typeof audio === "string" && audio) {
      if (!/^[A-Za-z0-9+/]+={0,2}$/.test(audio)) throw new Error("火山语音合成返回的音频分片无效");
      chunks.push(Buffer.from(audio, "base64"));
    }
  }
  if (!completed || !chunks.length) throw new Error("火山语音合成结果不完整");
  return Buffer.concat(chunks);
}

export default {
  id: "volcengineSeedTts",
  label: "火山豆包语音合成",
  version: "1.0.0",
  readme: "使用火山豆包 Seed-TTS 3.0 官方预设音色合成文案配音。声音复刻仍由独立的已授权适配器提供。",
  rules,
  models: [{
    id: "doubao-seed-tts-3.0",
    label: "豆包 Seed-TTS 3.0",
    type: "audio",
    voices: [
      { title: "团子 3.0", voice: "multi_female_tuanzi_v3_uranus_bigtts" },
      { title: "小天 3.0", voice: "multi_male_taocheng_v3_uranus_bigtts" },
      { title: "云舟 3.0", voice: "multi_male_m191_v3_uranus_bigtts" },
      { title: "知性女声 3.0", voice: "multi_female_zhixingnv_v3_uranus_bigtts" },
    ],
  }],
  async generateAudio(request) {
    if (request.model !== modelId) throw new Error("火山语音合成不支持所选模型");
    if (request.audios?.length) {
      throw Object.assign(new Error("克隆音色尚未接入服务端授权档案与可用供应商，请改用预设音色"), { status: 403 });
    }
    if (request.images?.length) throw new Error("火山语音合成不支持图片参考");
    if (request.format && request.format !== "mp3") throw new Error("火山语音合成当前仅支持 MP3 输出");
    const apiKey = requireText(this.config.apiKey, "API Key");
    const text = requireText(request.text ?? request.prompt, "配音文本");
    const speedRatio = ratio(request.speed, "语速");
    const volumeRatio = request.volume === undefined ? undefined : ratio(10 ** (request.volume / 20), "音量");
    if (request.pitch !== undefined && (!Number.isInteger(request.pitch) || request.pitch < -12 || request.pitch > 12)) throw new Error("音调超出火山语音合成支持范围");
    const voice = request.voice?.trim() || "multi_female_tuanzi_v3_uranus_bigtts";
    const voices = ["multi_female_tuanzi_v3_uranus_bigtts", "multi_male_taocheng_v3_uranus_bigtts", "multi_male_m191_v3_uranus_bigtts", "multi_female_zhixingnv_v3_uranus_bigtts"];
    if (!voices.includes(voice)) throw new Error("请选择受支持的火山豆包预设音色");
    const response = await this.tool.fetch(`${endpoint}/${encodeURIComponent(voice)}/streaming`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Api-Key": apiKey, "X-Request-Id": this.tool.randomUUID() },
      body: JSON.stringify({
        text, model_id: modelId, language_code: request.language ?? "auto",
        output_format: { format: "mp3", sample_rate: request.sampleRate ?? 24000, bit_rate: 64000 },
        voice_settings: { ...(speedRatio === undefined ? {} : { speed: speedRatio }),
          ...(volumeRatio === undefined ? {} : { volume: volumeRatio }), ...(request.pitch === undefined ? {} : { pitch: request.pitch }) },
      }),
      redirect: "error",
      signal: this.signal,
    });
    if (!response.ok) throw Object.assign(new Error(`火山语音合成请求失败 HTTP ${response.status}`), { status: response.status });
    const audio = parseAudio(await response.text());
    return [{ type: "base64", data: audio.toString("base64"), mimeType: "audio/mpeg", mediaType: "audio" }];
  },
} satisfies ProviderDefinition<typeof rules>;
