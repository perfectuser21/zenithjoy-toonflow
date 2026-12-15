<template>
  <nodeSkeleton v-bind="nodeProps" class="mashupNode" :topVisible="node.selected" :fullscreenVisible="false" :downloadUrl="preview" :downloadName="selected?.name">
    <div class="mashupContent nodrag nopan nowheel" @pointerdown.stop @dblclick.stop @keydown.stop>
      <p class="hint">最多 15 组，按组顺序拼接并导出 1080P，横竖屏跟随每条成片的第一段，各段画面等比缩放。支持 AAC 原声和无声片段混用。</p>
      <fieldset :disabled="busy">
        <section v-for="(group, slot) in state.groups" :key="slot" class="mediaGroup" @dragover.prevent.stop @drop.prevent.stop="addFiles(slot, $event.dataTransfer?.files)">
          <div><strong>{{ group.name }}</strong><span>{{ groups[slot].length }} 个片段</span>
            <label class="filePicker">添加视频<input type="file" accept="video/*" multiple :aria-label="group.name + ' 组视频'" @change="pickFiles(slot, $event)" /></label>
          </div>
          <ul v-if="groups[slot].length">
            <li v-for="(clip, index) in groups[slot]" :key="clip.url"><span :title="clip.name">{{ clip.name }}</span>
              <button v-if="index < group.clips.length" type="button" :aria-label="'移除 ' + clip.name" @click="group.clips.splice(index, 1)">×</button>
              <small v-else>已连线</small>
            </li>
          </ul>
        </section>
        <div class="actions">
          <button v-if="state.groups.length < groupNames.length" @click="addGroup">增加一组</button>
          <button v-if="state.groups.length > 2" :disabled="Boolean(groups.at(-1)?.length)" @click="state.groups.pop()">移除末尾空组</button>
        </div>
        <p class="hint">{{ state.groups.length }} 组 · {{ Number.isSafeInteger(count) ? count.toLocaleString() : '超过 9,007 万亿' }} 种组合</p>
        <label>选片方式
          <select v-model="state.order" :disabled="!!active?.results.length">
            <option value="balanced">均衡轮换</option><option value="ordered">顺序组合</option>
          </select>
        </label>
        <p class="hint">同一组素材按进度去重，改动分组或素材顺序会重新计数。</p>
        <label class="count">每批数量
          <input v-model.number="state.limit" type="number" min="1" :max="maximum" :disabled="resuming" :placeholder="String(limit)" aria-label="导出数量" />
        </label>
        <p v-if="active" class="hint">已选 {{ active.results.length }} 条 · {{ resuming ? '本批目标累计 ' + active.target + ' 条' : maximum ? '下批最多 ' + maximum + ' 条' : '组合已用完' }}</p>
        <p v-if="maximum && !canRun && !resuming">请输入 1 至 {{ maximum }} 的整数</p>
        <div v-if="missing" class="actions">
          <span>补回本批已删除的 {{ missing }} 条</span>
          <button @click="run(false, true)">生成成片</button>
        </div>
        <div class="actions">
          <button :disabled="!count || !!active?.results.length" @click="run(true)">预览第一条</button>
          <button class="run" :disabled="!canRun" @click="run(false)">{{ resuming || active?.previewOnly ? '继续生成' : active ? '生成下一批' : '生成成片' }}</button>
        </div>
      </fieldset>
      <div v-if="busy" role="status">{{ progress }} <button v-if="running" @click="running.abort()">暂停</button></div>
      <p v-if="error" role="alert">{{ error }}</p>
      <p v-if="notice" class="notice" role="status">{{ notice }}</p>
      <template v-if="results.length">
        <label>查看成片 <select v-model.number="selectedIndex" aria-label="选择成片"><option v-for="(result, index) in results" :key="result.url" :value="index">{{ result.name }}</option></select></label>
        <video v-if="preview" :src="preview" controls preload="metadata" playsinline />
        <div class="actions">
          <button v-if="canPromote" type="button" :disabled="busy || !selected" @click="promoteSelected">转为素材</button>
          <button type="button" :disabled="busy || !selected" @click="deleteSelected">删除成片</button>
        </div>
        <button v-if="results.length > currentResults.length && results.length <= 1000" :disabled="busy" @click="downloadBatch(true)">下载全部 {{ results.length }} 条</button>
        <button v-if="currentResults.length" :disabled="busy" @click="downloadBatch(false)">下载 {{ currentResults.length }} 条成片 ZIP</button>
      </template>
    </div>
  </nodeSkeleton>
