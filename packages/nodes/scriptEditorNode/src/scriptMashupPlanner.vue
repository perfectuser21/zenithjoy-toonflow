<template>
  <details class="mashupPlanner">
    <summary>按产品自动混剪</summary>
    <label>
      产品编号
      <input v-model.trim="productId" maxlength="120" :disabled="working || disabled" aria-label="混剪产品编号" />
    </label>
    <button type="button" :disabled="working || disabled || !productId || !directory" @click="loadClips">读取已标注片段</button>
    <p v-if="loaded && !clips.length" role="status">没有这个产品的已标注片段。</p>
    <p v-if="truncated" role="status">这里只显示前 96 个片段。</p>
    <template v-if="clips.length">
      <label>
        混剪方式
        <select v-model="mode" :disabled="working || disabled" aria-label="自动混剪方式">
          <option value="fixedScript">固定文案，换画面</option>
          <option value="fixedMaterial">固定画面，换文案</option>
        </select>
      </label>
      <label>
        候选数量
        <input v-model.number="count" type="number" min="1" max="8" :disabled="working || disabled" aria-label="候选数量" />
      </label>
      <fieldset :disabled="working || disabled">
        <legend>{{ mode === "fixedScript" ? "选可用片段" : "按播放顺序选片段" }}</legend>
        <label v-for="clip in clips" :key="clip.id" class="clipChoice">
          <input v-model="selectedIds" type="checkbox" :value="clip.id" />
          <span>{{ mode === "fixedMaterial" && selectedIds.includes(clip.id) ? `${selectedIds.indexOf(clip.id) + 1}. ` : "" }}{{ clip.description }}（{{ rangeLabel(clip.startMs, clip.endMs) }}）</span>
        </label>
      </fieldset>
      <p v-if="mode === 'fixedMaterial' && !generateScripts" role="status">先在文案编辑区选择 AI 模型。</p>
      <p v-else-if="mode === 'fixedMaterial' && selectedIds.length !== segments.length" role="status">选中 {{ selectedIds.length }} 个片段，当前文案有 {{ segments.length }} 段，两者需要相同。</p>
      <button type="button" :disabled="working || disabled || !canPlan" @click="makePlans">生成混剪候选</button>
    </template>
    <p v-if="working" role="status">正在处理…</p>
    <p v-if="error" role="alert">{{ error }}</p>
    <p v-if="variants.length && variants.length < requestedCount" role="status">当前素材只组合出 {{ variants.length }} 套可用画面。</p>
    <button v-if="variants.length" type="button" :disabled="working || disabled || !voiceReady"
      @click="emit('renderBatch', mode, variants.map(variant => variant.shots))">生成全部 {{ variants.length }} 条成片</button>
    <p v-if="variants.length && !voiceReady" role="status">先在上方选择有效音色，再生成整批成片。</p>
    <ol v-if="variants.length">
      <li v-for="(variant, index) in variants" :key="index">
        <strong>方案 {{ index + 1 }}</strong>
        <ol>
          <li v-for="shot in variant.shots" :key="shot.id">
            {{ shot.text }} → {{ shot.videoPath.split("/").at(-1) }} {{ rangeLabel(shot.videoRange.startMs, shot.videoRange.endMs) }}
            <span v-if="shot.matchedTags?.length">（{{ shot.matchedTags.join("、") }}）</span>
          </li>
        </ol>
        <button type="button" :disabled="working || disabled" @click="emit('apply', mode, variant.shots)">选用方案 {{ index + 1 }}</button>
      </li>
    </ol>
  </details>
</template>

<script setup lang="ts">
import { computed, onScopeDispose, ref, watch } from "vue";
import { z } from "@toonflow/nodes-scaffold/runtime";
import { indexedMashupClipSchema, mashupShotSchema, type IndexedMashupClip, type MashupMode, type MashupShot, type ScriptDraft } from "./scriptMashupPlan";

const props = defineProps<{
  directory?: string;
  disabled?: boolean;
  voiceReady?: boolean;
  segments: { id: string; text: string; tags: string[] }[];
  generateScripts?: (clips: IndexedMashupClip[], count: number, signal: AbortSignal) => Promise<ScriptDraft[]>;
}>();
const emit = defineEmits<{ apply: [mode: MashupMode, shots: MashupShot[]]; renderBatch: [mode: MashupMode, variants: MashupShot[][]] }>();
const productId = ref("");
const mode = ref<MashupMode>("fixedScript");
const count = ref(3);
const clips = ref<IndexedMashupClip[]>([]);
const selectedIds = ref<string[]>([]);
const variants = ref<{ shots: MashupShot[] }[]>([]);
const requestedCount = ref(0);
const loaded = ref(false);
const truncated = ref(false);
const error = ref("");
const request = ref<AbortController>();
const working = computed(() => !!request.value);
const canPlan = computed(() => !!props.segments.length && props.segments.length <= 24 && props.segments.every(segment => segment.text.trim())
  && selectedIds.value.length > 0 && Number.isSafeInteger(count.value) && count.value > 0 && count.value <= 8
  && (mode.value === "fixedScript" || props.generateScripts && selectedIds.value.length === props.segments.length));

