<template>
  <section class="productWorkbench" aria-label="商品混剪工作台">
    <label>商品
      <input v-model.trim="state.productId" maxlength="120" :disabled="busy" aria-label="混剪商品" />
    </label>
    <div class="actions">
      <button type="button" :disabled="busy || !state.productId || !directory" @click="loadClips">读取商品素材</button>
      <button type="button" :disabled="busy || !state.productId || !directory || !connectedVideos.length" @click="importConnected">接入画布视频（{{ connectedVideos.length }}）</button>
      <label class="filePicker">上传并提取<input type="file" accept="video/*" multiple :disabled="busy || !state.productId || !directory" @change="uploadSources" /></label>
      <button type="button" disabled title="办公室执行端未接通">办公室模式不可用</button>
    </div>
    <p class="hint">上传或连线的视频须先绑定到当前工作区。外部本地路径不能作为云端素材。</p>
    <p v-if="loaded && !clips.length" role="status">当前项目没有这个商品的已识别片段。</p>
    <article v-for="clip in clips" :key="clip.id" class="clipCard">
      <label class="clipChoice">
        <input v-model="state.selectedIds" type="checkbox" :value="clip.id" :disabled="busy || !review(clip).enabled || review(clip).status !== 'approved'" />
        <strong>{{ clip.description }}</strong>
      </label>
      <small>{{ clip.sourcePath }} · {{ rangeLabel(clip) }}</small>
      <label>分组
        <input v-model.trim="review(clip).group" maxlength="20" :disabled="busy" aria-label="素材分组" @input="invalidate(clip)" />
      </label>
      <label>口播
        <textarea v-model.trim="review(clip).spokenCopy" maxlength="2000" :disabled="busy" aria-label="素材口播" @input="invalidate(clip)" />
      </label>
      <label>风险依据
        <textarea v-model.trim="review(clip).riskBasis" maxlength="2000" placeholder="填写画面或资料中可核对的具体依据" :disabled="busy" aria-label="风险依据" @input="invalidate(clip)" />
      </label>
      <div class="actions">
        <label><input v-model="review(clip).enabled" type="checkbox" :disabled="busy" />启用</label>
        <button type="button" :disabled="busy || !review(clip).enabled || !review(clip).spokenCopy || !review(clip).riskBasis" @click="approve(clip)">
          {{ review(clip).status === "approved" ? "已预审" : "确认预审" }}
        </button>
      </div>
      <p v-if="review(clip).status !== 'approved'" class="hint">口播和风险依据齐全后才能通过预审。</p>
    </article>
    <template v-if="clips.length">
      <p v-if="candidateError" role="status">{{ candidateError }}</p>
      <button type="button" :disabled="busy || !!candidateError" @click="confirmBatch">确认生产 {{ selected.length }} 段</button>
      <section v-if="selected.length" class="batchCard" aria-label="组合预览">
        <strong>组合预览 {{ previewIndex + 1 }} / {{ selected.length }}</strong>
        <video v-if="previewUrl" :key="previewKey" :src="previewUrl" controls preload="metadata" playsinline
          @loadedmetadata="startPreview" @timeupdate="limitPreview" />
        <span>{{ selected[previewIndex]?.spokenCopy }}</span>
        <div class="actions"><button type="button" :disabled="previewIndex === 0" @click="previewIndex--">上一段</button>
          <button type="button" :disabled="previewIndex >= selected.length - 1" @click="previewIndex++">下一段</button></div>
      </section>
    </template>
    <section v-if="activeBatch" class="batchCard" aria-label="已确认混剪批次">
      <strong>批次 {{ activeBatch.id.slice(0, 8) }}</strong>
      <span>已冻结 {{ activeBatch.clips.length }} 段，新增素材不会改变本批次。</span>
      <button v-if="!activeBatch.output" type="button" :disabled="busy" @click="renderBatch">在当前画布生成</button>
      <template v-else>
        <video :src="outputUrl" controls playsinline aria-label="商品混剪成片" />
        <a :href="outputUrl" download>下载成片</a>
      </template>
    </section>
    <p v-if="status" role="status">{{ status }}</p>
    <p v-if="error" role="alert">{{ error }}</p>
  </section>
