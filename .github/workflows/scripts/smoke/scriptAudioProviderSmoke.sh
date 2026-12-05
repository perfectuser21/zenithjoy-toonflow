#!/usr/bin/env bash
set -euo pipefail

repoRoot="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../.." && pwd)"
cd "$repoRoot"

bun -e '
  import { audioGenerationSchema } from "./apps/server/src/utils/media/schemas.ts";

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
'
