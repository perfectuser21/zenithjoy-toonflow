import { readFile } from "@toonflow/file";
import type { AuthIdentity } from "@toonflow/multi-tenant-auth";
import type { ModelOutcome } from "@toonflow/multi-tenant-gateway/types";
import { z } from "zod";
import { modelGateway } from "@/utils/multiTenant/gateway";
import { isSpeakerTranscriptionRoute, speakerTranscriptionModel, speakerTranscriptionRouteId } from "@/utils/multiTenant/modelAdapters";

const endpoint = "https://openrouter.ai/api/v1/audio/transcriptions";
const maximumSegments = 100;
const maximumSegmentLength = 2000;
const maximumTextLength = 20000;
const maximumSeconds = 301;
const maximumAudioBytes = 10 * 1024 * 1024;

const responseSchema = z.object({
  text: z.string().trim().min(1).max(maximumTextLength),
  words: z.array(z.object({
    word: z.string().trim().max(maximumSegmentLength),
    start: z.number().min(0).max(maximumSeconds),
    end: z.number().min(0).max(maximumSeconds),
    speaker: z.number().int().nonnegative(),
  })).min(1).max(maximumTextLength),
});

type SpeakerSegment = { speaker: string; start: number; end: number; text: string };
export type SpeakerTranscriptionContext = { actor: AuthIdentity | null; requestId: string };

function reject(message: string, status: number) {
  return Object.assign(new Error(message), { status });
}

function speakerTurns(input: unknown) {
  const result = responseSchema.safeParse(input);
  if (!result.success) throw reject("语音识别服务未返回完整的说话人和台词", 502);
  const { text, words } = result.data;
  const segments: SpeakerSegment[] = [];
  let offset = 0;
  let previousStart = 0;
  for (const { word, speaker, start, end } of words) {
    if (!word) continue;
    const position = text.indexOf(word, offset);
    if (position === -1 || text.slice(offset, position).trim() || start < previousStart || end < start) {
      throw reject("识别结果中的台词和时间未对齐，请重新识别", 502);
    }
    const part = text.slice(offset, position + word.length);
    const label = `speaker_${speaker}`;
    const current = segments.at(-1);
    if (current?.speaker === label && current.text.length + part.length <= maximumSegmentLength) {
      current.text += part;
      current.end = Math.max(current.end, end);
    } else {
      segments.push({ speaker: label, start, end, text: part.trimStart() });
    }
    offset = position + word.length;
    previousStart = start;
  }
  if (!segments.length || text.slice(offset).trim() || segments.some(segment => segment.end <= segment.start)) {
    throw reject("识别结果中有未标记或未对齐的台词，请重新识别", 502);
  }
  if (segments.length > maximumSegments) throw reject("识别结果超过 100 段，请先截短视频", 413);
  return { text, segments };
}

export async function transcribeSpeakerAudio(path: string, signal: AbortSignal, executionContext?: SpeakerTranscriptionContext & {
  scope: string; sourceRevision: string; authorize: () => Promise<void>;
}) {
  const audio = await readFile(path);
  signal.throwIfAborted();
  if (!audio.length || audio.length > maximumAudioBytes) throw reject("音轨大小超过说话人识别限制", 413);
  const form = new FormData();
  form.set("model", speakerTranscriptionModel);
  form.set("file", new Blob([new Uint8Array(audio)], { type: "audio/wav" }), "speech.wav");
  form.set("response_format", "verbose_json");
  form.append("timestamp_granularities[]", "word");
  form.set("provider", JSON.stringify({ options: { elevenlabs: { diarize: true } } }));
  let failure: ModelOutcome = { kind: "notSubmitted" };
  const recognize = async (apiKey: string) => {
    if (!apiKey) throw reject("服务器尚未配置说话人识别", 503);
    await executionContext?.authorize();
    signal.throwIfAborted();
    failure = { kind: "unknown" };
    const response = await fetch(endpoint, {
      method: "POST", headers: { Authorization: `Bearer ${apiKey}` }, body: form, redirect: "error", signal,
    });
    if (!response.ok) {
      if ([400, 401, 402, 403, 404, 413, 415, 422, 429].includes(response.status)) {
        failure = { kind: "rejected", delivered: false };
      }
      await response.body?.cancel();
      throw reject("说话人识别服务暂时不可用，请稍后重试", response.status === 429 ? 429 : 502);
    }
    return speakerTurns(await response.json().catch(() => null));
  };
  if (!modelGateway.enabled()) return recognize(process.env.TOONFLOW_SPEAKER_ASR_API_KEY?.trim() ?? "");
  if (!executionContext?.actor) throw reject("请先登录创作账号", 401);
  const { actor, requestId, scope, sourceRevision } = executionContext;
  const payload = { kind: "speakerTranscription", sourceRevision };
  const execution = await modelGateway.resolve("audio", "multiTenant", speakerTranscriptionRouteId, undefined, payload, { actor });
  if (!isSpeakerTranscriptionRoute(execution.route)) {
    throw reject("平台未配置有效的说话人识别模型", 503);
  }
  const apiKey = execution.upstream.config.apiKey;
  if (typeof apiKey !== "string" || !apiKey.trim()) throw reject("服务器尚未配置说话人识别", 503);
  const { value } = await modelGateway.run({
    execution,
    context: { actor, requestId, scope, payload },
    async execute() {
      return { value: await recognize(apiKey.trim()), outcome: { kind: "usage", usage: { requests: 1 } } };
    },
    failure: () => failure,
  });
  return value;
}
