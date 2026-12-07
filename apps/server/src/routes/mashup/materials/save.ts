import { Router } from "express";
import { z } from "zod";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";
import u from "@/utils";

export default Router().put("/", validateFields({
  id: z.uuid(), recognized: z.boolean(), searchText: z.string().max(2048), score: z.number().int().min(-2147483648).max(2147483647), payload: z.record(z.string(), z.unknown()),
}), async (req, res) => {
  if (req.body.payload.kind === "productVideoClip") {
    throw Object.assign(new Error("请通过产品片段识别入口添加索引"), { status: 400 });
  }
  res.json(success(await u.mashupMaterials.saveMaterial(req, req.body)));
});
