import { scriptDraftSchema, scriptDubbingSchema, scriptSegmentSchema, type ScriptDraftValue, type ScriptDubbingValue, type ScriptSegmentValue } from "./scriptValues";
export * from "./scriptValues";

export type NodeMediaValue = { url: string; mimeType: string; revision?: string };

export type NodeVideoBatchItem = NodeMediaValue & { name: string };

export type NodeValueMap = {
  STRING: string;
  INT: number;
  FLOAT: number;
  BOOLEAN: boolean;
  IMAGE: NodeMediaValue;
  MASK: NodeMediaValue;
  VIDEO: NodeMediaValue;
  VIDEO_BATCH: NodeVideoBatchItem[];
  AUDIO: NodeMediaValue;
  FILE: NodeMediaValue;
  SCRIPT_SEGMENT: ScriptSegmentValue;
  SCRIPT_DRAFT: ScriptDraftValue;
  SCRIPT_DUBBING: ScriptDubbingValue;
};

export type NodeOutput = {
  [type in keyof NodeValueMap]: { dataType: type; value: NodeValueMap[type] }
}[keyof NodeValueMap];

export type ScriptNodeOutput = Extract<NodeOutput, { dataType: "SCRIPT_SEGMENT" | "SCRIPT_DRAFT" | "SCRIPT_DUBBING" }>;

export function isScriptNodeOutput(output: NodeOutput): output is ScriptNodeOutput {
  return output.dataType === "SCRIPT_SEGMENT" || output.dataType === "SCRIPT_DRAFT" || output.dataType === "SCRIPT_DUBBING";
}

export type NodeOutputs = Record<string, NodeOutput | undefined>;
export type NodeInputValue = (NodeOutput | { dataType: string | string[]; value: undefined }) & { source: string; sourceHandle: string };

export function isNodeOutput(output: unknown): output is NodeOutput {
  if (!output || typeof output !== "object" || !("dataType" in output) || !("value" in output)) return false;
  const { dataType, value } = output;
  switch (dataType) {
    case "STRING": return typeof value === "string";
    case "BOOLEAN": return typeof value === "boolean";
    case "INT": return typeof value === "number" && Number.isSafeInteger(value);
    case "FLOAT": return typeof value === "number" && Number.isFinite(value);
    case "SCRIPT_SEGMENT": return scriptSegmentSchema.safeParse(value).success;
    case "SCRIPT_DRAFT": return scriptDraftSchema.safeParse(value).success;
    case "SCRIPT_DUBBING": return scriptDubbingSchema.safeParse(value).success;
    case "VIDEO_BATCH":
      return Array.isArray(value) && value.length > 0 && [...value].every(item => item && typeof item === "object"
        && typeof item.name === "string" && !!item.name.trim() && isNodeOutput({ dataType: "VIDEO", value: item }));
    case "IMAGE":
    case "MASK":
    case "VIDEO":
    case "AUDIO":
    case "FILE": {
      const mediaType = dataType === "MASK" ? "image" : dataType.toLowerCase();
      return !!value && typeof value === "object" && "url" in value && typeof value.url === "string" && !!value.url.trim()
        && "mimeType" in value && typeof value.mimeType === "string"
        && (dataType === "FILE" ? /^[^/\s]+\/[^/\s]+$/.test(value.mimeType)
          : value.mimeType.startsWith(`${mediaType}/`) && value.mimeType.length > mediaType.length + 1);
    }
    default: return false;
  }
}
