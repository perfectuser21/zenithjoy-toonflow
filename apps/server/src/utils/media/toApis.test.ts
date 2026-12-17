import { expect, test } from "bun:test";
import toApis from "@toonflow/providers/media/toApis";

type ToApisContext = ThisParameterType<NonNullable<typeof toApis.generateVideo>>;
function toApisContext(fetchRequest: typeof fetch, saves: Record<string, unknown>[] = []) {
  const tool = new Proxy({
    fetch: fetchRequest,
    errorMessage: (value: unknown) => value instanceof Error ? value.message : "",
  }, { get(target, property, receiver) {
    if (Reflect.has(target, property)) return Reflect.get(target, property, receiver);
    throw new Error(`ToAPIs 回归调用了未配置的供应商工具 ${String(property)}`);
  } }) as ToApisContext["tool"];
  return {
    config: { apiKey: "fixture-toapis-key", baseUrl: "https://api.toapis.cn" },
    saveTaskData: async (data: Record<string, unknown>) => { saves.push(data); },
    tool,
  } satisfies ToApisContext;
}

const toApisUrl = (name: string, mimeType: string) => ({ type: "url" as const, url: `https://assets.example/${name}`, mimeType });

test("ToAPIs Seedance 2 maps frame and reference modes without retrying unknown submissions", async () => {
  const requests: { url: string; method: string; body?: Record<string, unknown> }[] = [];
  const saves: Record<string, unknown>[] = [];
  let taskNumber = 0;
  const fetchRequest = Object.assign(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    requests.push({ url, method, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
    if (method === "POST") return Response.json({ id: `task_${++taskNumber}` });
    return Response.json({ id: url.endsWith("task_1") ? "task_1" : "task_2", status: "completed",
      result: { data: [{ url: "https://files.toapis.com/result.mp4" }] } });
  }, { preconnect: fetch.preconnect }) as typeof fetch;
  const context = toApisContext(fetchRequest, saves);
  const common = { model: "seedance-2", prompt: "镜头缓慢推进", duration: 5, ratio: "16:9", resolution: "720p" };
  await toApis.generateVideo.call(context, {
    ...common,
    firstFrame: toApisUrl("first.png", "image/png"),
    lastFrame: toApisUrl("last.png", "image/png"),
  });
  expect(requests[0]?.body).toMatchObject({
    model: "seedance-2", duration: 5, aspect_ratio: "16:9",
    image_with_roles: [
      { url: "https://assets.example/first.png", role: "first_frame" },
      { url: "https://assets.example/last.png", role: "last_frame" },
    ],
  });
  expect(requests[0]?.body).not.toHaveProperty("video_with_roles");
  await toApis.generateVideo.call(context, {
    ...common,
    prompt: "保持{{ref 1}}到{{ref 4}}的主体一致",
    images: [1, 2, 3, 4].map(index => toApisUrl(`reference${index}.png`, "image/png")),
    referenceOrder: [0, 1, 2, 3].map(index => ({ type: "image" as const, index })),
  });
  expect(requests[2]?.body).toMatchObject({
    prompt: "保持图片1到图片4的主体一致",
    image_with_roles: [1, 2, 3, 4].map(index => ({ url: `https://assets.example/reference${index}.png`, role: "reference_image" })),
  });
  expect(saves).toEqual([
    { kind: "toApis", state: "submitting" },
    { kind: "toApis", state: "accepted", taskId: "task_1", apiOrigin: "https://api.toapis.cn", accountHash: expect.any(String), deadline: expect.any(Number) },
    { kind: "toApis", state: "submitting" },
    { kind: "toApis", state: "accepted", taskId: "task_2", apiOrigin: "https://api.toapis.cn", accountHash: expect.any(String), deadline: expect.any(Number) },
  ]);

  for (const invalid of [
    { ...common, duration: 3 },
    { ...common, duration: 16 },
    { ...common, images: Array.from({ length: 10 }, (_, index) => toApisUrl(`${index}.png`, "image/png")) },
    { ...common, audios: [toApisUrl("only.mp3", "audio/mpeg")] },
    { ...common, firstFrame: toApisUrl("first.png", "image/png"), images: [toApisUrl("reference.png", "image/png")] },
    { ...common, mode: "text" as const, images: [toApisUrl("reference.png", "image/png")] },
    { ...common, firstFrame: { type: "base64" as const, data: "", mimeType: "image/png" } },
  ]) await expect(toApis.generateVideo.call(context, invalid)).rejects.toMatchObject({ code: "MEDIA_TASK_FAILED" });

  let unknownSubmissions = 0;
  const unknownFetch = Object.assign(async () => { unknownSubmissions++; throw new Error("提交响应丢失"); },
    { preconnect: fetch.preconnect }) as typeof fetch;
  const unknownSaves: Record<string, unknown>[] = [];
  const unknownContext = toApisContext(unknownFetch, unknownSaves);
  await expect(toApis.generateVideo.call(unknownContext, common)).rejects.toThrow("提交响应丢失");
  await expect(toApis.resumeTask.call(unknownContext, { kind: "toApis", state: "submitting" })).rejects.toThrow("不能重新提交");
  expect(unknownSubmissions).toBe(1);
  expect(unknownSaves).toEqual([{ kind: "toApis", state: "submitting" }]);

  const unavailableSaves: Record<string, unknown>[] = [];
  const unavailableFetch = Object.assign(async () => Response.json({ error: { message: "上游暂不可用" } }, { status: 503 }),
    { preconnect: fetch.preconnect }) as typeof fetch;
  const unavailable = toApis.generateVideo.call(toApisContext(unavailableFetch, unavailableSaves), common);
  await expect(unavailable).rejects.toThrow("提交结果未知");
  await expect(unavailable).rejects.not.toMatchObject({ code: "MEDIA_TASK_FAILED" });
  expect(unavailableSaves).toEqual([{ kind: "toApis", state: "submitting" }]);
});

test("ToAPIs Seedance 2 resumes an accepted task with one GET and safe fallback output", async () => {
  const requests: { url: string; method?: string }[] = [];
  const fetchRequest = Object.assign(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    requests.push({ url: String(input), method: init?.method });
    return Response.json({ id: "task_accepted", status: "completed",
      result: { data: [{ url: "http://unsafe.example/result.mp4", fallback_url: "https://files.toapis.com/safe.mp4" }] } });
  }, { preconnect: fetch.preconnect }) as typeof fetch;
  const saves: Record<string, unknown>[] = [];
  const result = await toApis.resumeTask.call(toApisContext(fetchRequest, saves), {
    kind: "toApis", state: "accepted", taskId: "task_accepted", deadline: Date.now() + 60_000,
  });
  expect(requests).toEqual([{ url: "https://api.toapis.cn/v1/videos/generations/task_accepted", method: undefined }]);
  expect(result).toEqual([{ type: "url", mediaType: "video", mimeType: "video/mp4", url: "https://files.toapis.com/safe.mp4" }]);
  expect(saves).toEqual([]);
});
