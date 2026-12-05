import { Router } from "express";
import { success } from "@/lib/responseFormat";
import u from "@/utils";

export default Router().put("/", async (req, res) => {
  const input = u.voiceClone.voiceCloneWriteSchema.parse(req.body);
  res.set("Cache-Control", "no-store").json(success(await u.voiceClone.writeProfile(req, input)));
});
