import { createHash, randomInt } from "node:crypto";
import { resolve4 } from "node:dns/promises";
import { createServer } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "ssh2";

const weights = {
  diffusion: "minimax/minimax_h3_ref2va_pruned_nvfp4.safetensors",
  encoder: "qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors",
  videoVae: "minimax_h3_video_vae_fp16.safetensors",
  audioVae: "minimax_h3_audio_vae_fp32.safetensors",
};
const comfyPort = 8190;
const ratios = { "16:9": [848, 480], "9:16": [480, 848] } as const;
type H3Ratio = keyof typeof ratios;
type Input = Record<string, string | number | boolean | [string, number]>;
type Graph = Record<string, { class_type: string; inputs: Input }>;

export function autoDlError(message: string, status = 400) {
  return Object.assign(new Error(message), { status });
}

export function parseAutoDlSsh(value: string) {
  const target = "(root)@(connect\\.[a-z0-9-]{1,50}\\.(?:seetacloud\\.com|autodl\\.com)|region-\\d{1,4}\\.autodl\\.com)";
  const source = value.trim();
  const first = new RegExp(`^ssh[ \\t]+-p[ \\t]+(\\d{1,5})[ \\t]+${target}$`).exec(source);
  const last = new RegExp(`^ssh[ \\t]+${target}[ \\t]+-p[ \\t]+(\\d{1,5})$`).exec(source);
  const port = Number(first?.[1] ?? last?.[3]);
  const host = first?.[3] ?? last?.[2];
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) throw autoDlError("请粘贴 AutoDL 控制台里的完整 SSH 命令");
  return { host, port, username: "root" };
}

export function h3Graph(prompt: string, image: string, ratio: H3Ratio, duration: number, prefix: string): Graph {
  const [width, height] = ratios[ratio];
  const frames = Math.ceil((duration * 24 - 5) / 17) * 17 + 5;
  return {
    "2": { class_type: "CLIPLoader", inputs: { clip_name: weights.encoder, type: "minimax", device: "default" } },
    "3": { class_type: "VAELoader", inputs: { vae_name: weights.videoVae } },
    "4": { class_type: "VAELoader", inputs: { vae_name: weights.audioVae } },
    "5": { class_type: "MiniMaxH3SigmaShift", inputs: { shift_video: 12, shift_audio: 3, model: ["24", 0] } },
    "11": { class_type: "RandomNoise", inputs: { noise_seed: randomInt(2 ** 32) } },
    "12": { class_type: "KSamplerSelect", inputs: { sampler_name: "res_multistep" } },
    "14": { class_type: "BasicGuider", inputs: { model: ["5", 0], conditioning: ["108", 0] } },
    "15": { class_type: "SamplerCustomAdvanced", inputs: { noise: ["11", 0], guider: ["14", 0], sampler: ["12", 0], sigmas: ["200", 0], latent_image: ["108", 1] } },
    "16": { class_type: "VAEDecode", inputs: { samples: ["15", 0], vae: ["3", 0] } },
    "17": { class_type: "VAEDecodeAudio", inputs: { samples: ["15", 0], vae: ["4", 0] } },
    "24": { class_type: "DiffusionModelLoaderKJ", inputs: { model_name: weights.diffusion, weight_dtype: "default", compute_dtype: "default", patch_cublaslinear: false, sage_attention: "auto", enable_fp16_accumulation: true } },
    "104": { class_type: "LoadImage", inputs: { image } },
    "108": { class_type: "MiniMaxH3ReferenceToVideo", inputs: { prompt, width, height, length: frames, ref_image_size: "match", clip: ["2", 0], vae: ["3", 0], audio_vae: ["4", 0], "ref_images.ref_image_0": ["104", 0] } },
    "124": { class_type: "VHS_VideoCombine", inputs: { frame_rate: 24, loop_count: 0, filename_prefix: prefix, format: "video/h264-mp4", pix_fmt: "yuv420p", crf: 16, save_metadata: false, trim_to_audio: false, pingpong: false, save_output: true, images: ["16", 0], audio: ["17", 0] } },
    "200": { class_type: "BasicScheduler", inputs: { scheduler: "simple", steps: 20, denoise: 1, model: ["5", 0] } },
  };
}

