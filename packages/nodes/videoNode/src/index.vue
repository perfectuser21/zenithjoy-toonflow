<template>
  <nodeSkeleton
    v-bind="nodeProps"
    :topVisible="node.selected"
    topWidth="max-content"
    :downloadUrl="exporting ? '' : previewUrl"
    :downloadName="outputFile?.url.split(/[\\/]/).at(-1)"
    :style="{ width: previewUrl && videoWidth ? `${videoWidth + 18}px` : undefined }"
    @fullscreen="player?.enterFullscreen()">
    <template #topActions>
      <el-button :icon="IconMusic" text :disabled="!outputFile || uploading || exporting || actions?.processing" @click.stop="actions?.open('extractAudio')">提取音轨</el-button>
      <el-button :icon="IconLayersSubtract" text :disabled="!outputFile || uploading || exporting || actions?.processing" @click.stop="actions?.open('separate')">分离音视频</el-button>
      <el-button :icon="IconScissors" text :disabled="!outputFile || uploading || exporting || actions?.processing" @click.stop="actions?.open('trim')">截取片段</el-button>
      <el-button text title="为整条视频选择同一个背景" :disabled="!outputFile || !previewUrl || uploading || exporting || actions?.processing" @click.stop="backgroundVisible = true">换背景</el-button>
      <el-button :icon="IconMovie" text :loading="actions?.creatingAnalysis" :disabled="!outputFile || uploading || exporting || actions?.processing || actions?.creatingAnalysis" @click.stop="actions?.createFrameAnalysis()">逐帧拉片</el-button>
      <el-button text :disabled="!outputFile || uploading || exporting || actions?.processing || actions?.creatingAnalysis" @click.stop="actions?.createFrameAnalysis(true)">视频翻拍</el-button>
      <el-button
        :icon="IconTransfer"
        :loading="uploading"
        :disabled="exporting || hasPendingTrim"
        text
        title="替换视频"
        aria-label="替换视频"
        @click.stop="fileInput?.click()">替换视频</el-button>
    </template>
    <template #topRightActions>
      <el-dropdown trigger="click" placement="bottom-end" :disabled="!player?.ready || player?.capturing || uploading || exporting" @command="player?.captureFrame($event)">
        <el-button :icon="IconPhotoScan" :loading="player?.capturing" :disabled="!player?.ready || player?.capturing || uploading || exporting" text title="截取视频帧" aria-label="截取视频帧" />
        <template #dropdown>
          <el-dropdown-menu>
            <el-dropdown-item command="current" :icon="IconPhotoScan">截取当前帧</el-dropdown-item>
            <el-dropdown-item command="first" :icon="IconPlayerSkipBack">截取首帧</el-dropdown-item>
            <el-dropdown-item command="last" :icon="IconPlayerSkipForward">截取尾帧</el-dropdown-item>
          </el-dropdown-menu>
        </template>
      </el-dropdown>
    </template>
    <div class="videoContent nopan" :class="{ withScriptAction: outputFile && !exporting, withUploadError: uploadError }">
      <p v-if="uploadError" class="uploadError" role="alert">上传失败。{{ uploadError }}</p>
      <div v-if="actions?.backgroundProgress" class="nodrag" role="status">
        {{ actions.backgroundProgress }} <el-button text @click.stop="actions.cancel()">取消截取</el-button>
      </div>
      <div v-if="uploading && uploadRequest" class="uploadStatus nodrag nopan">
        <span role="status">{{ uploadProgress ? `${uploadStatusText[uploadProgress.state]} ${uploadPercent}%` : "正在准备上传…" }}</span>
        <el-button text @click.stop="uploadRequest?.abort()">取消上传</el-button>
      </div>
      <div v-if="exporting" class="exportLoading" role="status" aria-label="视频导出中">
        <el-progress type="circle" :percentage="exportProgress" :width="64" :strokeWidth="3" />
        <span>正在导出视频</span>
      </div>
      <videoPlayer
        v-else-if="previewUrl"
        ref="player"
        :src="previewUrl"
        :getPreviewLoader="getPreviewLoader"
        @loadedmetadata="resizeVideo" />
      <p v-else-if="outputFile" class="previewLoadStatus" :role="previewReadError ? 'alert' : 'status'">
        {{ previewReadError || "视频已上传，正在读取预览…" }}
      </p>
      <div v-if="outputFile && !exporting" class="scriptAction nodrag nopan" @pointerdown.stop>
        <el-button
          :icon="IconFileText"
          :loading="actions?.extractingScript"
          :disabled="uploading || actions?.processing"
          text
          @click.stop="actions?.openScriptEditor()">提取文案</el-button>
        <el-button text :disabled="!previewUrl || uploading || actions?.processing" @click.stop="productClipIndexVisible = true">识别产品素材</el-button>
      </div>
      <input ref="fileInput" class="fileInput" type="file" accept="video/*" aria-label="选择视频" :disabled="uploading || exporting || hasPendingTrim" @change="uploadVideo" />
      <el-button
        v-if="!exporting && !outputs.video"
        class="nodrag nopan"
        :icon="IconUpload"
        text
        :loading="uploading"
        title="上传视频"
        aria-label="上传视频"
        @dblclick.stop
        @click.stop="fileInput?.click()">上传</el-button>
    </div>
  </nodeSkeleton>
  <videoActions ref="actions" :file="outputFile" :src="previewUrl" :disabled="uploading || exporting" :getPreviewLoader="getPreviewLoader" />
  <videoBackground v-if="backgroundVisible" v-model="backgroundVisible" :file="outputFile" :src="previewUrl" :disabled="uploading || exporting" />
  <productClipIndex v-if="productClipIndexVisible && outputFile" v-model="productClipIndexVisible" :file="outputFile" />
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import { IconVideo, IconUpload, IconTransfer, IconMusic, IconLayersSubtract, IconScissors, IconMovie, IconPhotoScan, IconPlayerSkipBack, IconPlayerSkipForward, IconFileText } from "@tabler/icons-vue";
import { ElButton, ElMessage, ElProgress, ElDropdown, ElDropdownMenu, ElDropdownItem } from "element-plus";
import { nodeSkeleton, nodeTools, useNode, z, type NodeHandle } from "@toonflow/nodes-scaffold/runtime";
import videoPlayer from "./components/videoPlayer.vue";
import videoActions from "./components/videoActions.vue";
import videoBackground from "./components/videoBackground.vue";
import productClipIndex from "./components/productClipIndex.vue";
import { getMediaMimeType } from "@toonflow/node-shared/mediaTypes";
import { getContentRevision } from "@toonflow/node-shared/contentRevision";
import type { WorkspaceUploadProgress } from "@toonflow/nodes-scaffold/workspaceFiles";

