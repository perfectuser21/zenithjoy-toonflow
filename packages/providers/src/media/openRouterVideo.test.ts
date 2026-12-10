import { describe, expect, test } from "bun:test";
import provider, { parseOpenRouterVideoModels } from "./openRouterVideo";

const frameModes = ["text", "endFrameOptional", "startFrameOptional", "startEndRequired"];
const modelRows = [
  ["minimax/hailuo-3", ["imageReference:9"], ["image", "video", "audio"]],
  ["minimax/hailuo-3-max", undefined, ["image"]],
  ["x-ai/grok-imagine-video", ["imageReference:7", "videoReference:1"], ["image", "video"]],
  ["alibaba/happywan", ["imageReference:50", "videoReference:10", "audioReference:10"], ["image", "video", "audio"]],
  ["bytedance/seedance-2.5", ["imageReference:50", "videoReference:10", "audioReference:10"], ["image", "video", "audio"]],
  ["bytedance/seedance-2.5-flash", ["imageReference:50", "videoReference:10", "audioReference:10"], ["image", "video", "audio"]],
] as const;

function catalogModel(id: string, types: readonly string[]) {
  return {
    id,
    supported_durations: [5],
    ...(id === "x-ai/grok-imagine-video" ? { supported_tasks: ["generate", "edit", "extend"] } : {}),
    supported_resolutions: ["2K"],
    supported_aspect_ratios: ["1:1"],
    supported_frame_images: ["first_frame", "last_frame"],
    input_modalities: [{ type: "text" }, ...types.map(type => ({ type }))],
  };
}

function fakeOpenRouter(modelId: string) {
  const requests: Record<string, unknown>[] = [];
  const jobUrl = "https://openrouter.ai/api/v1/videos/test-job";
  const context = {
    models: provider.models.filter(model => model.id === modelId),
    config: { apiKey: "fixture" },
    async saveTaskData() {},
    tool: {
      async fetch(url: string, init?: RequestInit) {
        if (init?.method === "POST") {
          requests.push(JSON.parse(init.body as string));
          return Response.json({ id: "test-job", polling_url: jobUrl });
        }
        if (url === jobUrl) return Response.json({ id: "test-job", status: "completed", unsigned_urls: [`${jobUrl}/content?index=0`] });
        return new Response(new Uint8Array([1, 2, 3]), { headers: { "Content-Type": "video/mp4" } });
      },
    },
  } as unknown as ThisParameterType<typeof provider.generateVideo>;
  return { requests, generate: provider.generateVideo.bind(context) };
}

function image(name: string): MediaInput {
  return { type: "url", url: `https://media.example/${name}.png` };
}

const h3Request: VideoRequest = {
  model: "minimax/hailuo-3", prompt: "参考图片并保持角色一致", duration: 5, ratio: "1:1", resolution: "2K",
};

