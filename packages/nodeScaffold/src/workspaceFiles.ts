import { inject, ref, toValue, watch, type MaybeRefOrGetter } from "vue";
import type { NodeMediaValue } from "./values";
import { useNodePreviewReady } from "./useNodePreviewReady";

export type WorkspaceUploadProgress = { state: "uploading" | "reconnecting" | "waiting"; uploaded: number; total: number };
export type WorkspaceWriteOptions = {
  confirmNewFileOnDisconnect?: boolean;
  retryOnDisconnect?: boolean;
  onUploadProgress?: (progress: WorkspaceUploadProgress) => void;
};
export type WorkspaceProductClip = { startMs: number; endMs: number; description: string; tags: string[] };

type NodeFileUploadOptions = Pick<WorkspaceWriteOptions, "onUploadProgress"> & { signal?: AbortSignal };

export interface WorkspaceFiles {
  list(path?: string): Promise<{ directory: string; entries: { name: string; path: string; type: "file" | "directory" }[] }>;
  read(path: string, signal?: AbortSignal): Promise<ArrayBuffer>;
  readRevision?(path: string, signal?: AbortSignal): Promise<string>;
  normalizeVideo?(path: string, signal?: AbortSignal, mode?: "preview"): Promise<Blob>;
  analyzeProductVideo?(path: string, signal?: AbortSignal): Promise<unknown>;
  readProductVideoFrame?(path: string, sampleMs: number, signal?: AbortSignal): Promise<Blob>;
  indexProductClips?(input: { path: string; productId: string; sourceRevision: string; clips: WorkspaceProductClip[] }, signal?: AbortSignal): Promise<unknown>;
  downloadMashupZip?(items: { name: string; path: string }[]): Promise<boolean>;
  acquireUrl?(path: string, mimeType: string): { url: Promise<string>; release(): void };
  readText(path: string): Promise<string>;
  readTextSnapshot(path: string): Promise<{ text: string; revision: string; encoding: "utf-8" | "utf-8-bom" | "utf-16le" | "utf-16be" }>;
  writeTextSnapshot(path: string, text: string, snapshot: { revision: string; encoding: "utf-8" | "utf-8-bom" | "utf-16le" | "utf-16be" }): Promise<string>;
  readJson<T = unknown>(path: string): Promise<T>;
  write(path: string, content: string | Blob | ArrayBuffer, exclusive?: boolean, signal?: AbortSignal, options?: WorkspaceWriteOptions): Promise<void>;
  writeJson(path: string, data: unknown, exclusive?: boolean): Promise<void>;
  rename(path: string, target: string): Promise<void>;
  remove(path: string, recursive?: boolean): Promise<void>;
  mkdir(path: string, signal?: AbortSignal, onReconnect?: () => void): Promise<void>;
}

function getNodeDirectory(nodeId: string) {
  if (!nodeId || /[\\/]/.test(nodeId) || nodeId === "." || nodeId === "..") throw new Error("节点 ID 不能作为文件夹名称");
  return `assets/${nodeId}`;
}

export async function uploadNodeFile(files: WorkspaceFiles, nodeId: string, file: File, options?: NodeFileUploadOptions) {
  const directory = getNodeDirectory(nodeId);
  const retryOnDisconnect = !!options?.onUploadProgress || /^(audio|video)\//i.test(file.type)
    || /\.(mp4|mov|m4v|mp3|wav|aac|flac|m4a|ogg|webm)$/i.test(file.name);
  const reconnect = () => options?.onUploadProgress?.({ state: "reconnecting", uploaded: 0, total: file.size });
  for (const path of ["assets", directory]) {
    options?.signal?.throwIfAborted();
    await files.mkdir(path, options?.signal, retryOnDisconnect ? reconnect : undefined).catch((error: { response?: { data?: { data?: { code?: string } } } }) => {
      if (error.response?.data?.data?.code !== "EEXIST") throw error;
    });
  }
  const extension = file.name.match(/\.[a-zA-Z0-9]{1,10}$/)?.[0].toLowerCase() ?? "";
  const path = `${directory}/${crypto.randomUUID()}${extension}`;
  await files.write(path, file, true, options?.signal, {
    confirmNewFileOnDisconnect: true,
    retryOnDisconnect,
    onUploadProgress: options?.onUploadProgress,
  });
  return path;
}

export function useNodeFiles() {
  const createFiles = inject<(() => WorkspaceFiles) | undefined>("workspaceFiles", undefined);
  const retainNodeFiles = inject("retainNodeFiles", false);

  function getWorkspaceFiles() {
    if (!createFiles) throw new Error("当前画布未提供工作区文件能力");
    return createFiles();
  }

  function uploadFile(nodeId: string, file: File, options?: NodeFileUploadOptions) {
    // ACT: 多步上传共用开始时的工作区，避免切换项目后写入另一目录。
    return uploadNodeFile(getWorkspaceFiles(), nodeId, file, options);
  }

  async function removeNodeFiles(nodeId: string) {
    const directory = getNodeDirectory(nodeId);
    // ACT: 支持撤销的画布保留节点素材，不随节点删除物理文件。
    if (retainNodeFiles) return;
    await getWorkspaceFiles().remove(directory, true).catch((error: { response?: { data?: { data?: { code?: string } } } }) => {
      if (error.response?.data?.data?.code !== "ENOENT") throw error;
    });
  }

  function useFileUrl(file: MaybeRefOrGetter<NodeMediaValue | undefined>, onError: (error: unknown) => void) {
    const fileUrl = ref("");
    const previewReady = useNodePreviewReady();
    watch([() => toValue(file), previewReady], async ([value, ready], _previous, onCleanup) => {
      let cancelled = false;
      let url = "";
      let shared: ReturnType<NonNullable<WorkspaceFiles["acquireUrl"]>> | undefined;
      onCleanup(() => {
        cancelled = true;
        shared?.release();
        if (url) URL.revokeObjectURL(url);
      });
      fileUrl.value = "";
      if (!value || !ready) return;
      try {
        const files = getWorkspaceFiles();
        shared = files.acquireUrl?.(value.url, value.mimeType);
        if (shared) {
          const sharedUrl = await shared.url;
          if (!cancelled) fileUrl.value = sharedUrl;
          return;
        }
        const content = await files.read(value.url);
        if (cancelled) return;
        fileUrl.value = url = URL.createObjectURL(new Blob([content], { type: value.mimeType }));
      } catch (error) {
        if (!cancelled) onError(error);
      }
    }, { immediate: true });
    return fileUrl;
  }

  return { getWorkspaceFiles, uploadFile, removeNodeFiles, useFileUrl };
}
