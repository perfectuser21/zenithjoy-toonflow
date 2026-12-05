#!/usr/bin/env bash
set -euo pipefail

repoRoot="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../.." && pwd)"
cd "$repoRoot"

bun -e '
  import { audioGenerationSchema } from "./apps/server/src/utils/media/schemas.ts";
  import volcengineTts from "./packages/providers/src/media/volcengineTts.ts";

  const request = {
    providerId: "volcengineTts",
    modelId: "volcanoTts",
    prompt: "温暖自然",
    text: "第一段正式配音",
    audios: [{ path: "assets/voice.wav", mimeType: "audio/wav", text: "授权样本原文" }],
    voice: "BV001_streaming",
    outputDirectory: "assets/generated/scriptVoice",
  };
  const parsed = audioGenerationSchema.safeParse(request);
  if (!parsed.success) throw new Error(`正式脚本音频请求仍被拒绝：${parsed.error.message}`);
  if (parsed.data.text !== request.text || parsed.data.audios?.[0]?.text !== request.audios[0].text) {
    throw new Error("脚本文本或参考音频转写未穿过正式请求边界");
  }
  if (audioGenerationSchema.safeParse({ ...request, authorized: true }).success) {
    throw new Error("未知的客户端授权字段不应被正式请求边界接受");
  }

  let upstreamRequests = 0;
  const context = {
    config: { appId: "app-id", accessKey: "access-key" },
    tool: { randomUUID: () => "00000000-0000-4000-8000-000000000000", fetch: async (_url: string, init: RequestInit) => {
      upstreamRequests++;
      const body = JSON.parse(String(init.body));
      if (body.request.text !== request.text || body.audio.voice_type !== request.voice) {
        throw new Error("预设 TTS 请求没有保留脚本文本或音色");
      }
      return Response.json({ code: 3000, data: Buffer.from("ID3audio").toString("base64") });
    } },
  };
  const preset = await volcengineTts.generateAudio.call(context as never, {
    model: request.modelId, prompt: request.prompt, text: request.text, voice: request.voice,
  });
  if (preset.length !== 1 || preset[0]?.mimeType !== "audio/mpeg" || upstreamRequests !== 1) {
    throw new Error("预设 TTS 没有返回单个可读音频资源");
  }

  try {
    await volcengineTts.generateAudio.call(context as never, {
      model: request.modelId,
      text: request.text,
      audios: [{ type: "base64", data: "UklGRg==", mimeType: "audio/wav", text: "样本原文" }],
    });
    throw new Error("未授权克隆请求不应成功");
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes("服务端授权档案")) throw error;
  }
  if (upstreamRequests !== 1) throw new Error("未授权克隆请求不应提交上游");
'
