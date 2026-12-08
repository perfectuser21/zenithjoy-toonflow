import { z } from "@toonflow/nodes-scaffold/runtime";
import type { ScriptSegmentValue } from "@toonflow/nodes-scaffold/values";

export const mashupShotSchema = z.object({
  id: z.string(),
  text: z.string(),
  clipId: z.uuid(),
  videoPath: z.string(),
  videoRevision: z.string().regex(/^[a-f0-9]{64}$/),
  videoRange: z.object({ startMs: z.number().int().nonnegative(), endMs: z.number().int().positive() }),
  matchedTags: z.array(z.string()).optional(),
});
export type MashupShot = z.infer<typeof mashupShotSchema>;
export type MashupMode = "fixedScript" | "fixedMaterial";
export type ScriptDraft = Pick<ScriptSegmentValue, "id" | "text">[];

export const indexedMashupClipSchema = z.object({
  id: z.uuid(), sourcePath: z.string(), startMs: z.number(), endMs: z.number(), description: z.string(), tags: z.array(z.string()),
});
export type IndexedMashupClip = z.infer<typeof indexedMashupClipSchema>;

export function planMatchesDraft(shots: MashupShot[], segments: readonly Pick<ScriptSegmentValue, "id" | "text">[]) {
  return shots.length === segments.length && shots.every((shot, index) => shot.id === segments[index]?.id && shot.text === segments[index]?.text.trim());
}

export const mashupOutputSchema = z.object({
  path: z.string().min(1), captionsPath: z.string().min(1), mimeType: z.literal("video/mp4"), duration: z.number().positive(),
});
export type MashupOutput = z.infer<typeof mashupOutputSchema>;
const batchVariantSchema = z.object({
  shots: z.array(mashupShotSchema).min(1).max(24),
  audioPaths: z.array(z.string().min(1)).optional(),
  output: mashupOutputSchema.optional(),
});
export const mashupBatchesSchema = z.array(z.object({
  id: z.uuid(),
  mode: z.enum(["fixedScript", "fixedMaterial"]),
  voiceKey: z.string().min(1),
  variants: z.array(batchVariantSchema).min(1).max(8),
  sharedAudioPaths: z.array(z.string().min(1)).optional(),
  error: z.string().optional(),
}));
export type MashupBatch = z.infer<typeof mashupBatchesSchema>[number];

export function sameBatch(batch: MashupBatch, mode: MashupMode, voiceKey: string, variants: MashupShot[][]) {
  return batch.mode === mode && batch.voiceKey === voiceKey
    && JSON.stringify(batch.variants.map(variant => variant.shots)) === JSON.stringify(variants);
}
