import { errorFromCause } from "@/lib/responseFormat";
import { transcribeWorkspaceVideo, type TranscriptionProgress } from "./scriptTranscription";
import type { SpeakerTranscriptionContext } from "./scriptDiarization";

type Source = Parameters<typeof transcribeWorkspaceVideo>[1];
type Transcript = Awaited<ReturnType<typeof transcribeWorkspaceVideo>>;
type JobState =
  | { state: "running"; progress: TranscriptionProgress }
  | { state: "succeeded"; transcript: Transcript }
  | { state: "failed"; code: number; message: string }
  | { state: "canceled" };
type Job = { directory: string; source: Source; result: JobState; controller: AbortController };

const jobs = new Map<string, Job>();
const canceledBeforeStart = new Map<string, string>();
const jobLimit = 128;
const resultRetention = 10 * 60 * 1000;
let activeJob: Job | undefined;

function reject(message: string, status: number) {
  return Object.assign(new Error(message), { status });
}

function findJob(key: string, directory: string) {
  const job = jobs.get(key);
  const boundDirectory = job?.directory ?? canceledBeforeStart.get(key);
  if (boundDirectory && boundDirectory !== directory) throw reject("此工作区没有这个转写任务", 404);
  return job;
}

function logJob(jobId: string, result: JobState, elapsedMs?: number) {
  try {
    console.info(JSON.stringify({
      event: "scriptTranscription", jobId, state: result.state, elapsedMs,
      status: result.state === "failed" ? result.code : undefined,
    }));
  } catch { /* Logging must not interrupt a job. */ }
}

export function startScriptTranscription({
  key, jobId, directory, source, authorize, actor,
}: {
  key: string; jobId: string; directory: string; source: Source; authorize: () => Promise<void>; actor?: SpeakerTranscriptionContext["actor"];
}): JobState {
  const existing = findJob(key, directory);
  if (existing) {
    if (existing.source.path !== source.path || existing.source.revision !== source.revision
      || Boolean(existing.source.identifySpeakers) !== Boolean(source.identifySpeakers)) {
      throw reject("这个转写任务已绑定另一份视频或转写方式", 409);
    }
    return existing.result;
  }
  if (canceledBeforeStart.get(key) === directory) return { state: "canceled" };
  if (activeJob || jobs.size >= jobLimit) throw reject("服务器转写繁忙，请稍后重试", 429);

  const job: Job = {
    directory, source, controller: new AbortController(), result: { state: "running", progress: { phase: "readingAudio" } },
  };
  jobs.set(key, job);
  activeJob = job;
  const startedAt = Date.now();
  logJob(jobId, job.result);
  void transcribeWorkspaceVideo(directory, source, job.controller.signal, authorize, progress => {
    if (job.result.state === "running") job.result = { state: "running", progress };
  }, { actor: actor ?? null, requestId: jobId }).then(transcript => {
    if (job.result.state === "running") job.result = { state: "succeeded", transcript };
  }, cause => {
    if (job.result.state === "running") {
      const { code, message } = errorFromCause(cause);
      job.result = { state: "failed", code, message };
    }
  }).finally(() => {
    activeJob = undefined;
    setTimeout(() => jobs.delete(key), resultRetention).unref();
    logJob(jobId, job.result, Date.now() - startedAt);
  });
  return job.result;
}

export function scriptTranscriptionStatus(key: string, directory: string): JobState {
  const job = findJob(key, directory);
  if (!job) throw reject("转写任务已失效，请重新提取文案", 404);
  return job.result;
}

export function cancelScriptTranscription(key: string, directory: string): JobState {
  const job = findJob(key, directory);
  if (job) {
    if (job.result.state === "running") {
      job.result = { state: "canceled" };
      job.controller.abort();
    }
    return job.result;
  }
  if (!canceledBeforeStart.has(key)) {
    if (canceledBeforeStart.size >= jobLimit) throw reject("转写取消过于频繁，请稍后重试", 429);
    canceledBeforeStart.set(key, directory);
    setTimeout(() => canceledBeforeStart.delete(key), 30_000).unref();
  }
  return { state: "canceled" };
}
