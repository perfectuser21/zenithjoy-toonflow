import { Router } from "express";
import { z } from "zod";
import { assertAppRequest } from "@/utils/mcp/control";
import { createVideoFrame } from "@/utils/media/preview";
import { authenticateWeb } from "@/utils/multiTenant";
import { requestIdentity } from "@/utils/multiTenant/runtime";
import { resolveWorkspaceFile } from "@/utils/workspace/files";

const inputSchema = z.strictObject({
  directory: z.string().min(1).max(4096),
  path: z.string().startsWith("assets/").max(4096).regex(/\.(mp4|mov|m4v)$/i),
  sampleMs: z.number().int().nonnegative().max(1800000),
});

export default Router().post("/", async (req, res) => {
  assertAppRequest(req);
  const input = inputSchema.safeParse(req.body);
  if (!input.success) throw Object.assign(new Error("素材抽帧参数无效"), { status: 400 });
  const { directory, path, sampleMs } = input.data;
  const actor = requestIdentity(req);
  const target = await resolveWorkspaceFile(req, directory, path);
  const controller = new AbortController();
  const cancel = () => controller.abort();
  res.once("close", cancel);
  if (req.aborted || res.destroyed) cancel();
  try {
    const frame = await createVideoFrame(target.path, sampleMs / 1000, controller.signal, undefined, 480);
    const current = actor && res.locals.multiTenantWeb ? await authenticateWeb(req) : actor;
    const resolved = await resolveWorkspaceFile(req, directory, path);
    if (current?.id !== actor?.id || current?.role !== actor?.role || resolved.path !== target.path || resolved.directory !== target.directory) {
      throw Object.assign(new Error("账号、工作区或素材已变化"), { status: 403 });
    }
    if (!res.destroyed) res.set({ "Cache-Control": "no-store", "Content-Type": frame.mimeType }).send(frame.data);
  } finally { res.off("close", cancel); }
});
