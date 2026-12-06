/// <reference path="../../types.d.ts" />

const rules = [
  { type: "input", field: "apiKey", title: "API Key", value: "" as string, props: { type: "password", showPassword: true } },
  { type: "input", field: "endpoint", title: "合成地址", value: "https://openspeech.bytedance.com/api/v3/tts/unidirectional" as string },
] as const;

const modelId = "seed-tts-2.0-standard";

function failed(message: string, status?: number): never {
  throw Object.assign(new Error(message), { code: "MEDIA_TASK_FAILED", ...(status === undefined ? {} : { status }) });
}

function requestId() {
  const hex = `${Date.now().toString(16).padStart(12, "0")}${Math.random().toString(16).slice(2).padEnd(20, "0")}`.slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20)}`;
}

function endpoint(value: unknown) {
  if (typeof value !== "string") throw new Error("请配置火山语音合成地址");
  const url = URL.parse(value);
  const loopback = url && ["127.0.0.1", "localhost", "::1"].includes(url.hostname);
  if (!url || url.username || url.password || url.search || url.hash
    || !loopback && (url.protocol !== "https:" || url.hostname !== "openspeech.bytedance.com")) {
    throw new Error("火山语音合成地址无效");
  }
  return url;
}

function audio(body: string) {
  const chunks: Uint8Array[] = [];
  let completed = false;
  for (const line of body.split("\n").map(value => value.trim()).filter(Boolean)) {
    let message: unknown;
    try { message = JSON.parse(line); }
    catch { throw new Error("火山语音合成响应格式无效"); }
    if (!message || typeof message !== "object") throw new Error("火山语音合成响应格式无效");
    const { code, data } = message as { code?: unknown; data?: unknown };
    if (code === 20000000) completed = true;
    else if (typeof code === "number" && code !== 0) failed("火山语音合成失败");
    if (typeof data === "string" && data) chunks.push(Buffer.from(data, "base64"));
  }
  if (!chunks.length || !completed) throw new Error("火山语音合成结果不完整");
  const pcm = Buffer.concat(chunks);
  const wav = Buffer.alloc(44 + pcm.length);
  wav.write("RIFF", 0); wav.writeUInt32LE(36 + pcm.length, 4); wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(24000, 24);
  wav.writeUInt32LE(48000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write("data", 36);
  wav.writeUInt32LE(pcm.length, 40); pcm.copy(wav, 44);
  return wav;
}

export default {
  id: "volcengine",
  label: "火山豆包声音复刻",
  version: "1.0.0",
  readme: "使用火山豆包声音复刻 2.0 已就绪的授权音色合成 WAV 音频。",
  rules,
  models: [{ id: "seed-tts-2.0-standard", label: "声音复刻 2.0", type: "audio" }],
  async generateAudio(request) {
    if (request.model !== modelId || !request.text?.trim() || !request.voice?.trim()) throw new Error("火山克隆音色合成参数无效");
    const apiKey = typeof this.config.apiKey === "string" && this.config.apiKey.trim();
    if (!apiKey) throw new Error("请配置火山语音合成 API Key");
    await this.saveTaskData?.({ kind: "volcengineVoiceClone", state: "submitting" });
    const response = await this.tool.fetch(endpoint(this.config.endpoint), {
      method: "POST",
      signal: this.signal,
      headers: {
        "Content-Type": "application/json",
        "X-Api-Key": apiKey,
        "X-Api-Resource-Id": "seed-icl-2.0",
        "X-Api-Request-Id": requestId(),
      },
      body: JSON.stringify({ req_params: { text: request.text, model: modelId, speaker: request.voice,
        audio_params: { format: "pcm", sample_rate: 24000 } } }),
    });
    const body = await response.text();
    if (!response.ok) {
      if (response.status >= 400 && response.status < 500 && response.status !== 408) {
        failed(`火山语音合成请求失败 HTTP ${response.status}`, response.status);
      }
      throw Object.assign(new Error(`火山语音合成请求失败 HTTP ${response.status}`), { status: 502 });
    }
    return [{ type: "base64", data: audio(body).toString("base64"), mimeType: "audio/wav", mediaType: "audio" }];
  },
} satisfies ProviderDefinition<typeof rules>;
