import { createHash } from "node:crypto";
import { resolve4 } from "node:dns/promises";
import { createServer } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "ssh2";
import { autoDlWeights, h3Graph, type H3Media, type H3Mode, type H3Ratio } from "./autoDlH3Graph";

const comfyPort = 8190;

export function autoDlError(message: string, status = 400) {
  return Object.assign(new Error(message), { status });
}

function parseAutoDlSsh(value: string) {
  const target = "(root)@(connect\\.[a-z0-9-]{1,50}\\.(?:seetacloud\\.com|autodl\\.com)|region-\\d{1,4}\\.autodl\\.com)";
  const source = value.trim();
  const first = new RegExp(`^ssh[ \\t]+-p[ \\t]+(\\d{1,5})[ \\t]+${target}$`).exec(source);
  const last = new RegExp(`^ssh[ \\t]+${target}[ \\t]+-p[ \\t]+(\\d{1,5})$`).exec(source);
  const port = Number(first?.[1] ?? last?.[3]);
  const host = first?.[3] ?? last?.[2];
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) throw autoDlError("请粘贴 AutoDL 控制台里的完整 SSH 命令");
  return { host, port, username: "root" };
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

async function openVerifiedSsh(host: string, endpoint: Endpoint, fingerprint?: string, password?: string) {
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

const comfyTransferTimeout = 120000;

async function comfyBytes(session: Session, path: string, limit: number, init?: RequestInit, deadline?: AbortSignal) {
  const endpoint = path.split("?", 1)[0]!;
  const transfer = endpoint === "/upload/image" || endpoint === "/view";
  const step = endpoint === "/upload/image" ? "向 AutoDL 传输参考素材"
    : endpoint === "/view" ? "从 AutoDL 取回成片"
    : endpoint === "/prompt" ? "提交 AutoDL 视频生成任务"
    : endpoint.startsWith("/history/") ? "查询 AutoDL 视频生成进度" : "读取 AutoDL 服务状态";
  const timeout = AbortSignal.timeout(transfer ? comfyTransferTimeout : 30000);
  const signal = deadline ? AbortSignal.any([deadline, timeout]) : timeout;
  const transportFailure = () => Object.assign(
    autoDlError(timeout.aborted ? `${step}超时` : `${step}时连接中断`, timeout.aborted ? 504 : 502),
    { autoDlStep: step },
  );
  let response: Response;
  try {
    response = await fetch(session.url + path, { ...init, redirect: "error", signal });
  } catch {
    deadline?.throwIfAborted();
    throw transportFailure();
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw autoDlError(`${step}失败，请检查远程环境和工作流`, 422);
  }
  try {
    return await boundedBytes(response, limit);
  } catch (cause) {
    deadline?.throwIfAborted();
    if (timeout.aborted || cause instanceof TypeError) throw transportFailure();
    throw cause;
  }
}

async function comfyJson<T>(session: Session, path: string, init?: RequestInit, signal?: AbortSignal): Promise<T> {
  return JSON.parse((await comfyBytes(session, path, 2 * 1024 * 1024, init, signal)).toString());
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

async function validateH3(session: Session, mode?: H3Mode, media: H3Media[] = []) {
  type NodeSpec = { input?: { required?: Record<string, unknown[]> } };
  const required = new Map<string, [string, string][]>([
    ["CLIPLoader", [["clip_name", autoDlWeights.encoder]]],
    ["VAELoader", [["vae_name", autoDlWeights.videoVae], ["vae_name", autoDlWeights.audioVae]]],
  ]);
  const condition = mode === "reference" ? "reference" : "text";
  const samples = media.map(item => ({ ...item, name: "check" }));
  const classes = new Set(Object.values(h3Graph("检查", condition, samples, "16:9", 5, "check")).map(node => node.class_type));
  if (!mode) classes.delete("MiniMaxH3ImageToVideo");
  await Promise.all([...classes].map(async name => {
    const payload = await comfyJson<Record<string, NodeSpec>>(session, `/object_info/${name}`);
    const spec = payload[name];
    if (!spec) throw autoDlError(`缺少 ComfyUI 节点 ${name}`, 422);
    if (name === "DiffusionModelLoaderKJ") {
      const values = spec.input?.required?.model_name?.[0];
      const accepted = mode === "reference" ? [autoDlWeights.reference] : mode ? [autoDlWeights.keyframe] : [autoDlWeights.reference, autoDlWeights.keyframe];
      if (!Array.isArray(values) || !accepted.some(weight => values.includes(weight))) throw autoDlError("GPU 缺少这个模式需要的 H3 权重", 422);
    }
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
      socket.setTimeout(comfyTransferTimeout + 5000, () => socket.destroy());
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
  prompt: string;
  referenceOrder?: ({ type: "image" | "video" | "audio"; index: number } | { type: "firstFrame" | "lastFrame" | "text" })[];
  mode: H3Mode; media: (H3Media & { blob: Blob; extension: string })[]; ratio: H3Ratio; duration: number; id: string; signal: AbortSignal;
}) {
  const session = sessions.get(owner);
  if (!session) throw autoDlError("请先连接 AutoDL GPU", 409);
  if (session.busy || connecting.has(owner)) throw autoDlError("当前 GPU 连接正在处理请求", 409);
  session.busy = true;
  const generationTimeout = AbortSignal.timeout(18 * 60 * 1000);
  const signal = AbortSignal.any([options.signal, generationTimeout]);
  const prefix = `toonflow-${options.id}`;
  try {
    await validateH3(session, options.mode, options.media);
    if (options.mode !== "reference") {
      await new Promise<void>((resolve, reject) => {
        const fail = () => reject(autoDlError("GPU 上的 FL2VA 权重尚未就绪，文生视频和首尾帧需要这个权重", 422));
        const timer = setTimeout(fail, 5000);
        const path = autoDlWeights.keyframe;
        const command = `test -s '/root/ComfyUI/models/diffusion_models/${path}' || test -s '/root/autodl-tmp/models/diffusion_models/${path}'`;
        session.client.exec(command, (error, stream) => {
          if (error) { clearTimeout(timer); fail(); return; }
          stream.resume();
          stream.stderr.resume();
          stream.on("error", () => { clearTimeout(timer); fail(); });
          stream.once("close", (code: number) => { clearTimeout(timer); if (code === 0) resolve(); else fail(); });
        });
      });
    }
    const assets: (H3Media & { name: string })[] = [];
    for (const [index, { blob, extension, ...item }] of options.media.entries()) {
      const form = new FormData();
      const filename = `${prefix}-ref${index}.${extension}`;
      form.append("image", blob, filename);
      const { name, subfolder, type } = await comfyJson<{ name: string; subfolder: string; type: string }>(session, "/upload/image", { method: "POST", body: form }, signal);
      if (name !== filename || subfolder || type !== "input") throw autoDlError("远端返回了无效的参考素材地址", 502);
      assets.push({ ...item, name });
    }
    const prompt = options.prompt.replace(/\{\{ref (\d+)\}\}/g, (_marker, number: string) => {
      const input = options.referenceOrder?.[Number(number) - 1];
      if (input?.type === "firstFrame") return "首帧";
      if (input?.type === "lastFrame") return "尾帧";
      if (input?.type === "text") return `参考 ${number}`;
      if (input && "index" in input && assets.filter(item => item.role === input.type)[input.index]) {
        if (input.type === "image") return `<Picture ${input.index + 1}>`;
        if (input.type === "video") return `<Video ${input.index + 1}>`;
        return `<Audio ${input.index + 1}>`;
      }
      throw autoDlError(`无法识别提示词中的参考 ${number}`);
    });
    const data = h3Graph(prompt, options.mode, assets, options.ratio, options.duration, prefix);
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
      const video = await comfyBytes(session, "/view?" + query, 80 * 1024 * 1024, undefined, signal);
      if (video.subarray(4, 8).toString() !== "ftyp") throw autoDlError("远端返回的结果不是 MP4", 502);
      return video;
    }
  } catch (cause) {
    options.signal.throwIfAborted();
    if (generationTimeout.aborted) throw autoDlError("AutoDL 本次生成超过 18 分钟，请先检查 GPU 任务是否已出片", 504);
    throw cause;
  } finally { session.busy = false; }
}
