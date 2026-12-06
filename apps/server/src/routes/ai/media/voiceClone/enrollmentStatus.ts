import { Router } from "express";
import { success } from "@/lib/responseFormat";
import u from "@/utils";

export default Router().post("/", async (req, res) => {
  const input = u.voiceCloneEnrollment.enrollmentStatusSchema.parse(req.body);
  res.set("Cache-Control", "no-store").json(success(await u.voiceCloneEnrollment.enrollmentStatus(req, input)));
});
