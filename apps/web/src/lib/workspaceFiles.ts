import axios from "axios";
import { actualPlatform } from "./platform";
import { toValue, type MaybeRefOrGetter } from "vue";
import { useWorkspaceStore } from "@/stores/workspace";
import { registerApiLanguage } from "@/lib/i18n";
import type { WorkspaceFiles, WorkspaceWriteOptions } from "@toonflow/nodes-scaffold/workspaceFiles";

type WorkspaceEntry = { name: string; path: string; type: "file" | "directory" };
export type TextSnapshot = { text: string; revision: string; encoding: "utf-8" | "utf-8-bom" | "utf-16le" | "utf-16be" };
const workspaceFilesPath = "/api/workspaces/files";
const workspaceReadPath = `${workspaceFilesPath}/read`;
const workspaceHeaders = { "x-toonflow-workspace": "1" };
const client = axios.create({ baseURL: workspaceFilesPath, headers: workspaceHeaders });
const chunkBytes = 16 * 1024 * 1024;
const directWriteBytes = 64 * 1024 * 1024;
const mib = 1024 * 1024;
const interactiveChunkBytes = 4 * mib;
const clipPartBytes = 4 * mib;
const clipDownloadLimit = 128 * mib;
const clipPath = /^assets\/[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\/video\.mp4$/;
const retryWindowMs = 3 * 60 * 1000;
const binaryHeaders = { "Content-Type": "application/octet-stream" };
registerApiLanguage(client);
let directMediaUrls: Promise<boolean> | undefined;
function canUseDirectMediaUrls() {
  // 仅显式配置的服务器部署开放直接媒体URL；本机任意目录仍使用带工作区头的读取。
  if (directMediaUrls) return directMediaUrls;
  const request = retryWorkspaceRequest(() => axios.get("/api/delivery/identity", { timeout: 5000 }), undefined, 3000)
    .then(({ data }) => data.code === 200 && data.data?.capabilities?.directWorkspaceMediaUrls === true)
    .catch(() => {
      if (directMediaUrls === request) directMediaUrls = undefined;
      return false;
    });
  return directMediaUrls = request;
}

function workspaceRetryState(error: unknown) {
  if (!axios.isAxiosError<{ data?: { code?: string } }>(error)) return;
  const status = error.response?.status;
  const code = error.response?.data?.data?.code;
  if (status === 429 && code === "EUPLOADCAPACITY") return "waiting";
  if (status === 400 && code === "EUPLOADINTERRUPTED") return "reconnecting";
  if (status === undefined && ["ERR_NETWORK", "ECONNABORTED", "ETIMEDOUT"].includes(error.code ?? "")) return "reconnecting";
  if (status !== undefined && ([502, 503, 504, 520, 522, 524].includes(status) || (status === 409 && code === "EBUSY"))) return "reconnecting";
}

async function retryWorkspaceRequest<T>(request: () => Promise<T>, signal?: AbortSignal, retryMs = 8000, onRetry?: (state: "waiting" | "reconnecting") => void) {
  let deadline = 0;
  let delay = 500;
  while (true) {
    signal?.throwIfAborted();
    try { return await request(); }
    catch (error) {
      const state = workspaceRetryState(error);
      if (signal?.aborted || !state) throw error;
      deadline ||= Date.now() + retryMs;
      onRetry?.(state);
      do {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          if (state === "waiting") throw error;
          throw new Error("网络连接中断，请重试", { cause: error });
        }
        await waitForTransferRetry(Math.min(delay, remaining), signal);
        delay = Math.min(delay * 2, 5000);
      } while (!navigator.onLine);
    }
  }
}

function waitForTransferRetry(delay: number, signal?: AbortSignal) {
  signal?.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, delay);
    function abort() {
      clearTimeout(timer);
      reject(signal?.reason);
    }
    signal?.addEventListener("abort", abort, { once: true });
  });
}

export function workspaceClipTarget(url: URL) {
  if (url.origin !== window.location.origin || url.pathname !== workspaceReadPath) return;
  const [directory] = url.searchParams.getAll("directory");
  const [path] = url.searchParams.getAll("path");
  if (directory && path && [...url.searchParams].length === 2 && clipPath.test(path)) return { directory, path };
}

class InterruptedClipDownload extends Error {}

