import { z } from "@toonflow/nodes-scaffold/runtime";

const title = z.string().trim().min(1).max(120);
const text = z.string().trim().min(1).max(16000);
const outputSchema = z.union([
  z.strictObject({ kind: z.literal("text"), title, text }),
  z.strictObject({ kind: z.literal("image"), title, prompt: text }),
  z.strictObject({ kind: z.literal("audio"), title, text }),
  z.strictObject({ kind: z.literal("audio"), title, fromText: title }),
]);
export type AdaptiveOutput = z.infer<typeof outputSchema>;

export const adaptivePlanSchema = z.array(outputSchema).min(1).max(12).refine(plan => {
  const titles = new Set<string>();
  const earlierText = new Set<string>();
  for (const item of plan) {
    if (titles.has(item.title) || ("fromText" in item && !earlierText.has(item.fromText))) return false;
    if (item.kind === "text") earlierText.add(item.title);
    titles.add(item.title);
  }
  return true;
}, "输出卡标题必须互不重复，音频只能引用排在前面的文本卡");

export const adaptiveRunSchema = z.object({
  key: z.string(),
  cards: z.array(z.object({ id: z.string().uuid(), kind: z.enum(["text", "image", "audio"]) })).min(1).max(12),
});

export const adaptiveNodes = {
  text: "remote-textNode",
  image: "remote-imageGenerationNode",
  audio: "remote-audioGenerationNode",
};
export const mediaTools = { image: "node:generateImage", audio: "node:generateAudio" } as const;

export const adaptiveOutputContract = `

自动编排画布输出。按用户输入决定要生成什么和几份，明确的类型与数量必须遵守。只返回非空 JSON 数组，最多 12 项，title 为简短且唯一的卡片标题。支持以下对象：
{"kind":"text","title":"文案","text":"完整正文"}
{"kind":"image","title":"配图","prompt":"交给生图模型的具体描述"}
{"kind":"audio","title":"朗读","text":"逐字朗读的正文"}
{"kind":"audio","title":"文案配音","fromText":"前面某张文本卡的精确标题"}

用户要图片时创建 image 项。用户要提示词时创建 text 项。语音朗读已生成的文案时，用 fromText 连接前面的文本卡。仅预告结果的文字不算媒体结果。无法通过现有类型完成时，在文本卡中简要说明。不要在数组外输出文字或 Markdown 代码块。`;
