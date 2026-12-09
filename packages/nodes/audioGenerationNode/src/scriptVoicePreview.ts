import type { NodeAudioRequest } from "@toonflow/nodes-scaffold/nodeAi";

type AudioReference = NonNullable<NodeAudioRequest["audios"]>[number];

export type PresetVoiceProfile = {
  type: "preset";
  voice: string;
};

export type CloneVoiceProfile = {
  type: "clone";
  voice: string;
  authorized: boolean;
  audios?: AudioReference[];
};

export type VoiceProfile = PresetVoiceProfile | CloneVoiceProfile;

export type ScriptVoiceSegment = {
  id: string;
  text: string;
  binding?: Pick<NodeAudioRequest, "providerId" | "modelId"> & { voice: VoiceProfile; revision?: number };
};

export type ScriptVoiceAsset = {
  path: string;
  mimeType: string;
  duration: number;
};

export type ScriptVoiceTimelineSegment = ScriptVoiceAsset & {
  id: string;
  start: number;
  end: number;
};

export type ScriptVoicePreview = {
  scriptVersion: string;
  signature: string;
  voice: {
    type: VoiceProfile["type"];
    voice: string;
    audios?: AudioReference[];
  };
  segments: ScriptVoiceTimelineSegment[];
};

export type ScriptVoicePreviewSource = {
  scriptVersion: string;
  voice: VoiceProfile;
  segments: ScriptVoiceSegment[];
};

export type ScriptVoiceGenerator = (request: NodeAudioRequest, segment: ScriptVoiceSegment) => Promise<ScriptVoiceAsset>;

function voiceIdentity(voice: VoiceProfile): ScriptVoicePreview["voice"] {
  return voice.type === "preset"
    ? { type: voice.type, voice: voice.voice }
    : { type: voice.type, voice: voice.voice, audios: voice.audios?.map(audio => ({ ...audio })) };
}

function validateSource(source: ScriptVoicePreviewSource) {
  if (!source.scriptVersion) throw new Error("脚本版本不能为空");
  if (!source.voice.voice) throw new Error("音色标识不能为空");
  if (source.voice.type === "clone" && !source.voice.authorized) throw new Error("克隆音色未授权");
  if (!source.segments.length) throw new Error("脚本段落不能为空");
  const ids = new Set<string>();
  for (const segment of source.segments) {
    if (!segment.id || !segment.text) throw new Error("脚本段落 ID 和文本不能为空");
    if (ids.has(segment.id)) throw new Error(`脚本段落 ID 重复：${segment.id}`);
    ids.add(segment.id);
    const boundVoice = segment.binding?.voice;
    if (boundVoice && (!boundVoice.voice || boundVoice.type === "clone" && !boundVoice.authorized)) {
      throw new Error(`段落 ${segment.id} 的音色无效或未授权`);
    }
  }
}

export function createScriptVoicePreviewSignature(source: ScriptVoicePreviewSource) {
  validateSource(source);
  const voice = voiceIdentity(source.voice);
  return JSON.stringify([
    source.scriptVersion,
    source.segments.map(({ id, text, binding }) => binding
      ? [id, text, binding.providerId, binding.modelId, binding.revision, voiceIdentity(binding.voice)]
      : [id, text]),
    [voice.type, voice.voice, voice.audios?.map(audio => [audio.path, audio.mimeType, audio.text ?? null]) ?? []],
  ]);
}

export function isScriptVoicePreviewCurrent(preview: ScriptVoicePreview | undefined, source: ScriptVoicePreviewSource) {
  if (!preview) return false;
  try {
    return preview.signature === createScriptVoicePreviewSignature(source);
  } catch {
    return false;
  }
}

export async function generateScriptVoicePreview(
  source: ScriptVoicePreviewSource,
  request: Omit<NodeAudioRequest, "text" | "voice" | "audios">,
  generate: ScriptVoiceGenerator,
): Promise<ScriptVoicePreview> {
  const signature = createScriptVoicePreviewSignature(source);
  const voice = voiceIdentity(source.voice);
  const segments: ScriptVoiceTimelineSegment[] = [];
  let start = 0;

  for (const segment of source.segments) {
    const { binding } = segment;
    const selected = binding ? voiceIdentity(binding.voice) : voice;
    const asset = await generate({
      ...request,
      ...(binding ? { providerId: binding.providerId, modelId: binding.modelId } : {}),
      text: segment.text,
      voice: selected.voice,
      audios: selected.audios?.map(audio => ({ ...audio })),
    }, segment);
    if (!asset.path || !asset.mimeType || !Number.isFinite(asset.duration) || asset.duration <= 0) {
      throw new Error(`段落 ${segment.id} 的音频资产无效`);
    }
    const end = start + asset.duration;
    segments.push({ id: segment.id, ...asset, start, end });
    start = end;
  }

  return {
    scriptVersion: source.scriptVersion,
    signature,
    voice,
    segments,
  };
}
