import { Router, type Request, type Response } from "express";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { validationOptions } from "@/lib/i18n";
import { errorFromCause, success } from "@/lib/responseFormat";
import { scriptTranscriptionSchema, transcribeWorkspaceVideo } from "@/utils/media/scriptTranscription";
import { cancelScriptTranscription, scriptTranscriptionStatus, startScriptTranscription } from "@/utils/media/scriptTranscriptionJobs";
import { assertAppRequest } from "@/utils/mcp/control";
import { authenticateWeb } from "@/utils/multiTenant";
import { requestIdentity } from "@/utils/multiTenant/runtime";
import { resolveWorkspace } from "@/utils/workspace";

const router = Router();
const jobRequest = scriptTranscriptionSchema.pick({ directory: true }).extend({ jobId: z.uuid() });
const jobStart = scriptTranscriptionSchema.extend(jobRequest.shape);

router.use((req, _res, next) => { assertAppRequest(req); next(); });

async function transcriptionAccess(req: Request, res: Response, directory: string) {
  const cwd = await resolveWorkspace(req, directory);
  const publicWeb = res.locals.multiTenantWeb === true;
  if (!publicWeb) res.set("X-Toonflow-Browser-ASR", "allow");
  const owner = requestIdentity(req);
  if (publicWeb && !owner) throw Object.assign(new Error("请先登录创作账号"), { status: 401 });
  const authorize = async () => {
    const current = publicWeb ? await authenticateWeb(req) : owner;
    if (current?.id !== owner?.id || current?.role !== owner?.role || await resolveWorkspace(req, directory) !== cwd) {
      throw Object.assign(new Error("账号或工作区权限已变化"), { status: 403 });
    }
  };
  return { cwd, authorize, owner };
}

function jobKey(owner: ReturnType<typeof requestIdentity>, jobId: string) {
  return JSON.stringify([owner?.role, owner?.id, jobId]);
}

router.post("/jobs/start", async (req, res) => {
  const { directory, jobId, ...source } = jobStart.parse(req.body, validationOptions());
  const { cwd, authorize, owner } = await transcriptionAccess(req, res, directory);
  res.set("Cache-Control", "no-store").json(success(startScriptTranscription({
    key: jobKey(owner, jobId), jobId, directory: cwd, source, authorize, actor: owner,
  })));
});

router.post("/jobs/status", async (req, res) => {
  const { directory, jobId } = jobRequest.parse(req.body, validationOptions());
  const { cwd, owner } = await transcriptionAccess(req, res, directory);
  res.set("Cache-Control", "no-store").json(success(scriptTranscriptionStatus(jobKey(owner, jobId), cwd)));
});

router.post("/jobs/cancel", async (req, res) => {
  const { directory, jobId } = jobRequest.parse(req.body, validationOptions());
  const { cwd, owner } = await transcriptionAccess(req, res, directory);
  res.set("Cache-Control", "no-store").json(success(cancelScriptTranscription(jobKey(owner, jobId), cwd)));
});

router.post("/", async (req, res) => {
  const input = scriptTranscriptionSchema.parse(req.body, validationOptions());
  const { cwd, authorize, owner } = await transcriptionAccess(req, res, input.directory);
  const controller = new AbortController();
  const stream = req.accepts(["json", "text/event-stream"]) === "text/event-stream";
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  const cancel = () => { clearInterval(heartbeat); controller.abort(); };
  const write = (text: string) => {
    if (!res.destroyed && !res.writableEnded) res.write(text);
  };
  res.once("close", cancel);
  req.once("aborted", cancel);
  req.socket.once("close", cancel);
  if (req.aborted || res.destroyed || req.socket.destroyed) cancel();
  try {
    if (stream) {
      await authorize();
      controller.signal.throwIfAborted();
      res.set({ "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store, no-transform", "X-Accel-Buffering": "no" }).flushHeaders();
      write(": ready\n\n");
      heartbeat = setInterval(() => {
        if (!res.writableNeedDrain) write(": waiting\n\n");
      }, 10000);
    }
    const result = await transcribeWorkspaceVideo(cwd, input, controller.signal, authorize, progress => {
      if (stream && !res.writableNeedDrain) write(`event: progress\ndata: ${JSON.stringify(progress)}\n\n`);
    }, { actor: owner ?? null, requestId: randomUUID() });
    if (stream) write(`data: ${JSON.stringify({ result: success(result) })}\n\n`);
    else if (!res.destroyed) res.set("Cache-Control", "no-store").json(success(result));
  } catch (cause) {
    if (!stream || !res.headersSent) throw cause;
    write(`data: ${JSON.stringify({ result: errorFromCause(cause) })}\n\n`);
  } finally {
    clearInterval(heartbeat);
    res.off("close", cancel);
    req.off("aborted", cancel);
    req.socket.off("close", cancel);
    if (stream && res.headersSent && !res.destroyed) res.end();
  }
});

export default router;
