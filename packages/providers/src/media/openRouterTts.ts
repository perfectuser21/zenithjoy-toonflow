/// <reference path="../../types.d.ts" />

const rules = [
  { type: "input", field: "apiKey", title: "OpenRouter API Key", value: "" as string, props: { type: "password", showPassword: true } },
] as const;

const modelOptions = {
  "qwen/qwen-audio-3.1-tts-flash": { format: "mp3", voices: ["longanhuan_v3.1", "longanlingxin_v3.1", "longanfengyue_v3.1", "xunanchuan_v3.1"] },
  "google/gemini-3.8-flash-tts": { format: "wav", voices: ["Kore", "Puck", "Charon", "Fenrir", "Leda", "Orus", "Zephyr"] },
  "mistralai/voxtral-mini-tts-3-0": { format: "mp3", voices: ["en_paul_neutral", "en_paul_happy", "gb_oliver_neutral", "fr_marie_neutral"] },
} as const;

function requireText(value: unknown, name: string) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${name}不能为空`);
  return value.trim();
}

export default {
  id: "openRouterTts",
  label: "OpenRouter TTS",
  version: "1.0.0",
  readme: "通过 OpenRouter Audio Speech 接口使用千问、Google 与 Mistral 的预设音色。",
  rules,
  models: [
    { id: "elevenlabs/scribe-v2", label: "ElevenLabs Scribe v2 说话人识别", type: "audio" },
    { id: "qwen/qwen-audio-3.1-tts-flash", label: "Qwen Audio 3.1 TTS Flash", type: "audio", voices: [
      { title: "龙安欢", voice: "longanhuan_v3.1" },
      { title: "龙安灵心", voice: "longanlingxin_v3.1" },
      { title: "龙安风月", voice: "longanfengyue_v3.1" },
      { title: "徐南川", voice: "xunanchuan_v3.1" },
    ] },
    { id: "google/gemini-3.8-flash-tts", label: "Gemini 3.8 Flash TTS", type: "audio", voices: [
      { title: "Kore", voice: "Kore" },
      { title: "Puck", voice: "Puck" },
      { title: "Charon", voice: "Charon" },
      { title: "Fenrir", voice: "Fenrir" },
      { title: "Leda", voice: "Leda" },
      { title: "Orus", voice: "Orus" },
      { title: "Zephyr", voice: "Zephyr" },
    ] },
    { id: "mistralai/voxtral-mini-tts-3-0", label: "Voxtral TTS 3", type: "audio", voices: [
      { title: "Paul（中性）", voice: "en_paul_neutral" },
      { title: "Paul（愉快）", voice: "en_paul_happy" },
      { title: "Oliver（中性）", voice: "gb_oliver_neutral" },
      { title: "Marie（中性）", voice: "fr_marie_neutral" },
    ] },
  ],
  async generateAudio(request) {
    const options = modelOptions[request.model as keyof typeof modelOptions];
    if (!options) throw new Error("OpenRouter 不支持所选语音模型");
    if (request.audios?.length || request.images?.length) throw new Error("OpenRouter 预设音色不支持参考素材");
    if (request.speed !== undefined && (!Number.isFinite(request.speed) || request.speed < 0.25 || request.speed > 4)) throw new Error("OpenRouter 语速须为 0.25～4");
    if (request.volume !== undefined || request.pitch !== undefined || request.other && Object.keys(request.other).length) throw new Error("OpenRouter 当前适配不支持音量、音调或额外参数");
    const voice = requireText(request.voice, "音色");
    if (!(options.voices as readonly string[]).includes(voice)) throw new Error("所选音色不适用于该 OpenRouter 模型");
    const format = request.format ?? options.format;
    if (format !== options.format) throw new Error(`所选 OpenRouter 模型仅支持 ${options.format.toUpperCase()} 输出`);
    const apiKey = requireText(this.config.apiKey, "OpenRouter API Key");
    const response = await this.tool.fetch("https://openrouter.ai/api/v1/audio/speech", {
      method: "POST", redirect: "error", signal: this.signal,
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", Accept: format === "mp3" ? "audio/mpeg" : "audio/wav" },
      body: JSON.stringify({ model: request.model, input: requireText(request.text ?? request.prompt, "配音文本"), voice,
        response_format: format, ...(request.speed === undefined ? {} : { speed: request.speed }) }),
    });
    if (!response.ok) throw Object.assign(new Error(`OpenRouter 语音合成请求失败 HTTP ${response.status}`), { status: response.status });
    const contentType = response.headers.get("content-type")?.split(";", 1)[0].toLowerCase();
    const expected = format === "mp3" ? ["audio/mpeg", "audio/mp3"] : ["audio/wav", "audio/x-wav", "application/octet-stream"];
    if (!contentType || !expected.includes(contentType)) throw new Error("OpenRouter 返回的音频类型无效");
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (!bytes.length || bytes.length > 100 * 1024 * 1024) throw new Error("OpenRouter 返回的音频为空或过大");
    return [{ mediaType: "audio", type: "base64", data: Buffer.from(bytes).toString("base64"), mimeType: format === "mp3" ? "audio/mpeg" : "audio/wav" }];
  },
} satisfies ProviderDefinition<typeof rules>;