function rangeLabel(start: number, end: number) {
  return `${(start / 1000).toFixed(2)}–${(end / 1000).toFixed(2)} 秒`;
}

watch(() => [props.directory, productId.value], () => {
  request.value?.abort();
  loaded.value = false;
  truncated.value = false;
  clips.value = [];
  selectedIds.value = [];
  variants.value = [];
  error.value = "";
}, { flush: "sync" });
watch(() => [mode.value, selectedIds.value, count.value], () => {
  variants.value = [];
}, { deep: true, flush: "sync" });
watch(mode, current => {
  selectedIds.value = current === "fixedScript" ? clips.value.map(clip => clip.id) : [];
}, { flush: "sync" });
watch(() => props.segments.map(segment => mode.value === "fixedScript" ? [segment.id, segment.text] : segment.id), (current, previous) => {
  if (JSON.stringify(current) !== JSON.stringify(previous)) variants.value = [];
}, { flush: "sync" });
onScopeDispose(() => request.value?.abort());

async function api<T>(path: string, signal: AbortSignal, schema: z.ZodType<T>, body?: unknown) {
  const response = await fetch(path, { method: body === undefined ? "GET" : "POST", signal,
    headers: { "x-toonflow-workspace": "1", ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const envelope = z.object({ data: schema.optional(), message: z.string().optional() }).safeParse(await response.json());
  if (!response.ok || !envelope.success || envelope.data.data === undefined) {
    throw new Error(envelope.success && envelope.data.message || "素材匹配请求失败");
  }
  return envelope.data.data;
}

async function work(action: (signal: AbortSignal) => Promise<void>) {
  if (working.value || props.disabled) return;
  const active = new AbortController();
  request.value = active;
  error.value = "";
  try { await action(active.signal); }
  catch (cause) {
    if (!active.signal.aborted) error.value = cause instanceof Error ? cause.message : "素材匹配失败";
  } finally { if (request.value === active) request.value = undefined; }
}

async function loadClips() {
  const { directory } = props;
  const product = productId.value;
  if (!directory || !product) return;
  await work(async signal => {
    const params = new URLSearchParams({ directory, productId: product });
    const listing = await api("/api/mashup/materials/productClips?" + params, signal,
      z.object({ clips: z.array(indexedMashupClipSchema), truncated: z.boolean() }));
    signal.throwIfAborted();
    clips.value = listing.clips;
    selectedIds.value = mode.value === "fixedScript" && !loaded.value
      ? listing.clips.map(clip => clip.id)
      : selectedIds.value.filter(id => listing.clips.some(clip => clip.id === id));
    variants.value = [];
    truncated.value = listing.truncated;
    loaded.value = true;
  });
}

async function makePlans() {
  const { directory, generateScripts } = props;
  if (!directory || !canPlan.value) return;
  const selected = [...selectedIds.value];
  const product = productId.value;
  const modeAtStart = mode.value;
  const targetCount = count.value;
  const segments = props.segments.map(segment => ({ ...segment, text: segment.text.trim() }));
  const basis = JSON.stringify([segments, selected, targetCount, modeAtStart]);
  variants.value = [];
  await work(async signal => {
    const runId = crypto.randomUUID();
    const input = modeAtStart === "fixedScript" ? { count: targetCount, segments }
      : { clipIds: selected, scripts: await generateScripts!(selected.map(id => clips.value.find(clip => clip.id === id)!), targetCount, signal) };
    signal.throwIfAborted();
    await api("/api/mashup/runs/create", signal, z.object({ id: z.uuid() }),
      { id: runId, selectedMaterialIds: selected, payload: { kind: "productVideoClip", productId: product } });
    const plan = await api("/api/mashup/runs/plan", signal,
      z.object({ variants: z.array(z.object({ shots: z.array(mashupShotSchema) })), requestedCount: z.number() }),
      { runId, directory, productId: product, mode: modeAtStart, ...input });
    signal.throwIfAborted();
    if (basis !== JSON.stringify([props.segments.map(segment => ({ ...segment, text: segment.text.trim() })), selectedIds.value, count.value, mode.value])) {
      throw new Error("文案或素材已变化，请重新生成候选");
    }
    requestedCount.value = plan.requestedCount;
    variants.value = plan.variants;
  });
}
</script>

<style scoped lang="scss">
.mashupPlanner {
  display: grid;
  gap: 6px;
  border: 1px solid var(--el-border-color);
  border-radius: 6px;
  padding: 8px;
}
.mashupPlanner[open] > * { margin-bottom: 6px; }
.clipChoice { display: flex; gap: 6px; font-weight: 400; }
fieldset { max-height: 180px; overflow: auto; }
[role="alert"] { color: var(--el-color-danger); }
</style>
