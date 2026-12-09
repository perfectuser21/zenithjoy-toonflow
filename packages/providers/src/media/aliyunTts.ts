/// <reference path="../../types.d.ts" />

const rules = [
  { type: "input", field: "apiKey" as const, title: "阿里云百炼 API Key", value: "", props: { type: "password", showPassword: true, autocomplete: "off" } },
  { type: "input", field: "baseUrl" as const, title: "服务地址", value: "https://dashscope.aliyuncs.com", props: { placeholder: "https://dashscope.aliyuncs.com" } },
] as const;

type Context = ProviderContext<ProviderConfig<typeof rules>>;
const audioModelIds = ["qwen-audio-3.1-tts-plus", "qwen-audio-3.1-tts-flash"];
const beijingAudioOrigin = "http://dashscope-result-bj.oss-cn-beijing.aliyuncs.com";

function configuration(context: Context) {
  const apiKey = context.config.apiKey.trim();
  if (!apiKey) throw new Error("请先配置阿里云百炼 API Key");
  let url: URL;
  try { url = new URL(context.config.baseUrl.trim()); } catch { throw new Error("阿里云服务地址无效"); }
  const legacy = ["dashscope.aliyuncs.com", "dashscope-intl.aliyuncs.com", "dashscope-us.aliyuncs.com"];
  const workspace = /^[a-z0-9-]+\.(cn-beijing|ap-southeast-1|ap-northeast-1|eu-central-1|us-east-1|cn-hongkong)\.maas\.aliyuncs\.com$/;
  if (url.protocol !== "https:" || url.username || url.password || url.port || url.search || url.hash
    || !["/", "/api/v1", "/api/v1/"].includes(url.pathname)
    || (!legacy.includes(url.hostname) && !workspace.test(url.hostname))) {
    throw new Error("服务地址须为阿里云官方 HTTPS 地址，并与密钥所属地域一致");
  }
  return { apiKey, baseUrl: url.origin };
}

function signalFor(context: ProviderContext, milliseconds: number) {
  return AbortSignal.any([AbortSignal.timeout(milliseconds), ...(context.signal ? [context.signal] : [])]);
}

async function requestJson(context: Context, url: string, init: RequestInit): Promise<Record<string, any>> {
  try {
    const response = await context.tool.fetch(url, { ...init, redirect: "error" });
    const data: unknown = await response.json().catch(() => null);
    if (!response.ok || !data || typeof data !== "object" || "code" in data && data.code) {
      throw new Error(`阿里云请求失败（HTTP ${response.status}）：${context.tool.errorMessage(data)}`);
    }
    return data as Record<string, any>;
  } catch (error) {
    if (context.signal?.aborted) throw new Error("已停止等待，已提交的远端任务可能仍在运行");
    throw new Error(context.tool.errorMessage(error));
  }
}

export default {
  id: "aliyunTts",
  label: "阿里云百炼语音合成",
  version: "1.0.0",
  readme: "使用阿里云百炼 Qwen Audio 3.1 合成 WAV 配音，支持预设音色和工作区内已经授权的专属音色。",
  rules,
  models: [
    { id: "qwen-audio-3.1-tts-plus", label: "Qwen Audio 3.1 TTS Plus", type: "audio", voices: [
      { title: "龙安灵心", voice: "longanlingxin_v3.1" }, { title: "龙安欢", voice: "longanhuan_v3.1" },
      { title: "龙安风月", voice: "longanfengyue_v3.1" },
    ] },
    { id: "qwen-audio-3.1-tts-flash", label: "Qwen Audio 3.1 TTS Flash", type: "audio", voices: [
      { title: "龙安灵心", voice: "longanlingxin_v3.1" }, { title: "龙安欢", voice: "longanhuan_v3.1" },
      { title: "龙安风月", voice: "longanfengyue_v3.1" }, { title: "徐南川", voice: "xunanchuan_v3.1" },
    ] },
  ],
  async generateAudio(request) {
    if (!audioModelIds.includes(request.model)) throw new Error("请选择 Qwen Audio 3.1 TTS 模型");
    const text = request.text ?? request.prompt;
    if (typeof text !== "string" || !text.trim()) throw new Error("请填写配音文本");
    if (request.audios?.length || request.images?.length) throw new Error("Qwen Audio 3.1 系统音色不支持参考素材");
    if (request.format && request.format !== "wav") throw new Error("Qwen Audio 3.1 当前仅支持 WAV 输出");
    if (request.volume !== undefined || request.other && Object.keys(request.other).length) throw new Error("Qwen Audio 3.1 当前适配不支持音量或额外参数");
    const sampleRate = request.sampleRate ?? 24000;
    if (![8000, 16000, 22050, 24000, 44100, 48000].includes(sampleRate)) throw new Error("Qwen Audio 3.1 不支持所选采样率");
    if (request.speed !== undefined && (!Number.isFinite(request.speed) || request.speed < 0.5 || request.speed > 2)) throw new Error("Qwen Audio 3.1 语速须为 0.5～2");
    if (request.pitch !== undefined && (!Number.isFinite(request.pitch) || request.pitch < -12 || request.pitch > 12)) throw new Error("Qwen Audio 3.1 音调须为 -12～12 半音");
    const voice = request.voice?.trim();
    const voices = request.model.endsWith("plus")
      ? ["longanlingxin_v3.1", "longanhuan_v3.1", "longanfengyue_v3.1"]
      : ["longanlingxin_v3.1", "longanhuan_v3.1", "longanfengyue_v3.1", "xunanchuan_v3.1"];
    const authorizedVoice = request.authorizedVoice?.kind === "custom";
    const supportedVoice = voice && (authorizedVoice
      ? voice.startsWith(`${request.model}-`) && /^[A-Za-z0-9_-]{1,160}$/.test(voice.slice(request.model.length + 1))
      : voices.includes(voice));
    if (!supportedVoice) throw new Error("请选择此模型支持的 Qwen Audio 音色");
    const { apiKey, baseUrl } = configuration(this);
    const data = await requestJson(this, `${baseUrl}/api/v1/services/audio/tts/SpeechSynthesizer`, {
      method: "POST", signal: signalFor(this, 5 * 60 * 1000),
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: request.model, input: { text: text.trim(), voice, format: "wav", sample_rate: sampleRate,
        ...(request.speed === undefined ? {} : { rate: request.speed }),
        ...(request.pitch === undefined ? {} : { pitch: 2 ** (request.pitch / 12) }) } }),
    });
    const output = data.output;
    const audio = output?.audio;
    if (audio && typeof audio === "object" && typeof audio.url === "string") {
      let url: URL;
      try { url = new URL(audio.url); } catch { throw new Error("阿里云返回的音频地址无效"); }
      if (url.origin === beijingAudioOrigin) {
        url.protocol = "https:";
      }
      if (url.protocol !== "https:" || url.username || url.password) throw new Error("阿里云返回的音频地址无效");
      return [{ mediaType: "audio", type: "url", url: url.href, mimeType: "audio/wav" }];
    }
    if (audio && typeof audio === "object" && typeof audio.data === "string" && /^[A-Za-z0-9+/]+={0,2}$/.test(audio.data)) {
      return [{ mediaType: "audio", type: "base64", data: audio.data, mimeType: "audio/wav" }];
    }
    throw new Error("阿里云未返回有效音频");
  },
} satisfies ProviderDefinition<typeof rules>;
