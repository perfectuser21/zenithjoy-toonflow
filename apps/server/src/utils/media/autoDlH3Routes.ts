import { randomUUID } from "node:crypto";
import { mkdir, open } from "@toonflow/file";
import { Router } from "express";
import { z } from "zod";
import { errorFromCause, success } from "@/lib/responseFormat";
import { getAppOrigin } from "@/utils/mcp/control";
import { requestIdentity } from "@/utils/multiTenant/runtime";
import { resolveWorkspace } from "@/utils/workspace";
import { lockWorkspaceFiles, resolveWorkspacePath, writeWorkspaceFile } from "@/utils/workspace/files";
import { autoDlError, autoDlStatus, connectAutoDl, disconnectAutoDl, generateAutoDl, probeAutoDl } from "./autoDlH3";

const command = z.string().min(1).max(256);
const login = z.object({
  command,
  fingerprint: z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/),
  password: z.string().min(1).max(512),
});
const generation = z.object({
  directory: z.string().min(1).max(4096),
  outputDirectory: z.string().regex(/^assets\/[A-Za-z0-9_-]{1,256}$/),
  prompt: z.string().trim().min(1).max(6000),
  ratio: z.enum(["16:9", "9:16"]),
  duration: z.number().int().min(3).max(15),
  image: z.object({ path: z.string().min(1).max(4096), mimeType: z.enum(["image/png", "image/jpeg", "image/webp"]) }),
});

export default Router()
  .use((req, res, next) => {
    const user = requestIdentity(req);
    const enabled = process.env.TOONFLOW_AUTODL_H3 === "1";
    const permitted = user && (user.role === "admin" || user.id === process.env.TOONFLOW_AUTODL_H3_OPERATOR_ID);
    res.set("Cache-Control", "no-store");
    if (!enabled || !permitted) { res.status(404).end(); return; }
    if (req.method !== "GET" && !req.is("application/json")) { res.status(415).end(); return; }
    next();
  })
  .get("/", (req, res) => {
    res.json(success(autoDlStatus(requestIdentity(req)!.id)));
  })
  .post("/fingerprint", async (req, res) => {
    const value = command.safeParse(req.body?.command);
    if (!value.success) throw autoDlError("请粘贴 AutoDL SSH 命令");
    res.json(success(await probeAutoDl(value.data)));
  })
  .post("/connect", async (req, res) => {
    const origin = getAppOrigin(req);
    if (!origin.startsWith("https://")) throw autoDlError("请通过 HTTPS 画布页面输入 SSH 密码", 403);
    const value = login.safeParse(req.body);
    if (req.body && typeof req.body === "object") delete req.body.password;
    if (!value.success) throw autoDlError("请检查 SSH 命令、主机指纹和密码");
    const connection = connectAutoDl(requestIdentity(req)!.id, value.data.command, value.data.fingerprint, value.data.password);
    value.data.password = "";
    res.json(success(await connection));
  })
  .post("/disconnect", (req, res) => {
    const owner = requestIdentity(req)!.id;
    disconnectAutoDl(owner);
    res.json(success(autoDlStatus(owner)));
  })
  .post("/generate", async (req, res) => {
    const value = generation.safeParse(req.body);
    if (!value.success) throw autoDlError("H3 需要一张 PNG、JPEG 或 WebP 参考图，时长 3–15 秒");
    const input = value.data;
    const root = await resolveWorkspace(req, input.directory);
    if (req.aborted || res.destroyed) return;
    const image = await resolveWorkspacePath(root, input.image.path);
    const handle = await open(image.path, "r");
    let bytes: Buffer;
    try {
      const size = await handle.stat();
      if (!size.isFile() || size.size < 1 || size.size > 12 * 1024 * 1024) throw autoDlError("参考图须为不超过 12 MB 的普通文件");
      bytes = Buffer.alloc(size.size);
      const { bytesRead } = await handle.read(bytes, 0, size.size, 0);
      if (bytesRead !== size.size) throw autoDlError("参考图有变化，请重新选择");
    } finally { await handle.close(); }
    if (!({
      "image/png": bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
      "image/jpeg": bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255,
      "image/webp": bytes.subarray(0, 4).toString() === "RIFF" && bytes.subarray(8, 12).toString() === "WEBP",
    })[input.image.mimeType]) throw autoDlError("参考图的内容与文件格式不符");
    const controller = new AbortController();
    const close = () => controller.abort();
    const id = randomUUID();
    res.once("close", close);
    res.set({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store, no-transform", "X-Accel-Buffering": "no" });
    res.flushHeaders();
    const heartbeat = setInterval(() => { if (!res.destroyed && !res.writableNeedDrain) res.write("\n"); }, 15000);
    try {
      const video = await generateAutoDl(requestIdentity(req)!.id, {
        prompt: input.prompt, image: new Blob([new Uint8Array(bytes)], { type: input.image.mimeType }),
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
      if (!res.destroyed) res.write(JSON.stringify(errorFromCause(error)));
    } finally {
      clearInterval(heartbeat);
      res.off("close", close);
      res.end();
    }
  });
