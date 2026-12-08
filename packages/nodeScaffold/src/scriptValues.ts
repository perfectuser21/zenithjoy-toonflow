import { z } from "zod";

export const scriptSegmentRoles = ["unclassified", "hook", "pain", "product", "evidence", "cta"] as const;
export const scriptRoleLabels = {
  unclassified: "未分类", hook: "钩子", pain: "痛点", product: "产品", evidence: "证据", cta: "CTA",
} satisfies Record<typeof scriptSegmentRoles[number], string>;

const idSchema = z.string().min(1).max(100);
const revisionSchema = z.string().regex(/^[a-f0-9]{64}$/);
const contentRevisionSchema = z.string().regex(/^[a-f0-9]{64}$/);
function uniqueSegments(segments: { id: string }[]) {
  return new Set(segments.map(segment => segment.id)).size === segments.length;
}

export const scriptSegmentSchema = z.object({
  id: idSchema, role: z.enum(scriptSegmentRoles), text: z.string().max(2000), revision: z.int().nonnegative(),
});
export const scriptDraftSchema = z.object({
  revision: revisionSchema,
  segments: z.array(scriptSegmentSchema).min(1).max(100).refine(uniqueSegments),
  referenceVideo: z.object({ path: z.string().min(1).max(2000), revision: contentRevisionSchema }).optional(),
});
export const scriptDubbingSchema = z.object({
  draftRevision: revisionSchema,
  voiceKey: z.string().min(1).max(1000),
  segments: z.array(z.object({
    id: idSchema, path: z.string().min(1).max(2000), mimeType: z.string().startsWith("audio/"),
    duration: z.number().finite().positive(),
  })).min(1).max(100).refine(uniqueSegments),
});

export type ScriptSegmentValue = z.infer<typeof scriptSegmentSchema>;
export type ScriptDraftValue = z.infer<typeof scriptDraftSchema>;
export type ScriptDubbingValue = z.infer<typeof scriptDubbingSchema>;

const digits = "零一二三四五六七八九";
function ordinal(count: number) {
  if (count < 10) return digits[count] ?? "";
  if (count === 100) return "一百";
  const tens = Math.floor(count / 10);
  const units = count % 10;
  return `${tens > 1 ? digits[tens] : ""}十${units ? digits[units] : ""}`;
}

export function scriptSegmentTitles(segments: readonly Pick<ScriptSegmentValue, "role">[]) {
  const counts = new Map<ScriptSegmentValue["role"], number>();
  return segments.map(({ role }, index) => {
    if (role === "unclassified") return `段落${ordinal(index + 1)}`;
    const count = (counts.get(role) ?? 0) + 1;
    counts.set(role, count);
    const label = scriptRoleLabels[role];
    return role === "pain" || count > 1 ? `${label}${ordinal(count)}` : label;
  });
}
