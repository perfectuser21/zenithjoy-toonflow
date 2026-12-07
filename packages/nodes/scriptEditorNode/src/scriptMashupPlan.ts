import { z } from "@toonflow/nodes-scaffold/runtime";
import type { ScriptSegment } from "./scriptDocument";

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
export type ScriptDraft = Pick<ScriptSegment, "id" | "text">[];

export const indexedMashupClipSchema = z.object({
  id: z.uuid(), sourcePath: z.string(), startMs: z.number(), endMs: z.number(), description: z.string(), tags: z.array(z.string()),
});
export type IndexedMashupClip = z.infer<typeof indexedMashupClipSchema>;

export function planMatchesDraft(shots: MashupShot[], segments: readonly Pick<ScriptSegment, "id" | "text">[]) {
  return shots.length === segments.length && shots.every((shot, index) => shot.id === segments[index]?.id && shot.text === segments[index]?.text.trim());
}
