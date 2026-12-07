import { useVueFlow, type GraphNode } from "@vue-flow/core";

export const scriptEditorNodeType = "remote-scriptEditorNode";
export const scriptVideoInput = "video";

type ScriptExtractors = WeakMap<GraphNode, (sourceId: string) => Promise<void>>;
const scriptExtractorsKey = Symbol.for("toonflow.scriptExtractors");

export function useScriptExtractors() {
  const canvas: ReturnType<typeof useVueFlow> & { [scriptExtractorsKey]?: ScriptExtractors } = useVueFlow();
  return canvas[scriptExtractorsKey] ??= new WeakMap();
}
