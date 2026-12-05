import { Router } from "express";
import { z } from "zod";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";
import { createMashupRun } from "@/utils/multiTenant/mashupMaterials";

export default Router().post("/", validateFields({
  id: z.uuid(), selectedMaterialIds: z.array(z.uuid()).max(1000).optional(), payload: z.record(z.string(), z.unknown()),
}), async (req, res) => {
  const selectedMaterialIds = req.body.selectedMaterialIds === undefined ? null : [...new Set<string>(req.body.selectedMaterialIds)].sort();
  res.status(201).json(success(await createMashupRun(req, { id: req.body.id, selectedMaterialIds, payload: req.body.payload, createdAt: Date.now() })));
});