async function readClipPart(url: string, start: number, end: number) {
  const response = await fetch(url, {
    headers: { ...workspaceHeaders, Range: `bytes=${start}-${end}` },
    cache: "no-store", redirect: "error", signal: AbortSignal.timeout(120000),
  });
  try {
    // ACT: 同路径形状的普通文件仍可走原生下载。
    if (start === 0 && (response.status === 200
      || (response.status === 416 && response.headers.get("Content-Range") === "bytes */0"))) return;
    if ([502, 503, 504].includes(response.status)) throw new InterruptedClipDownload("网络中断，视频片段下载失败");
    if (response.status !== 206) throw new Error(`视频片段下载失败（HTTP ${response.status}）`);
    const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get("Content-Range") ?? "");
    if (!range) throw new Error("视频片段下载范围无效");
    const [, actualStart, actualEnd, actualTotal] = range;
    const total = Number(actualTotal);
    const lastByte = Number(actualEnd);
    if (!Number.isSafeInteger(total) || total <= start || Number(actualStart) !== start || lastByte !== Math.min(end, total - 1)) {
      throw new Error("视频片段下载范围无效");
    }
    if (start === 0 && total > clipDownloadLimit) return;
    if (total > clipDownloadLimit) throw new Error("视频片段在下载期间已变化");
    const length = lastByte - start + 1;
    const contentLength = response.headers.get("Content-Length");
    if (contentLength !== null && Number(contentLength) !== length) throw new Error("视频片段下载长度无效");
    const contents = await response.blob();
    if (contents.size !== length) throw new InterruptedClipDownload("视频片段未完整接收");
    return {
      contents, lastByte, total,
      etag: response.headers.get("ETag"),
      modified: response.headers.get("Last-Modified"),
    };
  } finally {
    if (!response.bodyUsed) await response.body?.cancel().catch(() => {});
  }
}

async function readClipPartWithRetry(url: string, start: number, end: number) {
  for (let retry = 0; ; retry++) {
    try {
      return await readClipPart(url, start, end);
    } catch (error) {
      const interrupted = error instanceof InterruptedClipDownload || error instanceof TypeError
        || (error instanceof DOMException && error.name === "TimeoutError");
      if (!interrupted || retry === 2) throw error;
      await waitForTransferRetry(500 * (retry + 1));
    }
  }
}

const fileUrls = new Map<string, { directory: string; path: string; url: Promise<string>; users: number; request: AbortController }>();

function cachePath(path: string) {
  return path.replaceAll("\\", "/").split("/").filter(part => part && part !== ".").join("/").toLowerCase();
}

function invalidateUrls(directory: string, path: string) {
  // ACT: 仅失效时保守合并路径写法；实际读取仍交服务端校验，区分大小写的文件最多多读一次。
  directory = cachePath(directory);
  path = cachePath(path);
  for (const [key, entry] of fileUrls) {
    const entryPath = cachePath(entry.path);
    if (cachePath(entry.directory) === directory && (entryPath === path || entryPath.startsWith(`${path}/`))) fileUrls.delete(key);
  }
}

