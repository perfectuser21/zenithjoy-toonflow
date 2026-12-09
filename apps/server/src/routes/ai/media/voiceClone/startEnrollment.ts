import { Router } from "express";
import { z } from "zod";
import { success } from "@/lib/responseFormat";
import u from "@/utils";

const inputSchema = z.union([u.voiceCloneEnrollment.enrollmentStartSchema, u.voiceCustomEnrollment.customVoiceStartSchema]);

export default Router().post("/", async (req, res) => {
  const input = inputSchema.parse(req.body);
  const result = "kind" in input
    ? await u.voiceCustomEnrollment.startCustomVoice(req, input)
    : await u.voiceCloneEnrollment.startEnrollment(req, input);
  res.set("Cache-Control", "no-store").json(success(result));
});