async function publicAddress(host: string) {
  const addresses = await Promise.race([resolve4(host), sleep(5000).then(() => [])]).catch(() => []);
  const address = addresses.find(value => {
    const [a, b] = value.split(".").map(Number);
    return a !== undefined && b !== undefined && a > 0 && a < 224 && ![10, 127].includes(a)
      && !(a === 100 && b >= 64 && b < 128) && !(a === 169 && b === 254) && !(a === 172 && b >= 16 && b < 32)
      && !(a === 192 && [0, 168].includes(b)) && !(a === 198 && [18, 19, 51].includes(b)) && !(a === 203 && b === 0);
  });
  if (!address) throw autoDlError("找不到可访问的 AutoDL SSH 地址", 422);
  return address;
}

type Endpoint = ReturnType<typeof parseAutoDlSsh>;
type Session = { client: Client; url: string; endpoint: Endpoint; gpu: string; close: () => void; busy: boolean };
const sessions = new Map<string, Session>();
const connecting = new Set<string>();

export async function openVerifiedSsh(host: string, endpoint: Endpoint, fingerprint?: string, password?: string) {
  const client = new Client();
  let seenFingerprint = "";
  const expected = fingerprint;
  let secret = password;
  password = undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      client.on("error", reject).once("ready", resolve).once("close", () => reject(autoDlError("SSH 连接已关闭", 422)));
      client.connect({
        host, port: endpoint.port, username: endpoint.username, readyTimeout: 12000,
        keepaliveInterval: 15000, keepaliveCountMax: 3,
        hostVerifier(key: Buffer) {
          seenFingerprint = `SHA256:${createHash("sha256").update(key).digest("base64").replace(/=+$/, "")}`;
          return seenFingerprint === expected;
        },
        authHandler(_methods, _partial, next) {
          const value = secret;
          secret = undefined;
          if (value === undefined) client.end();
          else {
            const method = { type: "password" as const, username: endpoint.username, password: value };
            try { next(method); }
            finally { method.password = ""; }
          }
        },
      });
    });
    return { client, fingerprint: seenFingerprint };
  } catch {
    client.destroy();
    if (!expected && seenFingerprint) return { fingerprint: seenFingerprint };
    if (seenFingerprint && seenFingerprint !== expected) throw autoDlError("SSH 主机指纹已变化，请重新检查实例", 409);
    throw autoDlError(seenFingerprint ? "SSH 认证失败，请核对密码" : "SSH 连接失败，请检查实例已开机且端口正确", 422);
  } finally {
    secret = undefined;
  }
}

export async function probeAutoDl(command: string) {
  const endpoint = parseAutoDlSsh(command);
  return { fingerprint: (await openVerifiedSsh(await publicAddress(endpoint.host), endpoint)).fingerprint };
}

function closeSession(owner: string, session: Session) {
  if (sessions.get(owner) === session) sessions.delete(owner);
  session.close();
}

export function autoDlStatus(owner: string) {
  const session = sessions.get(owner);
  return session ? { connected: true as const, host: session.endpoint.host, port: session.endpoint.port, gpu: session.gpu, busy: session.busy }
    : { connected: false as const };
}

export function disconnectAutoDl(owner: string) {
  const session = sessions.get(owner);
  if (connecting.has(owner) || session?.busy) throw autoDlError("请等待当前连接或生成完成", 409);
  if (session) closeSession(owner, session);
}

async function boundedBytes(response: Response, limit: number) {
  const reader = response.body?.getReader();
  if (!reader) throw autoDlError("ComfyUI 返回空响应", 502);
  let total = 0;
  const chunks: Buffer[] = [];
  try {
    for (let item = await reader.read(); !item.done; item = await reader.read()) {
      total += item.value.length;
      if (total > limit) throw autoDlError("ComfyUI 返回的文件过大", 502);
      chunks.push(Buffer.from(item.value));
    }
  } finally { await reader.cancel().catch(() => {}); }
  return Buffer.concat(chunks, total);
}

