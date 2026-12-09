import { z } from "@toonflow/nodes-scaffold/runtime";

const voiceChoice = z.object({
  mode: z.enum(["preset", "clone"]).default("preset"),
  modelKey: z.string().default(""),
  voiceId: z.string().default(""),
  profileId: z.string().default(""),
});

export const scriptVoiceSelectionSchema = voiceChoice.extend({
  speakerVoices: z.array(z.object({ speaker: z.string().trim().min(1).max(80), choice: voiceChoice }))
    .max(100).refine(entries => new Set(entries.map(entry => entry.speaker)).size === entries.length).default([]),
});

export const customVoicePendingSchema = z.object({ requestId: z.uuid(), speaker: z.string().trim().max(80) });
export type CustomVoicePending = z.infer<typeof customVoicePendingSchema>;

export type ScriptVoiceChoice = z.infer<typeof voiceChoice>;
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