describe("OpenRouter video reference modes", () => {
  test.each(modelRows)("%s advertises the same reference limits after install and catalog refresh", (id, limits, inputTypes) => {
    const [refreshed] = parseOpenRouterVideoModels({ data: [catalogModel(id, inputTypes)] });
    const installed = provider.models.find(model => model.id === id);
    expect(installed?.mode?.find(Array.isArray)).toEqual(limits);
    expect(refreshed.mode?.find(Array.isArray)).toEqual(limits);
    if (id.startsWith("minimax/")) expect(refreshed.mode?.filter(mode => !Array.isArray(mode))).toEqual(frameModes);
  });

  test("H3 sends three reference images as references with no frame images", async () => {
    const { generate, requests } = fakeOpenRouter(h3Request.model);
    await generate({ ...h3Request, mode: ["imageReference:9"], images: [image("one"), image("two"), image("three")] });
    expect(requests[0].input_references).toEqual(["one", "two", "three"].map(name => ({
      type: "image_url", image_url: { url: `https://media.example/${name}.png` },
    })));
    expect(requests[0]).not.toHaveProperty("frame_images");
  });

  test("H3 preserves the first and last frame roles and rejects adding a reference in the same request", async () => {
    const { generate, requests } = fakeOpenRouter(h3Request.model);
    const frames = { ...h3Request, mode: "startEndRequired" as const, firstFrame: image("start"), lastFrame: image("end") };
    await generate(frames);
    expect(requests[0].frame_images).toEqual([
      { type: "image_url", image_url: { url: "https://media.example/start.png" }, frame_type: "first_frame" },
      { type: "image_url", image_url: { url: "https://media.example/end.png" }, frame_type: "last_frame" },
    ]);
    await expect(generate({ ...frames, images: [image("reference")] })).rejects.toThrow("首尾帧与参考素材不能同时提交");
    expect(requests).toHaveLength(1);
  });

  test("Seedance 2.5 rejects exceeding the total reference limit before submission", async () => {
    const { generate, requests } = fakeOpenRouter("bytedance/seedance-2.5");
    await expect(generate({
      ...h3Request, model: "bytedance/seedance-2.5", resolution: "720p",
      images: Array.from({ length: 50 }, (_, i) => image(`image-${i}`)),
      videos: [{ type: "url", url: "https://media.example/reference.mp4" }],
    })).rejects.toThrow("参考素材合计最多 50 个");
    expect(requests).toHaveLength(0);
  });
  test("Grok editing and continuation use the source video without generation-only parameters", async () => {
    const { generate, requests } = fakeOpenRouter("x-ai/grok-imagine-video");
    const source = { type: "url", url: "https://media.example/source.mp4" } as const;
    const request: VideoRequest = {
      ...h3Request, model: "x-ai/grok-imagine-video", resolution: "720p", generateAudio: false, videos: [source],
    };
    await generate({ ...request, other: { openRouterVideoTask: "edit" } });
    await generate({ ...request, duration: 3, other: { openRouterVideoTask: "extend" } });
    expect(requests[0]).toEqual({
      model: request.model, prompt: request.prompt, task: "edit",
      input_references: [{ type: "video_url", video_url: { url: source.url } }],
    });
    expect(requests[1]).toEqual({ ...requests[0], task: "extend", duration: 3 });
    await expect(generate(request)).rejects.toThrow("请选择编辑视频或延长视频");
    expect(requests).toHaveLength(2);
  });

});

test.each(["google/gemini-omni-1.1-flash", "google/gemini-omni-1.2-flash"])(
  "%s sends duration but no aspect_ratio for edit and extend", async model => {
    const { generate, requests } = fakeOpenRouter(model);
    const video: MediaInput = { type: "url", url: "https://media.example/source.mp4" };
    const request: VideoRequest = { model, prompt: "修改参考视频", duration: 5, ratio: "16:9", resolution: "720p", videos: [video] };
    await generate({ ...request, other: { openRouterVideoTask: "edit" } });
    await generate({ ...request, other: { openRouterVideoTask: "extend" } });
    await generate({ ...request, other: { openRouterVideoTask: "generate" } });
    expect(requests[0]).toMatchObject({ task: "edit", duration: 5, resolution: "720p" });
    expect(requests[1]).toMatchObject({ task: "extend", duration: 5, resolution: "720p" });
    expect(requests[0]).not.toHaveProperty("aspect_ratio");
    expect(requests[1]).not.toHaveProperty("aspect_ratio");
    expect(requests[2]).toMatchObject({ task: "generate", aspect_ratio: "16:9" });
  },
);

test.each([
  ["alibaba/wan-3.0", ["imageReference:10", "videoReference:5", "audioReference:5"], ["image", "video", "audio"]],
  ["alibaba/wan-3.0-prime", ["imageReference:10", "videoReference:5", "audioReference:5"], ["image", "video", "audio"]],
  ["alibaba/happyhorse-1.0", ["imageReference:9"], ["image"]],
  ["alibaba/happyhorse-1.1", ["imageReference:9"], ["image"]],
  ["x-ai/grok-imagine-video-1.5", ["imageReference:14"], ["image"]],
  ["heygen/heygen-video-1", ["imageReference:9", "audioReference:1"], ["image", "audio"]],
  ["google/gemini-omni-1.1-flash", ["imageReference:10", "videoReference:1"], ["image", "video"]],
  ["google/gemini-omni-1.2-flash", ["imageReference:10", "videoReference:1"], ["image", "video"]],
] as const)("%s retains the staging reference limits in the install and refresh catalogs", (id, modes, types) => {
  expect(provider.models.find(model => model.id === id)?.mode?.find(Array.isArray)).toEqual(modes);
  expect(parseOpenRouterVideoModels({ data: [catalogModel(id, types)] })[0]?.mode?.find(Array.isArray)).toEqual(modes);
});
