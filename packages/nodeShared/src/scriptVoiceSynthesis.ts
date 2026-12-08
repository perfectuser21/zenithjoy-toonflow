import { useVueFlow, type Node } from "@vue-flow/core";
import { shallowReactive } from "vue";

type ScriptVoiceAsset = { id: string; path: string; mimeType: string; duration: number };

export type ScriptVoiceRuntime = {
  draftRevision(): string | undefined;
  voiceKey(): string | undefined;
  getBatchVoice(): {
    key: string;
    synthesize(segments: { id: string; text: string }[], signal: AbortSignal): Promise<{ segments: ScriptVoiceAsset[] }>;
  } | undefined;
};

const scriptVoiceRuntimesKey = Symbol.for("toonflow.scriptVoiceRuntimes");

export function useScriptVoiceRuntimes() {
  type Voices = WeakMap<Node, ScriptVoiceRuntime>;
  const canvas: ReturnType<typeof useVueFlow> & { [scriptVoiceRuntimesKey]?: Voices } = useVueFlow();
  return canvas[scriptVoiceRuntimesKey] ??= shallowReactive(new WeakMap<Node, ScriptVoiceRuntime>());
}
