<template>
  <section class="productWorkbench" aria-label="商品混剪工作台">
    <label>商品
      <input v-model.trim="state.productId" maxlength="120" :disabled="busy" aria-label="混剪商品" />
    </label>
    <div class="actions">
      <button type="button" :disabled="busy || !state.productId || !directory" @click="loadClips">读取商品素材</button>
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
        <input v-model.trim="review(clip).group" maxlength="20" :disabled="busy" aria-label="素材分组" />
      </label>
      <label>口播
        <textarea v-model.trim="review(clip).spokenCopy" maxlength="2000" :disabled="busy" aria-label="素材口播" />
      </label>
      <label>风险依据
        <textarea v-model.trim="review(clip).riskBasis" maxlength="2000" :disabled="busy" aria-label="风险依据" />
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
    </template>
    <section v-if="state.batch" class="batchCard" aria-label="已确认混剪批次">
      <strong>批次 {{ state.batch.id.slice(0, 8) }}</strong>
      <span>已冻结 {{ state.batch.clips.length }} 段，新增素材不会改变本批次。</span>
      <button v-if="!state.batch.output" type="button" :disabled="busy" @click="renderBatch">在当前画布生成</button>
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
import { z } from "@toonflow/nodes-scaffold/runtime";
import { useNodeFiles } from "@toonflow/nodes-scaffold/workspaceFiles";
import { defaultReview, type ProductBatch, type ProductClip, type ProductWorkbenchState } from "./productWorkbench";

const props = defineProps<{ directory?: string; nodeId: string; disabled?: boolean }>();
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
const outputUrl = useFileUrl(computed(() => state.value.batch?.output
  ? { url: state.value.batch.output.path, mimeType: state.value.batch.output.mimeType } : undefined), showError);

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

function rangeLabel(clip: ProductClip) {
  return `${(clip.startMs / 1000).toFixed(2)}–${(clip.endMs / 1000).toFixed(2)} 秒`;
}

function showError(reason: unknown) {
  error.value = reason instanceof Error ? reason.message : String(reason);
}

async function api<T>(path: string, schema: z.ZodType<T>, options?: RequestInit) {
  const response = await fetch(path, { ...options, headers: { "x-toonflow-workspace": "1", ...options?.headers } });
  const body = z.object({ data: schema.optional(), message: z.string().optional() }).safeParse(await response.json());
  if (!response.ok || !body.success || body.data.data === undefined) throw new Error(body.success && body.data.message || "商品混剪请求失败");
  return body.data.data;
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
  await work(async signal => {
    const files = getWorkspaceFiles();
    if (!files.analyzeProductVideo) throw new Error("当前画布未提供商品素材分析");
    for (const [fileIndex, file] of chosen.entries()) {
      status.value = `正在上传第 ${fileIndex + 1} / ${chosen.length} 个视频`;
      const path = await uploadFile(props.nodeId, file, { signal });
      const analysis = z.object({ sourceRevision: z.string(), shots: z.array(z.object({ startMs: z.number(), endMs: z.number() })) })
        .parse(await files.analyzeProductVideo(path, signal));
      status.value = `正在提取第 ${fileIndex + 1} / ${chosen.length} 个视频的口播`;
      const transcript = await transcribe(path, analysis.sourceRevision, signal);
      const additions = analysis.shots.map((shot, shotIndex) => {
        const spokenCopy = transcript.segments?.filter(segment => segment.end * 1000 > shot.startMs && segment.start * 1000 < shot.endMs)
          .map(segment => segment.text).join("，") ?? (analysis.shots.length === 1 ? transcript.text : "");
        const id = crypto.randomUUID();
        const clip: ProductClip = { id, productId: state.value.productId.trim(), sourcePath: path, sourceRevision: analysis.sourceRevision, ...shot,
          description: `${file.name} 第 ${shotIndex + 1} 段`, tags: [] };
        state.value.reviews[id] = { ...defaultReview(clip), spokenCopy,
          riskBasis: "请人工核对画面和口播中的商品、功效、承诺及依据；资料不足不得通过预审。" };
        return clip;
      });
      state.value.materials.push(...additions);
      emit("save");
    }
    loaded.value = true;
    status.value = `已新增 ${chosen.length} 个视频的片段`;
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
    execution: "canvas", clips: structuredClone(selected.value) };
  state.value.batch = batch;
  emit("save");
  status.value = "已冻结生产批次";
}

async function renderBatch() {
  const batch = state.value.batch;
  if (!batch || !props.directory) return;
  await work(async signal => {
    status.value = "正在生成商品混剪成片…";
    const output = await api("/api/mashup/runs/render", z.object({ path: z.string().startsWith("assets/"), mimeType: z.string() }), {
      method: "POST", signal, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ directory: props.directory,
        segments: batch.clips.map(clip => ({ id: clip.id, text: clip.spokenCopy, videoPath: clip.sourcePath,
          videoRevision: clip.sourceRevision, videoRange: { startMs: clip.startMs, endMs: clip.endMs }, audioPath: clip.sourcePath,
          audioRevision: clip.sourceRevision, audioRange: { startMs: clip.startMs, endMs: clip.endMs } })) }),
    });
    if (state.value.batch?.id !== batch.id) throw new Error("生产批次已变化，请重试");
    state.value.batch.output = output;
    emit("save");
    status.value = "商品混剪成片已生成";
  });
}
</script>

<style scoped lang="scss">
.productWorkbench { display: grid; gap: 8px;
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
