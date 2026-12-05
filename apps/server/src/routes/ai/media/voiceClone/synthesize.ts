import { Router } from "express";
import u from "@/utils";

export default Router().post("/", async (req, res) => {
  const input = u.voiceClone.voiceCloneSynthesisSchema.parse(req.body);
  const controller = new AbortController();
  const close = () => controller.abort();
  req.once("aborted", close);
  try {
    const audio = await u.voiceClone.synthesize(req, input, controller.signal);
    if (!res.destroyed) res.set({ "Cache-Control": "no-store", "Content-Type": "audio/wav" }).send(audio);
  } finally {
    req.off("aborted", close);
  }
});
