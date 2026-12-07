import { Router } from "express";
import { z } from "zod";
import { validationOptions } from "@/lib/i18n";
import { success } from "@/lib/responseFormat";
import { assertAppRequest } from "@/utils/mcp/control";
import { mashupProductIdSchema, mashupWorkspaceScope, summarizeProductClips } from "@/utils/media/mashupPlan";
import { listProductClips } from "@/utils/multiTenant/mashupMaterials";
import { resolveWorkspace } from "@/utils/workspace";

const query = z.strictObject({ productId: mashupProductIdSchema, directory: z.string().min(1).max(4096) });

export default Router().get("/", async (req, res) => {
  assertAppRequest(req);
  const input = query.parse(req.query, validationOptions());
  const cwd = await resolveWorkspace(req, input.directory);
  const rows = await listProductClips(req, mashupWorkspaceScope(cwd), input.productId, 97);
  res.set("Cache-Control", "no-store").json(success({ clips: summarizeProductClips(rows.slice(0, 96)), truncated: rows.length > 96 }));
});