</template>

<script setup lang="ts">
import { computed, onScopeDispose, ref, watch } from "vue";
import type { NodeMediaValue } from "@toonflow/nodes-scaffold/runtime";
import { z } from "@toonflow/nodes-scaffold/runtime";
import { useNodeFiles } from "@toonflow/nodes-scaffold/workspaceFiles";
import { defaultReview, type ProductBatch, type ProductClip, type ProductWorkbenchState } from "./productWorkbench";

const props = defineProps<{ directory?: string; nodeId: string; disabled?: boolean; connectedVideos: NodeMediaValue[] }>();
const state = defineModel<ProductWorkbenchState>({ required: true });
const emit = defineEmits<{ save: [] }>();
const { getWorkspaceFiles, uploadFile, useFileUrl } = useNodeFiles();
const indexedClips = ref<ProductClip[]>([]);
const clips = computed(() => {
  const merged = new Map(state.value.materials.filter(clip => clip.productId === state.value.productId.trim()).map(clip => [clip.id, clip]));
  for (const clip of indexedClips.value) merged.set(clip.id, clip);
  return [...merged.values()];
});
const loaded = ref(false);
const busy = ref(false);
const status = ref("");
const error = ref("");
const previewIndex = ref(0);
let request: AbortController | undefined;

const selected = computed(() => state.value.selectedIds.flatMap(id => {
  const clip = clips.value.find(item => item.id === id);
  if (!clip) return [];
  const current = review(clip);
  return current.enabled && current.status === "approved" && !!current.spokenCopy.trim() && !!current.riskBasis.trim()
    ? [{ ...clip, ...current }] : [];
}));
const candidateError = computed(() => {
  if (selected.value.length < 3) return "至少选择三个已预审片段";
  if (new Set(selected.value.map(clip => clip.group)).size < 3) return "三个片段须分别放在不同分组";
  return "";
});
const activeBatch = computed(() => state.value.batch?.productId === state.value.productId.trim() ? state.value.batch : undefined);
const outputUrl = useFileUrl(computed(() => activeBatch.value?.output
  ? { url: activeBatch.value.output.path, mimeType: activeBatch.value.output.mimeType } : undefined), showError);
const previewUrl = useFileUrl(computed(() => selected.value[previewIndex.value]
  ? { url: selected.value[previewIndex.value]!.sourcePath, mimeType: "video/mp4" } : undefined), showError);
const previewKey = computed(() => {
  const clip = selected.value[previewIndex.value];
  return clip ? `${clip.id}:${clip.startMs}:${clip.endMs}` : "";
});
watch(selected, value => { if (previewIndex.value >= value.length) previewIndex.value = Math.max(0, value.length - 1); });

onScopeDispose(() => request?.abort());
watch(() => state.value.productId, () => {
  request?.abort();
  indexedClips.value = [];
  state.value.selectedIds = [];
  loaded.value = false;
  status.value = "";
  error.value = "";
}, { flush: "sync" });

function review(clip: ProductClip) {
  return state.value.reviews[clip.id] ??= defaultReview(clip);
}

function invalidate(clip: ProductClip) {
  review(clip).status = "pending";
}

function rangeLabel(clip: ProductClip) {
  return `${(clip.startMs / 1000).toFixed(2)}–${(clip.endMs / 1000).toFixed(2)} 秒`;
}

function startPreview(event: Event) {
  const clip = selected.value[previewIndex.value];
  if (clip) (event.currentTarget as HTMLVideoElement).currentTime = clip.startMs / 1000;
}

function limitPreview(event: Event) {
  const clip = selected.value[previewIndex.value];
  const video = event.currentTarget as HTMLVideoElement;
  if (clip && video.currentTime >= clip.endMs / 1000) video.pause();
}