</template>
<script setup lang="ts">
import { computed, onScopeDispose, ref, shallowRef, watchEffect } from "vue";
import { IconMovie } from "@tabler/icons-vue";
import { ElMessageBox } from "element-plus";
import { nodeSkeleton, uploadNodeFile, useNode, useNodeInputs, type NodeHandle } from "@toonflow/nodes-scaffold/runtime";
import { useNodePersistence } from "@toonflow/nodes-scaffold/nodeDocument";
import { getMediaMimeType } from "@toonflow/node-shared/mediaTypes";
import { balancedAt, mashupFilename, combinationCount, groupNames, renderBatch, type MashupClip, type MashupGroup } from "./mashupBatch";
import { concatVideo, prepareConcatClip } from "@toonflow/node-shared/concatVideo";
import { downloadZip } from "./mashupDownload";

defineOptions({
  inheritAttrs: false,
  icon: IconMovie,
  handles: [
    { id: "group0", type: "target", dataType: "VIDEO", label: "A" },
    { id: "group1", type: "target", dataType: "VIDEO", label: "B" },
    { id: "video", type: "source", dataType: "VIDEO", label: "当前成片" },
    { id: "videos", type: "source", dataType: "VIDEO_BATCH", label: "整批成片" },
  ] satisfies NodeHandle[],
});
const outputResolution = "1080p";
type Batch = { start?: number; key: string; target: number; results: (MashupClip | null)[]; previewOnly?: boolean; resolution?: typeof outputResolution };
type MashupState = { order?: "balanced" | "ordered"; groups: MashupGroup[]; limit: number | ""; selectedIndex?: number; batch?: Batch };
const { id, node, nodeProps, files, outputs, handles, nodeEvent } = useNode({ label: "批量混剪" });
const persisted = node.data as typeof node.data & { mashup?: MashupState };
persisted.mashup ??= { order: "balanced", groups: groupNames.slice(0, 2).map(name => ({ name, clips: [] })), limit: "" };
const state = persisted.mashup;
state.order ??= "ordered";
if (state.groups[4]?.name === "eval") state.groups[4].name = "E";
const { getTargetValues } = useNodeInputs();
const getPersistence = useNodePersistence();
const busy = ref(false);
const running = shallowRef<AbortController>();
const progress = ref("");
const error = ref("");
const notice = ref("");
const canPromote = computed(() => !!getPersistence?.()?.promoteMashupResult);
const selectedIndex = computed({
  get: () => Math.min(state.selectedIndex ?? 0, Math.max(0, results.value.length - 1)),
  set: (index: number) => { state.selectedIndex = index; },
});
const results = computed(() => state.batch?.results.slice(0, state.batch.target).filter(clip => clip !== null) ?? []);
const selected = computed(() => results.value[selectedIndex.value]);
const preview = files.useFileUrl(selected, showError);
watchEffect(() => {
  const inputs: NodeHandle[] = state.groups.map((group, slot) => ({ id: "group" + slot, type: "target", dataType: "VIDEO", label: group.name }));
  handles.value = [...inputs,
    { id: "video", type: "source", dataType: "VIDEO", label: "当前成片" },
    { id: "videos", type: "source", dataType: "VIDEO_BATCH", label: "整批成片" },
  ];
});
watchEffect(() => {
  outputs.value.video = selected.value ? { dataType: "VIDEO", value: { url: selected.value.url, mimeType: selected.value.mimeType } } : undefined;
});
const groups = computed(() => state.groups.map((group, slot) => {
  const clips = [...group.clips];
  for (const input of getTargetValues(id, "group" + slot)) {
    if (input.dataType !== "VIDEO" || !input.value || typeof input.value !== "object") continue;
    const { url, mimeType } = input.value;
    if (!clips.some(clip => clip.url === url)) clips.push({ url, mimeType, name: url.split("/").at(-1) || input.source });
  }
  return clips;
}));
const count = computed(() => combinationCount(groups.value));
const batchKey = computed(() => {
  const paths = JSON.stringify(groups.value.map(clips => clips.map(clip => clip.url)));
  return state.order === "balanced" ? "balanced:" + paths : paths;
});
const active = computed(() => state.batch?.resolution === outputResolution && state.batch.key === batchKey.value ? state.batch : undefined);
const missing = computed(() => {
  const batch = active.value;
  if (!batch || batch.results.length < batch.target) return 0;
  return batch.results.slice(batch.start ?? 0, batch.target).filter(clip => clip === null).length;
});
const resuming = computed(() => !!active.value && !active.value.previewOnly && active.value.results.length < active.value.target);
const startIndex = computed(() => active.value && !active.value.previewOnly ? active.value.results.length : 0);
const maximum = computed(() => Math.min(200, Math.max(0, count.value - startIndex.value)));
const limit = computed(() => state.limit === "" ? Math.min(10, maximum.value) : state.limit);
const canRun = computed(() => resuming.value ? active.value!.target <= count.value : (Number.isSafeInteger(limit.value) && limit.value > 0 && limit.value <= maximum.value));
const currentResults = computed(() => state.batch?.results.slice(state.batch.start ?? 0, state.batch.target).filter(clip => clip !== null) ?? []);
watchEffect(() => {
  const batch = state.batch;
  outputs.value.videos = !running.value && batch && !batch.previewOnly && batch.key === batchKey.value
    && batch.results.length >= batch.target && currentResults.value.length > 0
    ? { dataType: "VIDEO_BATCH", value: currentResults.value } : undefined;
});
function showError(reason: unknown) { error.value = reason instanceof Error ? reason.message : String(reason); }
function addGroup() {
  state.groups.push({ name: groupNames[state.groups.length], clips: [] });
}
function pickFiles(slot: number, event: Event) {
  const input = event.target as HTMLInputElement;
  const files = Array.from(input.files ?? []);
  input.value = "";
  void addFiles(slot, files);
}
function binding() {
  const saved = getPersistence?.();
  if (!saved) throw Error("请先打开一个已保存的工作区画布");
  return saved;
}
function ensureCurrent(saved: ReturnType<typeof binding>) {
  const current = getPersistence?.();
  if (!current || current.directory !== saved.directory || current.canvasPath !== saved.canvasPath) throw Error("画布已切换，已停止操作");
}
async function addFiles(slot: number, list?: ArrayLike<File>) {
  if (busy.value || !list?.length) return;
  busy.value = true; error.value = ""; notice.value = ""; progress.value = "正在保存素材…";
  try {
    const workspace = files.getWorkspaceFiles();
    const saved = binding();
    for (const file of Array.from(list)) {
      const mimeType = getMediaMimeType(file);
      if (!mimeType.startsWith("video/") || !file.size || file.size > 100 * 1024 * 1024) throw Error("请选择不超过 100 MB 的非空视频");
      ensureCurrent(saved);
      const url = await uploadNodeFile(workspace, id, file);
      ensureCurrent(saved);
      state.groups[slot].clips.push({ url, mimeType, name: file.name });
    }
    await saved.save();
  } catch (reason) { showError(reason); } finally { busy.value = false; }
}
async function run(first: boolean, restore = false) {
  if (busy.value || (restore ? !missing.value : !first && !canRun.value)) return;
  const controller = new AbortController();
  const signal = controller.signal;
  running.value = controller; busy.value = true; error.value = ""; notice.value = ""; progress.value = "准备混剪…";
  try {
    const workspace = files.getWorkspaceFiles();
    const saved = binding();
    const snapshot = groups.value.map(clips => clips.map(clip => ({ ...clip })));
    const key = batchKey.value;
    const prior = active.value;
    const continuing = prior && (resuming.value || restore);
    const startIndexForBatch = continuing ? prior.start ?? 0 : startIndex.value;
    let target = startIndexForBatch + limit.value;
    if (first) target = 1;
    else if (continuing) target = Math.min(prior.target, startIndex.value + 200);
    if (!prior && state.batch?.results.some(Boolean)) {
      const confirmed = await ElMessageBox.confirm("素材已改变。重新计数后，原成片将不再显示在此节点。请先下载需要的成片。", "开始新组合", { type: "warning" }).then(() => true, () => false);
      if (!confirmed) return;
      ensureCurrent(saved);
    }
    if (key !== batchKey.value) throw Error("素材已变化，请重新生成");
    state.batch = { key, start: startIndexForBatch, target, results: prior?.results ?? [], previewOnly: first, resolution: outputResolution };
    const batch = state.batch;
    state.selectedIndex = batch.results.slice(0, startIndexForBatch).filter(Boolean).length;
    await saved.save(signal);
    const lastClip: { url: string; blob: Blob }[] = [];
    const normalized = new Map<string, Blob>();
    let normalizedBytes = 0;
    const start = restore ? startIndexForBatch : batch.results.length;
    await renderBatch(snapshot, target, start, async (clips, index) => {
      if (batch.results[index]) return;
      signal.throwIfAborted(); ensureCurrent(saved);
      progress.value = '正在生成 ' + (index + 1 - startIndexForBatch) + ' / ' + (target - startIndexForBatch);
      const blobs: Blob[] = [];
      for (const [slot, clip] of clips.entries()) {
        signal.throwIfAborted();
        if (lastClip[slot]?.url !== clip.url) {
          let blob = normalized.get(clip.url);
          if (!blob) {
            const original = new Blob([await workspace.read(clip.url, signal)], { type: clip.mimeType });
            blob = await prepareConcatClip({ blob: original, workspace, path: clip.url }, signal);
            if (blob !== original && normalizedBytes + blob.size <= 100 * 1024 * 1024) {
              normalized.set(clip.url, blob);
              normalizedBytes += blob.size;
            }
          }
          lastClip[slot] = { url: clip.url, blob };
        }
        blobs.push(lastClip[slot].blob);
      }
      const output = await concatVideo(blobs, signal, { resolution: outputResolution });
      signal.throwIfAborted(); ensureCurrent(saved);
      const name = mashupFilename(clips, index);
      const url = await uploadNodeFile(workspace, id, new File([output], name, { type: "video/mp4" }));
      ensureCurrent(saved);
      batch.results[index] = { name, url, mimeType: "video/mp4" };
      await saved.save();
    }, state.order === "balanced" ? balancedAt : undefined);
  } catch (reason) {
    if (signal.aborted) error.value = "已暂停，已完成的视频可直接查看或下载";
    else showError(reason);
  } finally { busy.value = false; running.value = undefined; }
}
async function promoteSelected() {
  const clip = selected.value;
  if (busy.value || !clip) return;
  busy.value = true; error.value = ""; notice.value = ""; progress.value = "正在转为素材…";
  try {
    const saved = binding();
    if (!saved.promoteMashupResult) throw new Error("当前画布未开放素材库");
    await saved.save();
    ensureCurrent(saved);
    const { alreadySaved } = await saved.promoteMashupResult(id, clip.url);
    notice.value = alreadySaved ? "该成片已在素材库中" : "已转为素材";
  } catch (reason) { showError(reason); } finally { busy.value = false; }
}

