import { z } from "@toonflow/nodes-scaffold/runtime";

const requestTimeout = 12_000;
const pollInterval = 1000;
const transcriptionTimeout = 9 * 60_000;
const responseSchema = z.object({ code: z.number(), data: z.unknown(), message: z.string() });
const transcriptSchema = z.object({
  text: z.string().max(20000),
  revision: z.string().regex(/^[a-f0-9]{64}$/),
  segments: z.array(z.object({
    speaker: z.string().trim().min(1).max(80),
    text: z.string().trim().min(1).max(2000),
    start: z.number().finite().nonnegative(),
    end: z.number().finite().positive(),
  }).refine(segment => segment.end > segment.start)).min(1).max(100).optional(),
});
export type ScriptTranscript = z.infer<typeof transcriptSchema>;
const progressSchema = z.discriminatedUnion("phase", [
  z.object({ phase: z.literal("readingAudio") }),
  z.object({ phase: z.literal("recognizing"), percent: z.number().min(0).max(100) }),
]);
const jobSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("running"), progress: progressSchema }),
  z.object({ state: z.literal("succeeded"), transcript: transcriptSchema }),
  z.object({ state: z.literal("failed"), code: z.number(), message: z.string() }),
  z.object({ state: z.literal("canceled") }),
]);

type JobRequest = { directory: string; jobId: string };
type Source = { directory: string; path: string; revision?: string; identifySpeakers?: boolean };

async function requestJob(action: "start" | "status" | "cancel", body: JobRequest, signal?: AbortSignal) {
  const request = new AbortController();
  const abort = () => request.abort(signal?.reason);
  if (signal?.aborted) abort();
  signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(() => request.abort(), requestTimeout);
  try {
    const response = await fetch("/api/workspaces/transcribe/jobs/" + action, {
      method: "POST", headers: { "Accept": "application/json", "Content-Type": "application/json", "x-toonflow-workspace": "1" },
      body: JSON.stringify(body), signal: request.signal, keepalive: action === "cancel",
    });
    if ([502, 503, 504].includes(response.status) || response.status >= 520) {
      void response.body?.cancel().catch(() => {});
      return;
    }
    const payload = responseSchema.safeParse(await response.json().catch(error => {
      if (error instanceof SyntaxError) return undefined;
      throw error;
    }));
    if (!payload.success && response.status >= 500) return;
    if (!payload.success) throw new Error("服务器未返回有效的转写任务，请重试");
    const allowBrowser = response.headers.get("X-Toonflow-Browser-ASR") === "allow";
    if (!response.ok) return { job: { state: "failed" as const, code: response.status, message: payload.data.message }, allowBrowser };
    return { job: jobSchema.parse(payload.data.data), allowBrowser };
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    if (request.signal.aborted || error instanceof TypeError) return;
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

function waitForPoll(signal?: AbortSignal) {
  return new Promise<void>(resolve => {
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, pollInterval);
    if (signal?.aborted) finish();
    else signal?.addEventListener("abort", finish, { once: true });
  });
}

async function cancelJob(job: JobRequest) {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (await requestJob("cancel", job)) return;
    await waitForPoll();
  }
}

export async function transcribeOnServer(source: Source, signal: AbortSignal, onStatus: (message: string) => void, canUseBrowser: () => boolean) {
  const job = { directory: source.directory, jobId: crypto.randomUUID() };
  const deadline = Date.now() + transcriptionTimeout;
  let accepted = false;
  try {
    while (Date.now() < deadline) {
      if (signal.aborted) throw signal.reason;
      const response = accepted ? await requestJob("status", job, signal) : await requestJob("start", { ...source, ...job }, signal);
      if (signal.aborted) throw signal.reason;
      if (!response) {
        onStatus("与服务器的连接暂时中断，正在恢复转写…");
      } else {
        const { job: state, allowBrowser } = response;
        if (state.state === "succeeded") return state.transcript;
        if (state.state === "canceled") throw new DOMException("转写已取消", "AbortError");
        if (state.state === "failed") {
          if (allowBrowser && [415, 503].includes(state.code) && canUseBrowser()) return;
          throw new Error(state.message || "服务器转写失败，请重试");
        }
        accepted = true;
        onStatus(state.progress.phase === "readingAudio" ? "正在读取视频音轨…" : `服务器正在识别文案 ${state.progress.percent}%`);
      }
      await waitForPoll(signal);
    }
    throw new Error("服务器转写连接长时间未恢复，请重试");
  } finally {
    if (signal.aborted || Date.now() >= deadline) void cancelJob(job).catch(() => {});
  }
}
