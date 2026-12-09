import { z } from "@toonflow/nodes-scaffold/runtime";

export const scriptVoiceSelectionSchema = z.object({
  mode: z.enum(["preset", "design", "clone"]).default("preset"),
  modelKey: z.string().default(""),
  voiceId: z.string().default(""),
  profileId: z.string().default(""),
  designDescription: z.string().default(""),
  designVoiceId: z.string().default(""),
});

export type ScriptVoiceSelection = z.infer<typeof scriptVoiceSelectionSchema>;

const timedAudio = z.object({
  id: z.string().min(1),
  path: z.string().startsWith("assets/"),
  mimeType: z.string().startsWith("audio/"),
  duration: z.number().finite().positive(),
  start: z.number().nonnegative(),
  end: z.number().positive(),
});

export const scriptVoicePreviewSchema = z.object({
  scriptVersion: z.string().min(1),
  signature: z.string().min(1),
  voice: z.object({ type: z.enum(["preset", "clone"]), voice: z.string().min(1) }),
  segments: z.array(timedAudio).min(1).max(100),
});