defineOptions({
  inheritAttrs: false,
  icon: IconVideo,
  handles: [{ id: "video", type: "source", dataType: "VIDEO", label: "视频输出" }] satisfies NodeHandle[],
});
const { node, nodeProps, outputs, nodeEvent, files, updateNodeInternals } = useNode({
  label: "视频",
});
const hasPendingTrim = computed(() => Boolean((node.data as typeof node.data & { pendingTrim?: unknown }).pendingTrim));
const fileInput = ref<HTMLInputElement>();
const uploading = ref(false);
const uploadProgress = ref<WorkspaceUploadProgress>();
const uploadStatusText = {
  uploading: "正在上传",
  reconnecting: "网络已中断，正在重新连接…",
  waiting: "正在等待其他文件上传…",
};
const uploadError = ref("");
const responseError = z.object({ response: z.object({ data: z.object({ message: z.string() }) }) });
const uploadPercent = computed(() => uploadProgress.value ? Math.floor(uploadProgress.value.uploaded * 100 / uploadProgress.value.total) : 0);
let uploadRequest: AbortController | undefined;
onBeforeUnmount(() => uploadRequest?.abort());
const player = ref<InstanceType<typeof videoPlayer>>();
const actions = ref<InstanceType<typeof videoActions>>();
const backgroundVisible = ref(false);
const productClipIndexVisible = ref(false);
const exportProgress = computed(() => (node.data as typeof node.data & { exportProgress?: number }).exportProgress);
const exporting = computed(() => typeof exportProgress.value === "number");
const videoWidth = ref(0);

const outputFile = computed(() => outputs.value.video?.dataType === "VIDEO" ? outputs.value.video.value : undefined);
const previewReadError = ref("");
watch(outputFile, () => { previewReadError.value = ""; });
const previewUrl = files.useFileUrl(outputFile, error => {
  previewReadError.value = `视频已上传，预览读取失败。${getErrorMessage(error, "请稍后重试")}`;
});

nodeEvent.on("save", (reason) => {
  if (uploading.value) throw new Error("视频处理中，请完成后再切换或刷新节点");
  if (reason === "reload" && exporting.value) throw new Error("视频正在导出，请完成后再刷新节点");
});
nodeEvent.on("delete", () => {
  if (hasPendingTrim.value) throw new Error("请先恢复未完成的截取，再删除节点");
  if (uploading.value) throw new Error("视频上传中，请稍后删除节点");
  uploading.value = true;
  return files.removeNodeFiles().finally(() => {
    uploading.value = false;
  });
});

