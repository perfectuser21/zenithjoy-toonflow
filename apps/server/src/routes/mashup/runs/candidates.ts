import { Router } from "express";
import { z } from "zod";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";
import { listMashupCandidates } from "@/utils/multiTenant/mashupMaterials";

export default Router().get("/", validateFields({
  runId: z.uuid(), query: z.string().max(512).optional(), limit: z.coerce.number().int().min(1).max(100).optional(),
}, "query"), async (req, res) => {
  res.set("Cache-Control", "no-store").json(success(await listMashupCandidates(req, String(req.query.runId), String(req.query.query ?? ""), Number(req.query.limit ?? 20))));
});