async function callComfy(session: Session, path: string, init?: RequestInit, deadline?: AbortSignal) {
  const timeout = AbortSignal.timeout(30000);
  const response = await fetch(session.url + path, { ...init, redirect: "error", signal: deadline ? AbortSignal.any([deadline, timeout]) : timeout });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw autoDlError("ComfyUI 请求失败，请检查远程环境和工作流", 422);
  }
  return response;
}

async function comfyJson<T>(session: Session, path: string, init?: RequestInit, signal?: AbortSignal): Promise<T> {
  return JSON.parse((await boundedBytes(await callComfy(session, path, init, signal), 2 * 1024 * 1024)).toString());
}

async function startComfy(client: Client) {
  const command = "if [ -x /root/autodl-tmp/h3-canvas/start-comfy-ui.sh ]; then /bin/bash /root/autodl-tmp/h3-canvas/start-comfy-ui.sh; elif [ -f /root/ComfyUI/main.py ] && [ -x /root/miniconda3/bin/python ]; then cd /root/ComfyUI && nohup /root/miniconda3/bin/python -u main.py --listen 127.0.0.1 --port 8190 --disable-auto-launch </dev/null >/tmp/toonflow-h3-comfy.log 2>&1 & else exit 22; fi";
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(autoDlError("远程启动 ComfyUI 超时", 422)), 8000);
    client.exec(command, (error, stream) => {
      if (error) { clearTimeout(timer); reject(autoDlError("远程实例拒绝启动 ComfyUI", 422)); return; }
      stream.resume();
      stream.stderr.resume();
      stream.on("error", () => { clearTimeout(timer); reject(autoDlError("远程启动 ComfyUI 失败", 422)); });
      stream.once("close", (code: number) => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else reject(autoDlError("实例缺少已安装的 H3 ComfyUI 环境", 422));
      });
    });
  });
}

async function validateH3(session: Session) {
  type NodeSpec = { input?: { required?: Record<string, unknown[]> } };
  const required = new Map<string, [string, string][]>([
    ["DiffusionModelLoaderKJ", [["model_name", weights.diffusion]]],
    ["CLIPLoader", [["clip_name", weights.encoder]]],
    ["VAELoader", [["vae_name", weights.videoVae], ["vae_name", weights.audioVae]]],
  ]);
  const classes = new Set(Object.values(h3Graph("检查", "sample.png", "16:9", 5, "check")).map(node => node.class_type));
  await Promise.all([...classes].map(async name => {
    const payload = await comfyJson<Record<string, NodeSpec>>(session, `/object_info/${name}`);
    const spec = payload[name];
    if (!spec) throw autoDlError(`缺少 ComfyUI 节点 ${name}`, 422);
    for (const [input, weight] of required.get(name) ?? []) {
      const choices = spec.input?.required?.[input];
      const values = choices?.[0];
      if (!Array.isArray(values) || !values.includes(weight)) throw autoDlError(`缺少 H3 权重 ${weight}`, 422);
    }
  }));
}