function showError(reason: unknown) {
  error.value = reason instanceof Error ? reason.message : String(reason);
}

async function api<T>(path: string, schema: z.ZodType<T>, options?: RequestInit) {
  const response = await fetch(path, { ...options, headers: { "x-toonflow-workspace": "1", ...options?.headers } });
  const body = z.object({ data: z.unknown().optional(), message: z.string().optional() }).safeParse(await response.json());
  if (!body.success) throw new Error("商品混剪请求失败");
  const data = schema.safeParse(body.data.data);
  if (!response.ok || !data.success) throw new Error(body.data.message || "商品混剪请求失败");
  return data.data;
}

async function work(action: (signal: AbortSignal) => Promise<void>) {
  if (busy.value || props.disabled) return;
  const current = request = new AbortController();
  busy.value = true;
  error.value = "";
  try { await action(current.signal); }
  catch (reason) { if (!current.signal.aborted) showError(reason); }
  finally { if (request === current) request = undefined; busy.value = false; }
}

async function loadClips() {
  const productId = state.value.productId.trim();
  if (!props.directory || !productId) return;
  await work(async signal => {
    status.value = "正在读取商品素材…";
    const params = new URLSearchParams({ directory: props.directory!, productId });
    const listing = await api("/api/mashup/materials/productClips?" + params,
      z.object({ clips: z.array(z.object({ id: z.string(), sourcePath: z.string().startsWith("assets/"), sourceRevision: z.string(),
        startMs: z.number(), endMs: z.number(), description: z.string(), tags: z.array(z.string()) })) }), { signal });
    signal.throwIfAborted();
    indexedClips.value = listing.clips.map(clip => ({ ...clip, productId }));
    state.value.selectedIds = state.value.selectedIds.filter(id => clips.value.some(clip => clip.id === id));
    loaded.value = true;
    status.value = `已读取 ${clips.value.length} 段素材`;
  });
}

async function transcribe(path: string, revision: string, signal: AbortSignal) {
  const transcript = await api("/api/workspaces/transcribe", z.object({ text: z.string(), revision: z.string(), segments: z.array(z.object({
    text: z.string(), start: z.number(), end: z.number(), speaker: z.string(),
  })).optional() }), { method: "POST", signal, headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ directory: props.directory, path, revision }) });
  return transcript;
}

async function uploadSources(event: Event) {
  const input = event.target as HTMLInputElement;
  const chosen = Array.from(input.files ?? []);
  input.value = "";
  if (!chosen.length || !props.directory) return;
  await ingest(chosen.map(file => ({ file })));
}

async function importConnected() {
  await ingest(props.connectedVideos.map(video => ({ video })));
}

