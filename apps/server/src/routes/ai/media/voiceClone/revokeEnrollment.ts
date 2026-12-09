import { Router } from "express";
import { z } from "zod";
import { success } from "@/lib/responseFormat";
import u from "@/utils";

const inputSchema = z.union([u.voiceCloneEnrollment.enrollmentRevokeSchema, u.voiceCustomEnrollment.customVoiceRevokeSchema]);

export default Router().post("/", async (req, res) => {
  const input = inputSchema.parse(req.body);
  const result = "kind" in input
    ? await u.voiceCustomEnrollment.revokeCustomVoice(req, input)
    : await u.voiceCloneEnrollment.revokeEnrollment(req, input);
  res.set("Cache-Control", "no-store").json(success(result));
});
