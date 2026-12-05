import { Router } from "express";
import { z } from "zod";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";
import { saveMaterial } from "@/utils/multiTenant/mashupMaterials";

export default Router().put("/", validateFields({
  id: z.uuid(), recognized: z.boolean(), searchText: z.string().max(2048), score: z.number().int().min(-2147483648).max(2147483647), payload: z.record(z.string(), z.unknown()),
}), async (req, res) => {
  res.json(success(await saveMaterial(req, req.body)));
});
