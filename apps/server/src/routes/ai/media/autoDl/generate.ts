import { Router } from "express";
import { errorFromCause, success } from "@/lib/responseFormat";
import { autoDlAccess } from "@/utils/media/autoDlAccess";
import { autoDlError, generateAutoDl } from "@/utils/media/autoDlH3";
import { h3Asset, readH3Media } from "@/utils/media/autoDlH3Media";
import { videoGenerationSchema } from "@/utils/media/schemas";
import { requestIdentity } from "@/utils/multiTenant/runtime";
import { randomUUID } from "node:crypto";
import { mkdir } from "@toonflow/file";
import { z } from "zod";
import { resolveWorkspace } from "@/utils/workspace";
import { lockWorkspaceFiles, resolveWorkspacePath, writeWorkspaceFile } from "@/utils/workspace/files";

const generation = z.object({
  directory: z.string().min(1).max(4096),
  outputDirectory: z.string().regex(/^assets\/[A-Za-z0-9_-]{1,256}$/),
  prompt: z.string().trim().min(1).max(6000),
  ratio: z.enum(["16:9", "9:16"]),
  duration: z.number().int().min(3).max(15),
  mode: z.enum(["text", "first", "last", "firstLast", "reference"]).default("reference"),
  image: h3Asset.optional(),
  images: z.array(h3Asset).max(9).optional(),
  videos: z.array(h3Asset).max(3).optional(),
  audios: z.array(h3Asset).max(3).optional(),
  firstFrame: h3Asset.optional(),
  lastFrame: h3Asset.optional(),
  referenceOrder: videoGenerationSchema.shape.referenceOrder,
});

export default Router().post("/", autoDlAccess, async (req, res) => {
  const value = generation.safeParse(req.body);
  if (!value.success) throw autoDlError("请检查 H3 的生成模式、参考素材及时长");
  const input = value.data;
  const root = await resolveWorkspace(req, input.directory);
  if (req.aborted || res.destroyed) return;
  const controller = new AbortController();
  const close = () => controller.abort();
  const id = randomUUID();
  const owner = requestIdentity(req)!.id;
  res.once("close", close);
  res.set({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store, no-transform", "X-Accel-Buffering": "no" });
  res.flushHeaders();
  const heartbeat = setInterval(() => { if (!res.destroyed && !res.writableNeedDrain) res.write("\n"); }, 15000);
  try {
    const media = await readH3Media(root, input.mode, input, controller.signal);
    const video = await generateAutoDl(owner, {
      prompt: input.prompt, mode: input.mode, media, referenceOrder: input.referenceOrder,
      ratio: input.ratio, duration: input.duration, id, signal: controller.signal,
    });
    controller.signal.throwIfAborted();
    const output = await resolveWorkspacePath(root, input.outputDirectory, true);
    const release = lockWorkspaceFiles([output.path]);
    const path = `${input.outputDirectory}/video${id}.mp4`;
    try {
      await mkdir(output.path, { recursive: true });
      const target = await resolveWorkspacePath(root, path);
      await writeWorkspaceFile(target.path, video, true);
    } finally { release(); }
    res.write(JSON.stringify(success({ path, mimeType: "video/mp4" })));
  } catch (error) {
    const failure = error as { autoDlStep?: string; status?: number } | null;
    if (failure?.autoDlStep) console.warn(JSON.stringify({
      event: "autoDlH3TransportFailure", requestId: id, owner, step: failure.autoDlStep, status: failure.status,
    }));
    if (!res.destroyed) res.write(JSON.stringify(errorFromCause(error)));
  } finally {
    clearInterval(heartbeat);
    res.off("close", close);
    res.end();
  }
});
