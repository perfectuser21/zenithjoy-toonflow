import { createHash } from "node:crypto";
import { relative, sep } from "node:path";
import { Router } from "express";
import { z } from "zod";
import { success } from "@/lib/responseFormat";
import { assertAppRequest } from "@/utils/mcp/control";
import { embedProductClipText } from "@/utils/media/productClipEmbedding";
import { analyzeProductVideo } from "@/utils/media/productVideoShots";
import { authenticateWeb } from "@/utils/multiTenant";
import { saveMaterial } from "@/utils/multiTenant/mashupMaterials";
import { requestIdentity } from "@/utils/multiTenant/runtime";
import { resolveWorkspaceFile } from "@/utils/workspace/files";

const shot = z.strictObject({
  startMs: z.number().int().nonnegative(),
  endMs: z.number().int().positive(),
  description: z.string().trim().min(1).max(300),
  tags: z.array(z.string().trim().min(1).max(40)).min(1).max(8),
});
const inputSchema = z.strictObject({
  directory: z.string().min(1).max(4096),
  path: z.string().startsWith("assets/").max(4096).regex(/\.(mp4|mov|m4v)$/i),
  sourceRevision: z.string().regex(/^[a-f0-9]{64}$/),
  productId: z.string().trim().min(1).max(120),
  clips: z.array(shot).min(1).max(240),
});

function clipId(...identity: (string | number)[]) {
  const hex = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export default Router().post("/", async (req, res) => {
  assertAppRequest(req);
  const input = inputSchema.safeParse(req.body);
  if (!input.success) throw Object.assign(new Error("素材标签或时间范围无效"), { status: 400 });
  const { directory, path, productId, sourceRevision } = input.data;
  const actor = requestIdentity(req);
  if (actor?.role !== "user") throw Object.assign(new Error("请使用客户账号添加混剪素材"), { status: 403 });
  const target = await resolveWorkspaceFile(req, directory, path);
  const sourcePath = relative(target.directory, target.path).split(sep).join("/");
  const workspaceScope = createHash("sha256").update(target.directory).digest("hex");
  const controller = new AbortController();
  const cancel = () => controller.abort();
  res.once("close", cancel);
  if (req.aborted || res.destroyed) cancel();
  try {
    const analysis = await analyzeProductVideo(target.directory, target.path, controller.signal);
    if (analysis.sourceRevision !== sourceRevision) {
      throw Object.assign(new Error("原素材已变化，请重新分析后保存标签"), { status: 409 });
    }
    const planned = new Set(analysis.shots.map(shot => `${shot.startMs},${shot.endMs}`));
    if (input.data.clips.some(clip => !planned.delete(`${clip.startMs},${clip.endMs}`))) {
      throw Object.assign(new Error("标签包含未识别或重复的视频片段"), { status: 400 });
    }
    const records = [];
    for (const clip of input.data.clips) {
      controller.signal.throwIfAborted();
      const tags = [...new Set(clip.tags)];
      const summary = [clip.description, ...tags].join(" ");
      const embedding = await embedProductClipText(summary);
      const id = clipId(actor.id, workspaceScope, productId, sourcePath, sourceRevision, clip.startMs, clip.endMs);
      records.push({
        id, recognized: true, searchText: `${productId} ${summary}`, score: 0,
        payload: { kind: "productVideoClip", productId, sourcePath, workspaceScope, sourceRevision,
          startMs: clip.startMs, endMs: clip.endMs, description: clip.description, tags, embedding },
      });
    }
    const current = res.locals.multiTenantWeb ? await authenticateWeb(req) : actor;
    const resolved = await resolveWorkspaceFile(req, directory, path);
    if (current?.id !== actor.id || current?.role !== actor.role || resolved.path !== target.path || resolved.directory !== target.directory) {
      throw Object.assign(new Error("账号、工作区或素材已变化"), { status: 403 });
    }
    for (const record of records) {
      controller.signal.throwIfAborted();
      await saveMaterial(req, record);
    }
    if (!res.destroyed) res.set("Cache-Control", "no-store").json(success({
      clips: records.map(({ id, payload }) => ({
        id, sourcePath, startMs: payload.startMs, endMs: payload.endMs, description: payload.description, tags: payload.tags,
      })),
    }));
  } finally { res.off("close", cancel); }
});