nodeTools.register({
  name: "setVideo",
  description: "选择工作区内已有的视频文件作为此节点的输出，path 使用工作区相对路径",
  parameters: z.strictObject({
    path: z.string().min(1).max(4096),
    mimeType: z.string().regex(/^video\/[a-zA-Z0-9.+-]+$/),
  }),
  async execute({ path, mimeType }, { signal }) {
    signal?.throwIfAborted();
    if (hasPendingTrim.value) throw new Error("请先恢复未完成的截取，再替换视频");
    if (uploading.value || exporting.value) throw new Error("视频处理中，请稍后重试");
    uploading.value = true;
    try {
      const content = await files.getWorkspaceFiles().read(path);
      signal?.throwIfAborted();
      if (!content.byteLength || content.byteLength > 100 * 1024 * 1024) throw new Error("视频不能为空且不能超过 100 MB");
      outputs.value.video = { dataType: "VIDEO", value: { url: path, mimeType, revision: await getContentRevision(content) } };
      return outputs.value.video;
    } finally {
      uploading.value = false;
    }
  },
});

function getPreviewLoader() {
  const path = outputFile.value?.url;
  if (!path || !/\.(mp4|mov|m4v)$/i.test(path)) return;
  const normalizeVideo = files.getWorkspaceFiles().normalizeVideo;
  if (normalizeVideo) return (signal: AbortSignal) => normalizeVideo(path, signal, "preview");
}

async function resizeVideo(event: Event) {
  const video = event.currentTarget as HTMLVideoElement;
  if (!video.videoWidth || !video.videoHeight) return;
  videoWidth.value = Math.max(180, (240 * video.videoWidth) / video.videoHeight);
  await nextTick();
  updateNodeInternals();
}

async function uploadVideo(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (!file || uploading.value || exporting.value) return;
  if (hasPendingTrim.value) return void ElMessage.error("请先恢复未完成的截取，再替换视频");
  const mimeType = getMediaMimeType(file);
  if (!mimeType.startsWith("video/")) return reportUploadFailure("请选择视频文件");
  const maxSize = /\.(mp4|mov|m4v)$/i.test(file.name) ? 512 : 100;
  if (!file.size || file.size > maxSize * 1024 * 1024) return reportUploadFailure(`视频不能为空且不能超过 ${maxSize} MB`);
  uploadError.value = "";
  uploading.value = true;
  const request = uploadRequest = new AbortController();
  try {
    const revision = file.size <= 100 * 1024 * 1024 ? await getContentRevision(await file.arrayBuffer()) : undefined;
    const url = await files.uploadFile(file, {
      signal: request.signal,
      onUploadProgress: progress => { uploadProgress.value = progress; },
    });
    // ACT: 复制节点可能仍引用旧视频，替换输出不删除共享文件。
    outputs.value.video = { dataType: "VIDEO", value: { url, mimeType, revision } };
  } catch (error) {
    if (!request.signal.aborted) reportUploadFailure(getErrorMessage(error, "请重新选择视频"));
  } finally {
    uploading.value = false;
    uploadProgress.value = undefined;
    uploadRequest = undefined;
  }
}

function reportUploadFailure(message: string) {
  uploadError.value = message;
  ElMessage.error(message);
}

function getErrorMessage(error: unknown, fallback: string) {
  const parsed = responseError.safeParse(error);
  return (parsed.success && parsed.data.response.data.message) || (error instanceof Error && error.message) || fallback;
}
</script>

<style scoped lang="scss">
.videoContent {
  .nodeSkeleton.resized & {
    display: grid;
    place-items: center;
    height: 100%;
    min-height: 0;
    grid-template: minmax(0, 1fr) / minmax(0, 1fr);
    --nodeMediaHeight: 100%;

    &.withScriptAction { grid-template-rows: minmax(0, 1fr) auto; }
    &.withUploadError {
      grid-template-rows: auto minmax(0, 1fr);
      &.withScriptAction { grid-template-rows: auto minmax(0, 1fr) auto; }
    }
    .exportLoading { max-height: 100%; box-sizing: border-box; overflow: auto; }
  }

  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  min-height: 144px;
  overflow: hidden;
  border-radius: var(--el-border-radius-base);

  .scriptAction {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    margin: 4px 0;
  }

  .uploadError, .previewLoadStatus {
    margin: 0;
    padding: 8px;
    font-size: var(--el-font-size-small);
    overflow-wrap: anywhere;
  }
  .previewLoadStatus { color: var(--el-text-color-secondary); }
  .uploadError, .previewLoadStatus[role="alert"] { color: var(--el-color-danger); }

  .exportLoading {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 12px;
    padding: 20px;
    color: var(--el-text-color-secondary);
  }

  .uploadStatus {
    position: absolute;
    z-index: 1;
    top: 8px;
    left: 8px;
    right: 8px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 4px 8px;
    border-radius: var(--el-border-radius-base);
    background: var(--el-bg-color);
  }

  .fileInput {
    display: none;
  }
}
</style>
