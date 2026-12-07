import { createHash } from "node:crypto";
import { Router } from "express";
import { z } from "zod";
import { success } from "@/lib/responseFormat";
import { assertAppRequest } from "@/utils/mcp/control";
import { analyzeProductVideo } from "@/utils/media/productVideoShots";
import { authenticateWeb } from "@/utils/multiTenant";
import { requestIdentity } from "@/utils/multiTenant/runtime";
import { resolveWorkspaceFile } from "@/utils/workspace/files";

const inputSchema = z.strictObject({
  directory: z.string().min(1).max(4096),
  path: z.string().startsWith("assets/").max(4096).regex(/\.(mp4|mov|m4v)$/i),
});

export default Router().post("/", async (req, res) => {
  assertAppRequest(req);
  const input = inputSchema.safeParse(req.body);
  if (!input.success) throw Object.assign(new Error("视频素材参数无效"), { status: 400 });
  const { directory, path } = input.data;
  const actor = requestIdentity(req);
  const target = await resolveWorkspaceFile(req, directory, path);
  const controller = new AbortController();
  const cancel = () => controller.abort();
  res.once("close", cancel);
  if (req.aborted || res.destroyed) cancel();
  try {
    const analysis = await analyzeProductVideo(target.directory, target.path, controller.signal);
    const current = actor && res.locals.multiTenantWeb ? await authenticateWeb(req) : actor;
    const resolved = await resolveWorkspaceFile(req, directory, path);
    if (current?.id !== actor?.id || current?.role !== actor?.role || resolved.path !== target.path || resolved.directory !== target.directory) {
      throw Object.assign(new Error("账号、工作区或素材已变化"), { status: 403 });
    }
    if (!res.destroyed) res.set("Cache-Control", "no-store").json(success({
      ...analysis, workspaceScope: createHash("sha256").update(target.directory).digest("hex"),
    }));
  } finally { res.off("close", cancel); }
});
