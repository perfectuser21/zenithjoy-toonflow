import { Router } from "express";
import { z } from "zod";
import { success } from "@/lib/responseFormat";
import u from "@/utils";

const inputSchema = z.union([u.voiceCloneEnrollment.enrollmentStatusSchema, u.voiceCustomEnrollment.customVoiceStatusSchema]);

export default Router().post("/", async (req, res) => {
  const input = inputSchema.parse(req.body);
  const result = "kind" in input
    ? await u.voiceCustomEnrollment.customVoiceStatus(req, input)
    : await u.voiceCloneEnrollment.enrollmentStatus(req, input);
  res.set("Cache-Control", "no-store").json(success(result));
});
