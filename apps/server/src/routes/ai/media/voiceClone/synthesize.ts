import { Router } from "express";
import { success } from "@/lib/responseFormat";
import { readFile } from "@toonflow/file";
import u from "@/utils";
import { resolveWorkspacePath } from "@/utils/workspace/files";

export default Router().post("/", async (req, res) => {
  const input = u.voiceClone.voiceCloneSynthesisSchema.parse(req.body);
  const controller = new AbortController();
  const close = () => controller.abort();
  res.once("close", close);
  req.once("aborted", close);
  try {
    const cwd = await u.workspace.resolveWorkspace(req, input.directory);
    const owner = u.multiTenant.requestIdentity(req);
    const request = await u.voiceClone.synthesisRequest(req, input);
    await u.mediaTasks.start(cwd, input.taskId, "audio", request, {}, owner);
    const [file] = await u.mediaTasks.wait(cwd, input.taskId, owner, controller.signal);
    if (!file) throw Object.assign(new Error("克隆音色合成未返回音频"), { status: 502 });
    if (input.resultFormat === "asset") {
      if (typeof file.duration !== "number" || !Number.isFinite(file.duration) || file.duration <= 0) {
        throw Object.assign(new Error("无法读取克隆配音的实际时长"), { status: 502 });
      }
      if (!res.destroyed) res.set("Cache-Control", "no-store").json(success({
        path: file.path, mimeType: file.mimeType, duration: file.duration,
      }));
      return;
    }
    const resolved = await resolveWorkspacePath(cwd, file.path);
    const audio = await readFile(resolved.path, { signal: controller.signal });
    if (!res.destroyed) res.set({ "Cache-Control": "no-store", "Content-Type": file.mimeType }).send(audio);
  } finally {
    res.off("close", close);
    req.off("aborted", close);
  }
});