async function deleteSelected() {
  const batch = state.batch;
  const clip = selected.value;
  if (busy.value || !batch || !clip) return;
  const resultIndex = batch.results.indexOf(clip);
  if (resultIndex < 0) return;
  busy.value = true; error.value = ""; notice.value = ""; progress.value = "等待确认删除…";
  try {
    const saved = binding();
    const confirmed = await ElMessageBox.confirm(
      `确定删除成片「${clip.name}」吗？已转存的素材和仍被引用的文件会保留。`,
      "删除成片", { type: "warning", confirmButtonText: "删除", cancelButtonText: "取消", closeOnClickModal: false },
    ).then(() => true, () => false);
    if (!confirmed) return;
    ensureCurrent(saved);
    if (state.batch !== batch || batch.results[resultIndex] !== clip) throw new Error("成片已变化，请重新选择");
    progress.value = "正在删除成片…";
    // 空槽保留组合序号，暂停后继续生成时不会补回已删除的前序成片。
    batch.results[resultIndex] = null;
    try { await saved.save(); }
    catch (reason) {
      batch.results[resultIndex] = clip;
      throw reason;
    }
    try {
      const outcome = await saved.releaseMashupResult?.(id, clip.url);
      notice.value = outcome === "deleted" ? "已删除成片" : "已删除列表中的成片，原文件保留";
    } catch (reason) {
      showError(new Error(`成片已从列表移除，原文件清理未确认：${reason instanceof Error ? reason.message : String(reason)}`));
    }
  } catch (reason) { showError(reason); } finally { busy.value = false; }
}

