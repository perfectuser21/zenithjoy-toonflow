import { randomInt } from "node:crypto";

export const autoDlWeights = {
  reference: "minimax/minimax_h3_ref2va_pruned_nvfp4.safetensors",
  keyframe: "minimax/minimax_h3_fl2va_pruned_int8_convrot.safetensors",
  encoder: "qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors",
  videoVae: "minimax_h3_video_vae_fp16.safetensors",
  audioVae: "minimax_h3_audio_vae_fp32.safetensors",
};

const ratios = { "16:9": [848, 480], "9:16": [480, 848] } as const;
// FL2VA 对首尾帧的 16 倍下采样潜变量做 2×2 分块，输入尺寸须为 32 的倍数。
const keyframeRatios = { "16:9": [832, 480], "9:16": [480, 832] } as const;
export type H3Ratio = keyof typeof ratios;
export type H3Mode = "text" | "first" | "last" | "firstLast" | "reference";
export type H3MediaRole = "first" | "last" | "image" | "video" | "audio";

export type H3Media = {
  role: H3MediaRole;
  width?: number;
  height?: number;
  sound?: boolean;
};
type UploadedMedia = H3Media & { name: string };
type Input = Record<string, string | number | boolean | [string, number]>;
type Graph = Record<string, { class_type: string; inputs: Input }>;

export function h3Graph(prompt: string, mode: H3Mode, media: UploadedMedia[], ratio: H3Ratio, duration: number, prefix: string): Graph {
  const [width, height] = (mode === "text" || mode === "reference" ? ratios : keyframeRatios)[ratio];
  const frames = Math.min(362, Math.ceil((duration * 24 - 5) / 17) * 17 + 5);
  const reference = mode === "reference";
  const conditioning: Input = { prompt, width, height, length: frames, clip: ["2", 0], vae: ["3", 0] };
  if (reference) Object.assign(conditioning, { ref_image_size: "match", audio_vae: ["4", 0] });
  const graph: Graph = {
    "2": { class_type: "CLIPLoader", inputs: { clip_name: autoDlWeights.encoder, type: "minimax", device: "default" } },
    "3": { class_type: "VAELoader", inputs: { vae_name: autoDlWeights.videoVae } },
    "4": { class_type: "VAELoader", inputs: { vae_name: autoDlWeights.audioVae } },
    "5": { class_type: "MiniMaxH3SigmaShift", inputs: { shift_video: reference ? 12 : 6, shift_audio: 3, model: ["24", 0] } },
    "11": { class_type: "RandomNoise", inputs: { noise_seed: randomInt(2 ** 32) } },
    "12": { class_type: "KSamplerSelect", inputs: { sampler_name: "res_multistep" } },
    "14": { class_type: "BasicGuider", inputs: { model: ["5", 0], conditioning: ["108", 0] } },
    "15": { class_type: "SamplerCustomAdvanced", inputs: { noise: ["11", 0], guider: ["14", 0], sampler: ["12", 0], sigmas: ["200", 0], latent_image: ["108", 1] } },
    "16": { class_type: "VAEDecode", inputs: { samples: ["15", 0], vae: ["3", 0] } },
    "17": { class_type: "VAEDecodeAudio", inputs: { samples: ["15", 0], vae: ["4", 0] } },
    "24": { class_type: "DiffusionModelLoaderKJ", inputs: { model_name: reference ? autoDlWeights.reference : autoDlWeights.keyframe, weight_dtype: "default", compute_dtype: "default", patch_cublaslinear: false, sage_attention: "auto", enable_fp16_accumulation: true } },
    "108": { class_type: reference ? "MiniMaxH3ReferenceToVideo" : "MiniMaxH3ImageToVideo", inputs: conditioning },
    "124": { class_type: "VHS_VideoCombine", inputs: { frame_rate: 24, loop_count: 0, filename_prefix: prefix, format: "video/h264-mp4", pix_fmt: "yuv420p", crf: 16, save_metadata: false, trim_to_audio: false, pingpong: false, save_output: true, images: ["16", 0], audio: ["17", 0] } },
    "200": { class_type: "BasicScheduler", inputs: { scheduler: "simple", steps: 20, denoise: 1, model: ["5", 0] } },
  };
  const counts = { image: 0, video: 0, audio: 0 };
  for (const [index, item] of media.entries()) {
    const node = String(300 + index);
    if (item.role === "video") {
      const number = counts.video++;
      graph[node] = { class_type: "VHS_LoadVideoFFmpeg", inputs: { video: item.name, force_rate: 24, custom_width: item.width ?? 0, custom_height: item.height ?? 0, frame_load_cap: 360, start_time: 0, format: "None" } };
      conditioning[`ref_videos.ref_video_${number}`] = [node, 0];
      if (item.sound) conditioning[`ref_video_audios.ref_video_audio_${number}`] = [node, 2];
    } else if (item.role === "audio") {
      graph[node] = { class_type: "LoadAudio", inputs: { audio: item.name } };
      conditioning[`ref_audios.ref_audio_${counts.audio++}`] = [node, 0];
    } else {
      graph[node] = { class_type: "LoadImage", inputs: { image: item.name } };
      const slot = item.role === "image" ? `ref_images.ref_image_${counts.image++}` : `${item.role}_frame`;
      conditioning[slot] = [node, 0];
    }
  }
  return graph;
}
