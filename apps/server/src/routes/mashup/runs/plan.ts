import { Router } from "express";
import { validationOptions } from "@/lib/i18n";
import { success } from "@/lib/responseFormat";
import { assertAppRequest } from "@/utils/mcp/control";
import { embedProductClipText } from "@/utils/media/productClipEmbedding";
import { mashupPlanSchema, planMashup } from "@/utils/media/mashupPlan";
import { getSelectedMashupClips } from "@/utils/multiTenant/mashupMaterials";
import { resolveWorkspace } from "@/utils/workspace";

export default Router().post("/", async (req, res) => {
  assertAppRequest(req);
  const input = mashupPlanSchema.parse(req.body, validationOptions());
  const cwd = await resolveWorkspace(req, input.directory);
  const clips = await getSelectedMashupClips(req, input.runId);
  res.set("Cache-Control", "no-store").json(success(await planMashup(input, cwd, clips, embedProductClipText)));
});
