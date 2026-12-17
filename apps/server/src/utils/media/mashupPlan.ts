import { createHash } from "node:crypto";
import { z } from "zod";
import { mashupAssetPath, mashupVideoRangeSchema } from "./scriptMashup";

const tags = z.array(z.string().trim().min(1).max(120)).max(32);
const embedding = z.array(z.number().finite().min(-1).max(1)).min(1).max(4096)
  .refine(values => Math.hypot(...values) > 1e-9);
export const mashupProductIdSchema = z.string().trim().min(1).max(120);
const segment = z.strictObject({ id: z.string().min(1).max(120), text: z.string().trim().min(1).max(2000) });
const script = z.array(segment).min(1).max(24).refine(values => new Set(values.map(value => value.id)).size === values.length);
const scope = { runId: z.uuid(), directory: z.string().min(1).max(4096), productId: mashupProductIdSchema };
export const mashupPlanSchema = z.discriminatedUnion("mode", [
  z.strictObject({ ...scope, mode: z.literal("fixedScript"), count: z.number().int().min(1).max(8), segments: z.array(
    segment.extend({ tags })).min(1).max(24).refine(values => new Set(values.map(value => value.id)).size === values.length) }),
  z.strictObject({ ...scope, mode: z.literal("fixedMaterial"), clipIds: z.array(z.uuid()).min(1).max(24),
    scripts: z.array(script).min(1).max(8) }),
]);

const indexedClipSchema = z.intersection(z.object({
  kind: z.literal("productVideoClip"),
  productId: mashupProductIdSchema,
  workspaceScope: z.string().regex(/^[a-f0-9]{64}$/),
  sourcePath: mashupAssetPath,
  sourceRevision: z.string().regex(/^[a-f0-9]{64}$/),
  tags,
  description: z.string().max(2000),
  embedding,
}), mashupVideoRangeSchema.strip());

type PlanRequest = z.infer<typeof mashupPlanSchema>;
type Clip = z.infer<typeof indexedClipSchema> & { id: string };
type Segment = z.infer<typeof segment>;
type Ranked = { clip: Clip; score: number; matchedTags: string[] };
type Shot = ReturnType<typeof shot>;

export function mashupWorkspaceScope(workspace: string) {
  return createHash("sha256").update(workspace).digest("hex");
}

function fail(message: string, status = 422): never {
  throw Object.assign(new Error(message), { status });
}

function normalizeTag(tag: string) {
  return tag.normalize("NFKC").toLowerCase();
}

function cosine(left: number[], right: number[]) {
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (const [index, value] of left.entries()) {
    const other = right[index]!;
    dot += value * other;
    leftNorm += value ** 2;
    rightNorm += other ** 2;
  }
  return dot / Math.sqrt(leftNorm * rightNorm);
}

function shot(item: Segment, clip: Clip) {
  return { ...item, clipId: clip.id, videoPath: clip.sourcePath, videoRevision: clip.sourceRevision, videoRange: { startMs: clip.startMs, endMs: clip.endMs } };
}

async function planForScript(input: Extract<PlanRequest, { mode: "fixedScript" }>, clips: Clip[], embedText: EmbedText) {
  if (!clips.length) fail("请先选择此产品已识别的片段");
  const segments = [];
  for (const item of input.segments) {
    const vector = embedding.safeParse(await embedText([item.text, ...item.tags].join(" ")));
    if (!vector.success) fail("素材向量模型返回了无效结果", 502);
    segments.push({ ...item, embedding: vector.data });
  }
  const dimensions = segments[0]!.embedding.length;
  if ([...clips, ...segments].some(entry => entry.embedding.length !== dimensions)) fail("文案和素材索引使用了不同的向量维度，请重新识别素材");
  let plans: { shots: (Shot & { matchedTags: string[] })[]; used: Set<string>; score: number }[] = [{ shots: [], used: new Set(), score: 0 }];
  for (const item of segments) {
    const wanted = new Set(item.tags.map(normalizeTag));
    const available: Ranked[] = [];
    for (const clip of clips) {
      const matchedTags = clip.tags.filter(tag => wanted.has(normalizeTag(tag)));
      const similarity = cosine(item.embedding, clip.embedding);
      if (similarity >= 0.35 || matchedTags.length) available.push({ clip, score: similarity + matchedTags.length / Math.max(1, wanted.size), matchedTags });
    }
    const ranked = available.sort((a, b) => b.score - a.score || a.clip.id.localeCompare(b.clip.id));
    plans = plans.flatMap(plan => ranked.filter(item => !plan.used.has(item.clip.id)).slice(0, Math.max(input.count, 8)).map(candidate => ({
      shots: [...plan.shots, { ...shot({ id: item.id, text: item.text }, candidate.clip), matchedTags: candidate.matchedTags }],
      used: new Set([...plan.used, candidate.clip.id]),
      score: plan.score + candidate.score,
    }))).sort((a, b) => b.score - a.score).slice(0, input.count * 12);
    if (!plans.length) fail(`第 ${segments.indexOf(item) + 1} 段缺少可用的不同画面，请补充该产品的素材`);
  }
  const seen = new Set<string>();
  const variants: { shots: (Shot & { matchedTags: string[] })[]; score: number }[] = [];
  for (const plan of plans) {
    const key = plan.shots.map(shot => shot.clipId).join("/");
    if (seen.has(key)) continue;
    variants.push({ shots: plan.shots, score: plan.score });
    seen.add(key);
    if (variants.length >= input.count) break;
  }
  return { mode: input.mode, variants, requestedCount: input.count };
}

type EmbedText = (text: string) => Promise<number[]>;

export async function planMashup(input: PlanRequest, workspace: string, materials: { id: string; payload: unknown }[], embedText: EmbedText) {
  const workspaceScope = mashupWorkspaceScope(workspace);
  const clips = materials.map(row => {
    const parsed = indexedClipSchema.safeParse(row.payload);
    if (!parsed.success || parsed.data.workspaceScope !== workspaceScope || parsed.data.productId !== input.productId) {
      return fail("选中的片段必须属于当前工作区和同一个产品", 409);
    }
    return { ...parsed.data, id: row.id };
  });
  if (input.mode === "fixedScript") return planForScript(input, clips, embedText);

  const byId = new Map(clips.map(clip => [clip.id, clip]));
  const locked = input.clipIds.map(id => byId.get(id) ?? fail("锁定的画面必须出自这次选择的素材库"));
  const variants = input.scripts.map(segments => {
    if (segments.length !== locked.length) fail("固定画面的文案段数必须和锁定画面数一致");
    return { shots: segments.map((item, index) => shot(item, locked[index]!)) };
  });
  return { mode: input.mode, variants, requestedCount: input.scripts.length };
}

export function summarizeProductClips(rows: { id: string; payload: unknown }[]) {
  return rows.flatMap(row => {
    const parsed = indexedClipSchema.safeParse(row.payload);
    if (!parsed.success) return [];
    const { sourcePath, sourceRevision, startMs, endMs, description, tags } = parsed.data;
    return [{ id: row.id, sourcePath, sourceRevision, startMs, endMs, description, tags }];
  });
}