async function ingest(sources: ({ file: File; video?: never } | { video: NodeMediaValue; file?: never })[]) {
  if (!props.directory) return;
  await work(async signal => {
    const files = getWorkspaceFiles();
    if (!files.analyzeProductVideo || !files.indexProductClips) throw new Error("当前画布未提供商品素材分析");
    let transcriptWarning = "";
    for (const [fileIndex, source] of sources.entries()) {
      status.value = `正在接入第 ${fileIndex + 1} / ${sources.length} 个视频`;
      const path = source.file ? await uploadFile(props.nodeId, source.file, { signal }) : source.video.url;
      if (!path.startsWith("assets/")) throw new Error("画布视频尚未绑定到当前工作区，请先保存为画布素材");
      const analysis = z.object({ sourceRevision: z.string(), shots: z.array(z.object({ startMs: z.number(), endMs: z.number() })) })
        .parse(await files.analyzeProductVideo(path, signal));
      status.value = `正在提取第 ${fileIndex + 1} / ${sources.length} 个视频的口播`;
      let transcript: Awaited<ReturnType<typeof transcribe>> | undefined;
      try { transcript = await transcribe(path, analysis.sourceRevision, signal); }
      catch (reason) {
        signal.throwIfAborted();
        transcriptWarning = `口播提取未完成：${reason instanceof Error ? reason.message : String(reason)}，请手工补录`;
      }
      const clipsToIndex = analysis.shots.map((shot, shotIndex) => ({ ...shot,
        description: `${source.file?.name ?? path.split("/").at(-1) ?? "画布视频"} 第 ${shotIndex + 1} 段`, tags: ["商品素材"] }));
      const stored = z.object({ clips: z.array(z.object({ id: z.string(), sourcePath: z.string(), startMs: z.number(), endMs: z.number(),
        description: z.string(), tags: z.array(z.string()) })) }).parse(await files.indexProductClips({ path,
        productId: state.value.productId.trim(), sourceRevision: analysis.sourceRevision, clips: clipsToIndex }, signal));
      const additions = stored.clips.map((storedClip, shotIndex) => {
        const shot = analysis.shots[shotIndex]!;
        const spokenCopy = transcript?.segments?.filter(segment => segment.end * 1000 > shot.startMs && segment.start * 1000 < shot.endMs)
          .map(segment => segment.text).join("，") ?? (analysis.shots.length === 1 ? transcript?.text ?? "" : "");
        const clip: ProductClip = { ...storedClip, productId: state.value.productId.trim(), sourceRevision: analysis.sourceRevision };
        state.value.reviews[clip.id] = { ...defaultReview(clip), spokenCopy };
        return clip;
      });
      state.value.materials.push(...additions);
      emit("save");
    }
    loaded.value = true;
    status.value = transcriptWarning || `已新增 ${sources.length} 个视频的片段`;
  });
}

function approve(clip: ProductClip) {
  const current = review(clip);
  if (!current.enabled || !current.spokenCopy.trim() || !current.riskBasis.trim()) return;
  current.status = "approved";
  emit("save");
}

function confirmBatch() {
  if (candidateError.value) return;
  const batch: ProductBatch = { id: crypto.randomUUID(), productId: state.value.productId.trim(), createdAt: Date.now(),
    execution: "canvas", clips: selected.value.map(clip => ({ ...clip, tags: [...clip.tags] })) };
  state.value.batch = batch;
  emit("save");
  status.value = "已冻结生产批次";
}

async function renderBatch() {
  const batch = activeBatch.value;
  if (!batch || !props.directory) return;
  await work(async signal => {
    status.value = "正在生成商品混剪成片…";
    const output = await api("/api/mashup/runs/render", z.object({ path: z.string().startsWith("assets/"), mimeType: z.string() }), {
      method: "POST", signal, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ directory: props.directory,
        segments: batch.clips.map(clip => ({ text: clip.spokenCopy, videoPath: clip.sourcePath,
          videoRevision: clip.sourceRevision, videoRange: { startMs: clip.startMs, endMs: clip.endMs }, audioPath: clip.sourcePath,
          audioRange: { startMs: clip.startMs, endMs: clip.endMs } })) }),
    });
    if (state.value.batch?.id !== batch.id) throw new Error("生产批次已变化，请重试");
    state.value.batch.output = output;
    emit("save");
    status.value = "商品混剪成片已生成";
  });
}
</script>

<style scoped lang="scss">
.productWorkbench { display: grid; gap: 8px; max-height: min(720px, 80vh); overflow: auto;
  .actions, .clipChoice { display: flex; align-items: center; gap: 8px; }
  .filePicker { color: var(--el-color-primary); cursor: pointer;
    input { width: 1px; height: 1px; position: absolute; opacity: 0; }
  }
  .clipCard, .batchCard { display: grid; gap: 6px; padding: 8px; border: 1px solid var(--el-border-color); border-radius: 6px; }
  textarea { min-height: 48px; resize: vertical; }
  video { width: 100%; max-height: 210px; background: #151515; }
  .hint, small { color: var(--el-text-color-secondary); }
  p { margin: 0; }
}
</style>