export default function useWorkspaceFiles(directory?: MaybeRefOrGetter<string | undefined>) {
  const workspace = directory === undefined ? useWorkspaceStore() : undefined;
  function getDirectory() {
    const path = directory === undefined ? workspace?.project?.directory : toValue(directory);
    if (!path) throw new Error("请先选择工作目录");
    return path;
  }

  async function list(path = "", signal?: AbortSignal) {
    const { data } = await client.get<{ data: { directory: string; empty: boolean; entries: WorkspaceEntry[] } }>("/list", { params: { directory: getDirectory(), path }, signal });
    return data.data;
  }

  async function read(path: string, signal?: AbortSignal) {
    const directory = getDirectory();
    const { data } = await retryWorkspaceRequest(() =>
      client.get<ArrayBuffer>("/read", { params: { directory, path }, responseType: "arraybuffer", signal }), signal);
    return data;
  }

  async function readRevision(path: string, signal?: AbortSignal) {
    const directory = getDirectory();
    const { data } = await retryWorkspaceRequest(() => client.get<{ data: { revision: string } }>("/read", {
      params: { directory, path, revision: true }, signal,
    }), signal);
    return data.data.revision;
  }

  async function downloadClip(path: string) {
    const url = `${workspaceReadPath}?${new URLSearchParams({ directory: getDirectory(), path })}`;
    const first = await readClipPartWithRetry(url, 0, clipPartBytes - 1);
    if (!first) return;
    const parts = [first.contents];
    for (let start = first.lastByte + 1; start < first.total; start += clipPartBytes) {
      const part = await readClipPartWithRetry(url, start, Math.min(start + clipPartBytes, first.total) - 1);
      if (!part || part.total !== first.total || part.etag !== first.etag || part.modified !== first.modified) {
        throw new Error("视频片段在下载期间已变化");
      }
      parts.push(part.contents);
    }
    return new Blob(parts, { type: first.contents.type || "video/mp4" });
  }

  async function normalizeVideo(path: string, signal?: AbortSignal, mode?: "preview") {
    try {
      const { data } = await client.post<Blob>("/normalizeVideo", { directory: getDirectory(), path, mode }, { responseType: "blob", signal });
      return data;
    } catch (error) {
      if (mode === "preview" && axios.isAxiosError<Blob>(error) && error.response?.data instanceof Blob) {
        const details = await new Response(error.response.data).json().catch(() => undefined);
        if (typeof details?.message === "string") throw new Error(details.message, { cause: error });
      }
      throw error;
    }
  }

  async function importImage(url: string) {
    const { data } = await client.post<{ data: { path: string; mimeType: string } }>("/importImage", { directory: getDirectory(), url });
    return data.data;
  }

  async function postProductVideo(route: "/analyzeProductVideo" | "/indexProductClips", input: object, signal?: AbortSignal) {
    try {
      const { data } = await client.post<{ data: unknown }>(route, { ...input, directory: getDirectory() }, { signal });
      return data.data;
    } catch (error) {
      if (axios.isAxiosError<{ message?: string }>(error) && typeof error.response?.data?.message === "string") {
        throw new Error(error.response.data.message, { cause: error });
      }
      throw error;
    }
  }

  function analyzeProductVideo(path: string, signal?: AbortSignal) {
    return postProductVideo("/analyzeProductVideo", { path }, signal);
  }

  async function readProductVideoFrame(path: string, sampleMs: number, signal?: AbortSignal) {
    try {
      const { data } = await client.post<Blob>("/productVideoFrame", { directory: getDirectory(), path, sampleMs },
        { responseType: "blob", signal });
      return data;
    } catch (error) {
      if (axios.isAxiosError<Blob>(error) && error.response?.data instanceof Blob) {
        const details = await new Response(error.response.data).json().catch(() => undefined);
        if (typeof details?.message === "string") throw new Error(details.message, { cause: error });
      }
      throw error;
    }
  }

  const indexProductClips: NonNullable<WorkspaceFiles["indexProductClips"]> = (input, signal) =>
    postProductVideo("/indexProductClips", input, signal);

  async function cloneProject(project: { url: string; name: string }, signal?: AbortSignal) {
    const { data } = await client.post<{ data: { directory: string } }>("/clone", { directory: getDirectory(), ...project }, { baseURL: "/api/workspaces", signal });
    return data.data;
  }

  async function exportZip(signal?: AbortSignal) {
    const { data } = await client.get<Blob>("/export", { params: { directory: getDirectory() }, responseType: "blob", signal });
    return data;
  }

  async function downloadMashupZip(items: { name: string; path: string }[]) {
    if (actualPlatform.isDesktop || actualPlatform.isMobile || items.length > 1000) return false;
    const directory = getDirectory();
    let ticket: string;
    try {
      const { data } = await client.post<{ data: { ticket: string } }>("/prepareMashupZip", { directory, items });
      ticket = data.data.ticket;
    } catch (error) {
      if (axios.isAxiosError<{ message?: string }>(error)) {
        if (error.response?.status === 501) return false;
        if (typeof error.response?.data?.message === "string") throw new Error(error.response.data.message);
      }
      throw error;
    }
    const link = document.createElement("a");
    link.href = `/api/workspaces/files/mashupZip?${new URLSearchParams({ ticket })}`;
    link.download = "混剪成片.zip";
    link.referrerPolicy = "same-origin";
    document.body.append(link);
    link.click();
    link.remove();
    return true;
  }

  function acquireUrl(path: string, mimeType?: string) {
    const directory = getDirectory();
    const key = JSON.stringify([directory, path, mimeType]);
    let entry = fileUrls.get(key);
    if (!entry) {
      const request = new AbortController();
      const { signal } = request;
      const readBlob = () => retryWorkspaceRequest(() => client.get<Blob>("/read", {
        params: { directory, path }, responseType: "blob", signal,
      }), signal)
        .then(({ data }) => URL.createObjectURL(mimeType ? new Blob([data], { type: mimeType }) : data));
      const url = /^(video|audio)\//i.test(mimeType ?? "")
        ? canUseDirectMediaUrls().then(allowed => allowed
          ? `${workspaceReadPath}?${new URLSearchParams({ directory, path })}` : readBlob())
        : readBlob();
      entry = { directory, path, url, users: 0, request };
      fileUrls.set(key, entry);
      const current = entry;
      void url.catch(() => { if (fileUrls.get(key) === current) fileUrls.delete(key); });
    }
    const current = entry;
    current.users++;
    let released = false;
    return {
      url: current.url,
      release() {
        if (released) return;
        released = true;
        if (--current.users) return;
        if (fileUrls.get(key) === current) fileUrls.delete(key);
        current.request.abort();
        // 等待中的读取也要在最后一个使用者离开后释放，不撤销其他节点仍使用的 URL。
        void current.url.then(url => { if (url.startsWith("blob:")) URL.revokeObjectURL(url); }, () => {});
      },
    };
  }

  async function readText(path: string, maxBytes?: number, signal?: AbortSignal) {
    if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes < 1)) throw new Error("读取字节数必须为正整数");
    try {
      const { data } = await client.get<string>("/read", {
        params: { directory: getDirectory(), path }, responseType: "text", transformResponse: [], signal,
        headers: maxBytes === undefined ? undefined : { Range: `bytes=0-${maxBytes - 1}` },
      });
      return data;
    } catch (error) {
      if (maxBytes !== undefined && axios.isAxiosError(error) && error.response?.status === 416 && error.response.headers["content-range"] === "bytes */0") return "";
      throw error;
    }
  }

  async function readJson<T = unknown>(path: string, signal?: AbortSignal): Promise<T> {
    const text = await readText(path, undefined, signal);
    signal?.throwIfAborted();
    return JSON.parse(text);
  }

  async function readTextSnapshot(path: string, options?: { maxBytes?: number; signal?: AbortSignal }): Promise<TextSnapshot> {
    if (options?.maxBytes !== undefined && (!Number.isSafeInteger(options.maxBytes) || options.maxBytes < 1)) throw new Error("读取字节数必须为正整数");
    const { data } = await client.get<{ data: TextSnapshot }>("/read", {
      params: { directory: getDirectory(), path, snapshot: true, maxBytes: options?.maxBytes }, signal: options?.signal,
    });
    return data.data;
  }

  async function writeTextSnapshot(path: string, text: string, snapshot: Pick<TextSnapshot, "revision" | "encoding">) {
    const directory = getDirectory();
    const { data } = await client.put<{ data: { revision: string } }>("/write", text, {
      params: { directory, path, expectedRevision: snapshot.revision, encoding: snapshot.encoding },
      headers: binaryHeaders,
    });
    invalidateUrls(directory, path);
    return data.data.revision;
  }

  async function write(path: string, content: string | Blob | ArrayBuffer, exclusive = false, signal?: AbortSignal, options?: WorkspaceWriteOptions) {
    const directory = getDirectory();
    const params = { directory, path, exclusive };
    const total = typeof content === "string" ? 0 : "size" in content ? content.size : content.byteLength;
    let finalWrite = true;
    const reportProgress = options?.onUploadProgress;
    const retryOnDisconnect = !!(options?.retryOnDisconnect || reportProgress);
    signal?.throwIfAborted();
    reportProgress?.({ state: "uploading", uploaded: 0, total });
    try {
      if (exclusive && typeof content !== "string" && total > 0 && (retryOnDisconnect || total > directWriteBytes)) {
        const maxSize = /\.(mp4|mov|m4v)$/i.test(path) ? 512 : 200;
        if (total > maxSize * mib) throw new Error(`文件超过工作区单文件 ${maxSize} MB 限制`);
        const uploadId = crypto.randomUUID();
        const partBytes = retryOnDisconnect ? interactiveChunkBytes : chunkBytes;
        try {
          for (let offset = 0; offset < total; offset += partBytes) {
            signal?.throwIfAborted();
            const chunk = content.slice(offset, offset + partBytes);
            finalWrite = offset + partBytes >= total;
            const send = () => client.put("/write", chunk, {
              params: { ...params, uploadId, offset, total }, signal, headers: binaryHeaders,
              timeout: retryOnDisconnect ? retryWindowMs : undefined,
              onUploadProgress: reportProgress ? ({ loaded }) => reportProgress({
                state: "uploading", uploaded: Math.min(offset + loaded, total), total,
              }) : undefined,
            });
            if (retryOnDisconnect) {
              await retryWorkspaceRequest(send, signal, retryWindowMs, state => reportProgress?.({ state, uploaded: offset, total }));
            } else await send();
            reportProgress?.({ state: "uploading", uploaded: Math.min(offset + partBytes, total), total });
          }
        } catch (error) {
          // 服务端也会回收中断上传，撤销请求失败时仍交回原始上传错误。
          void client.put("/write", null, { params: { ...params, uploadId, offset: 0, total, uploadCancel: true }, headers: binaryHeaders, timeout: 5000 }).catch(() => {});
          throw error;
        }
      } else {
        await client.put("/write", content, {
          params, signal, headers: binaryHeaders,
          onUploadProgress: reportProgress ? ({ loaded }) => reportProgress({ state: "uploading", uploaded: Math.min(loaded, total), total }) : undefined,
        });
      }
    } catch (error) {
      if (!options?.confirmNewFileOnDisconnect || !exclusive || !total || !finalWrite || signal?.aborted
        || !axios.isAxiosError(error) || error.code !== "ERR_NETWORK" || error.response) throw error;
      // 独占上传收齐后才原子发布目标文件。确认响应丢失时，只核对已提交文件。
      const receipt = await client.get<ArrayBuffer>("/read", {
        params: { directory, path }, signal, timeout: 2500, responseType: "arraybuffer", headers: { Range: "bytes=0-0" },
      }).catch(() => undefined);
      signal?.throwIfAborted();
      if (receipt?.status !== 206 || receipt.headers["content-range"] !== `bytes 0-0/${total}`) throw error;
    }
    invalidateUrls(directory, path);
  }

  function writeJson(path: string, data: unknown, exclusive = false) {
    return write(path, `${JSON.stringify(data, null, 2)}\n`, exclusive);
  }

  async function rename(path: string, target: string) {
    const directory = getDirectory();
    await client.post("/rename", { directory, path, target });
    invalidateUrls(directory, path);
    invalidateUrls(directory, target);
  }

  async function copy(path: string, target: string) {
    const directory = getDirectory();
    await client.post("/copy", { directory, path, target });
    invalidateUrls(directory, target);
  }

  async function reveal(path: string) {
    if (actualPlatform.isRemoteConnection) throw new Error("远程项目文件无法在本机文件管理器中定位，请下载或导出后查看。");
    if (actualPlatform.isMobile) throw new Error("移动端暂不支持在文件管理器中定位项目文件，请使用下载或导出保存文件。");
    await client.post("/reveal", { directory: getDirectory(), path });
  }

  async function remove(path: string, recursive = false) {
    const directory = getDirectory();
    await client.delete("/remove", { data: { directory, path, recursive } });
    invalidateUrls(directory, path);
  }

  async function mkdir(path: string, signal?: AbortSignal, onReconnect?: () => void) {
    const directory = getDirectory();
    const create = () => client.post("/mkdir", { directory, path }, { signal });
    if (onReconnect) await retryWorkspaceRequest(create, signal, retryWindowMs, onReconnect);
    else await create();
  }

  // ACT: 当前目录逐次读取；跨 await 或防抖的操作传入目录字符串，固定本次目标。
  return { list, read, readRevision, downloadClip, normalizeVideo, analyzeProductVideo, readProductVideoFrame, indexProductClips, downloadMashupZip,
    importImage, cloneProject, exportZip, acquireUrl, readText, readJson, readTextSnapshot, writeTextSnapshot, write, writeJson, rename, copy, reveal, remove, mkdir };
}