export async function connectAutoDl(owner: string, command: string, fingerprint: string, password: string) {
  const endpoint = parseAutoDlSsh(command);
  const previous = sessions.get(owner);
  if (connecting.has(owner) || previous?.busy) throw autoDlError("请等待当前连接或生成完成", 409);
  connecting.add(owner);
  try {
    const host = await publicAddress(endpoint.host);
    const authenticated = openVerifiedSsh(host, endpoint, fingerprint, password);
    password = "";
    const { client } = await authenticated;
    if (!client) throw autoDlError("SSH 认证失败", 422);
    const tunnel = createServer(socket => {
      socket.on("error", () => {});
      socket.setTimeout(35000, () => socket.destroy());
      client.forwardOut("127.0.0.1", 0, "127.0.0.1", comfyPort, (error, stream) => {
        if (error || socket.destroyed) { stream?.destroy(); socket.destroy(); return; }
        stream.on("error", () => socket.destroy());
        socket.on("close", () => stream.destroy());
        stream.on("close", () => socket.destroy());
        socket.pipe(stream).pipe(socket);
      });
    });
    let expiry: ReturnType<typeof setTimeout> | undefined;
    const session: Session = {
      client, url: "", endpoint, gpu: "", busy: false,
      close() { clearTimeout(expiry); tunnel.close(); client.destroy(); },
    };
    client.once("close", () => closeSession(owner, session));
    try {
      await new Promise<void>((resolve, reject) => { tunnel.once("error", reject); tunnel.listen(0, "127.0.0.1", resolve); });
      const address = tunnel.address();
      if (!address || typeof address === "string") throw autoDlError("无法建立私有 SSH 转发", 502);
      tunnel.on("error", () => closeSession(owner, session));
      session.url = `http://127.0.0.1:${address.port}`;
      const stats = () => comfyJson<{ devices?: { name?: string; type?: string }[] }>(session, "/system_stats", undefined, AbortSignal.timeout(3500)).catch(() => undefined);
      let worker = await stats();
      if (!worker) {
        await startComfy(client);
        for (let attempt = 0; attempt < 24 && !worker; attempt++) { await sleep(1500); worker = await stats(); }
      }
      const gpu = worker?.devices?.find(device => device.type === "cuda");
      if (!gpu?.name) throw autoDlError("已登录 SSH，但未检测到可用的 CUDA ComfyUI", 422);
      await validateH3(session);
      session.gpu = gpu.name.slice(0, 180);
      if (previous) closeSession(owner, previous);
      sessions.set(owner, session);
      expiry = setTimeout(() => closeSession(owner, session), 12 * 60 * 60 * 1000);
      expiry.unref();
      return autoDlStatus(owner);
    } catch (error) {
      session.close();
      throw error;
    }
  } finally { connecting.delete(owner); }
}

export async function generateAutoDl(owner: string, options: {
  prompt: string; image: Blob; ratio: H3Ratio; duration: number; id: string; signal: AbortSignal;
}) {
  const session = sessions.get(owner);
  if (!session) throw autoDlError("请先连接 AutoDL GPU", 409);
  if (session.busy || connecting.has(owner)) throw autoDlError("当前 GPU 连接正在处理请求", 409);
  session.busy = true;
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(18 * 60 * 1000)]);
  const prefix = `toonflow-${options.id}`;
  try {
    const form = new FormData();
    form.append("image", options.image, `${prefix}.${options.image.type.split("/")[1]}`);
    const { name } = await comfyJson<{ name: string }>(session, "/upload/image", { method: "POST", body: form }, signal);
    if (!/^toonflow-[a-f0-9-]{36}\.(png|jpeg|webp)$/.test(name) || !name.startsWith(prefix + ".")) throw autoDlError("远端返回了无效的参考图名称", 502);
    const data = h3Graph(options.prompt, name, options.ratio, options.duration, prefix);
    const { prompt_id: promptId } = await comfyJson<{ prompt_id: string }>(session, "/prompt",
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ prompt: data }) }, signal);
    if (!/^[a-f0-9-]{36}$/.test(promptId)) throw autoDlError("ComfyUI 返回了无效的生成任务", 502);
    type Job = { status?: { status_str?: string }; outputs?: Record<string, { gifs?: { filename: string; subfolder: string; type: string }[] }> };
    for (;;) {
      await sleep(2300, undefined, { signal });
      const history = (await comfyJson<Record<string, Job>>(session, `/history/${promptId}`, undefined, signal))[promptId];
      if (!history) continue;
      if (history.status?.status_str !== "success") throw autoDlError("H3 生成失败，请查看 AutoDL 上的 ComfyUI 日志", 422);
      const output = history.outputs?.["124"]?.gifs?.find(item => item.type === "output" && !item.subfolder
        && item.filename.startsWith(prefix + "_") && /^[a-z0-9_-]+\.mp4$/i.test(item.filename));
      if (!output) throw autoDlError("H3 未返回 MP4 视频", 422);
      const query = new URLSearchParams({ filename: output.filename, type: "output" });
      const video = await boundedBytes(await callComfy(session, "/view?" + query, undefined, signal), 80 * 1024 * 1024);
      if (video.subarray(4, 8).toString() !== "ftyp") throw autoDlError("远端返回的结果不是 MP4", 502);
      return video;
    }
  } finally { session.busy = false; }
}
