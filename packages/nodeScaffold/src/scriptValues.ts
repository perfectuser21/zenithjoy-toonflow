import { z } from "zod";

export const scriptSegmentRoles = ["unclassified", "hook", "pain", "product", "evidence", "cta"] as const;

const idSchema = z.string().min(1).max(100);
const revisionSchema = z.string().regex(/^[a-f0-9]{64}$/);
const contentRevisionSchema = z.string().regex(/^[a-f0-9]{64}$/);
function uniqueSegments(segments: { id: string }[]) {
  return new Set(segments.map(segment => segment.id)).size === segments.length;
}

export const scriptSegmentSchema = z.object({
  id: idSchema, role: z.enum(scriptSegmentRoles), text: z.string().max(2000), revision: z.int().nonnegative(),
  speaker: z.string().trim().min(1).max(80).optional(),
  sourceAudioRange: z.object({ start: z.number().finite().nonnegative(), end: z.number().finite().positive() })
    .refine(range => range.end > range.start).optional(),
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