async function downloadBatch(all: boolean) {
  if (busy.value || !results.value.length) return;
  busy.value = true; error.value = ""; notice.value = ""; progress.value = "正在打包成片…";
  try { await downloadZip(files.getWorkspaceFiles(), all ? results.value : currentResults.value); }
  catch (reason) { showError(reason); } finally { busy.value = false; }
}
onScopeDispose(() => running.value?.abort());
nodeEvent.on("delete", () => { if (busy.value) throw Error("请等当前操作结束"); });
nodeEvent.on("save", reason => { if (busy.value && reason === "reload") throw Error("请等当前操作结束再刷新节点"); });
</script>
<style scoped lang="scss">
.mashupNode { width: 350px; }
.mashupContent {
  display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; color: var(--el-text-color-primary); font-size: 13px;
  fieldset { display: grid; gap: 8px; margin: 0; padding: 0; border: 0; }
  .mediaGroup { border: 1px dashed var(--el-border-color); border-radius: 6px; padding: 6px 8px;
    div, li { display: flex; align-items: center; gap: 8px; }
    strong { min-width: 24px; }
    ul { padding: 0; margin: 4px 0 0; max-height: 80px; overflow: auto; }
    li span { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .filePicker { margin-left: auto; color: var(--el-color-primary); cursor: pointer;
      input { width: 1px; height: 1px; position: absolute; opacity: 0; }
    }
  }
  button, input, select { color: inherit; font: inherit; }
  button { border: 1px solid var(--el-border-color); border-radius: 5px; background: var(--el-fill-color-blank); cursor: pointer; }
  .actions { display: flex; gap: 8px; }
  .run { background: var(--el-color-primary); color: white; }
  button:disabled { opacity: .55; }
  .count input { width: 80px; }
  video, select { max-width: 100%; }
  video { width: 100%; max-height: 210px; background: #151515; }
  p { margin: 0; color: var(--el-color-danger); }
  .notice { color: var(--el-color-success); }
  .hint { color: var(--el-text-color-secondary); font-size: 12px; }
}
</style>
