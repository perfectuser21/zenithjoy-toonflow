<template>
  <section class="productWorkbench" aria-label="商品混剪工作台">
    <nav aria-label="混剪步骤">
      <button
        v-for="(title, i) in steps"
        :key="title"
        type="button"
        :aria-current="step === i ? 'step' : undefined"
        :disabled="busy || (i > 0 && !items.length && !(i === 3 && batches.length))"
        @click="go(i)">
        {{ i + 1 }} {{ title }}
      </button>
    </nav>
    <div class="body" ref="panel">
      <p v-if="error" role="alert">{{ error }}</p>
      <p v-if="status" role="status">{{ status }}</p>
      <fieldset :disabled="busy || disabled">
        <template v-if="step === 0">
          <h3>收集一个商品的素材</h3>
          <p>先整理原片，再核对口播、选择方案，最后生成视频。</p>
          <label>
            商品名
            <input
              v-model.trim="state.productId"
              placeholder="例如 消毒片"
              maxlength="120"
              aria-label="混剪商品"
              @keydown.enter.prevent="loadClips" />
          </label>
          <p v-if="!directory">请先打开并保存一个画布项目。</p>
          <template v-else-if="state.productId">
            <div class="row">
              <button class="primary" @click="picker?.click()">上传并提取口播</button>
              <input type="file" ref="picker" hidden accept="video/*" multiple @change="uploadSources" />
              <button @click="loadClips">读取商品素材</button>
              <button v-if="connectedVideos.length" @click="importConnected">接入画布视频（{{ connectedVideos.length }}）</button>
            </div>
            <p v-if="!items.length">读取当前项目中同名商品的素材，也可以从电脑选视频或连接画布视频。</p>
            <template v-else>
              <strong>{{ items.length }} 段 · {{ groups.length }} 组 · {{ duplicateCount }} 段重复</strong>
              <p>有口播 {{ spokenCount }} 段，{{ riskCount }} 段含待核实表述。点分组试听，重复片段只推荐一次。</p>
              <div class="groups">
                <button v-for="g in groups" :key="g.name" @click="openClip(g.first, g.name)">
                  {{ g.name }}
                  <b>{{ g.count }}</b>
                </button>
              </div>
              <button class="primary" @click="openClip(nextReview)">下一步 · 预审口播</button>
              <button v-if="items.length > spokenCount" @click="extractMissing">补提缺失的口播</button>
            </template>
          </template>
          <p v-else>填入商品名，再上传原片或读取项目里已保存的素材。</p>
        </template>
        <template v-else-if="step === 1">
          <h3>试听和预审 · 已确认 {{ approved }} / {{ items.length }}</h3>
          <select v-model="filter" aria-label="按组查看" @change="focusId = ''">
            <option value="">全部分组</option>
            <option v-for="g in groups" :key="g.name" :value="g.name">{{ g.name }}（{{ g.count }}）</option>
          </select>
          <select :value="focus?.id" aria-label="选择片段" @change="focusId = ($event.target as HTMLSelectElement).value">
            <option v-for="c in filtered" :key="c.id" :value="c.id">{{ ready(c) ? "✓ " : "" }}{{ c.description }}</option>
          </select>
          <template v-if="focus && edit">
            <video
              v-if="previewUrl"
              :key="previewKey"
              :src="previewUrl"
              controls
              playsinline
              preload="metadata"
              @loadedmetadata="startPreview"
              @timeupdate="limitPreview" />
            <p v-if="!previewUrl && !error">正在打开原片…</p>
            <div class="row">
              <button :disabled="at <= 0" @click="focusId = filtered[at - 1]!.id">上一段</button>
              <span>{{ at + 1 }} / {{ filtered.length }}</span>
              <button :disabled="at >= filtered.length - 1" @click="focusId = filtered[at + 1]!.id">下一段</button>
              <label>
                <input type="checkbox" v-model="edit.enabled" @change="invalidate(focus)" />
                启用
              </label>
            </div>
            <label>
              分组
              <input
                v-model.trim="edit.group"
                aria-label="素材分组"
                placeholder="开头、卖点名称或结尾"
                maxlength="20"
                @input="
                  invalidate(focus);
                  filter = '';
                " />
            </label>
            <p>首尾命名为「开头」「结尾」，中间按卖点分组。</p>
            <label>
              口播文案
              <textarea
                v-model="edit.spokenCopy"
                maxlength="2000"
                aria-label="素材口播"
                placeholder="对照原声校正或补录"
                @input="invalidate(focus)"></textarea>
            </label>
            <button v-if="!edit.spokenCopy.trim()" @click="extractMissing">提取缺失口播（{{ items.length - spokenCount }}）</button>
            <p v-if="repeat" class="warn">与 {{ repeat.description }} 内容相同，推荐时去重。</p>
            <p v-for="issue in issues" :key="issue" class="warn">{{ issue }}</p>
            <label v-if="issues.length || edit.riskBasis">
              核实依据
              <textarea
                v-model.trim="edit.riskBasis"
                maxlength="2000"
                aria-label="风险依据"
                placeholder="填写能核对的资料和适用条件"
                @input="invalidate(focus)"></textarea>
            </label>
            <p>只检查文案常见风险，改字不会改变原声。请听完再确认。</p>
            <button :disabled="!canApprove || ready(focus)" @click="approve(focus)">{{ ready(focus) ? "已预审" : "确认这段口播" }}</button>
          </template>
          <button class="primary" @click="go(2)">{{ returnPlan ? "返回测试方案" : "下一步 · 看测试方案" }}</button>
        </template>
        <template v-else-if="step === 2">
          <h3>先小批比较 · 选择一条方案</h3>
          <p>每组取一段，优先用已确认的口播。往下看完整文案，复核选中的片段后再冻结。</p>
          <div class="row">
            <button v-for="plan in plans" :key="plan.title" @click="choose(plan.clips)">{{ plan.title }}</button>
          </div>
          <p v-if="!plans.length">缺少{{ missingRoles }}，请回第 2 步补充分组、启用片段或填写口播。</p>
          <p v-if="chosen">{{ chosen.why }}</p>
          <template v-if="selected.length">
            <div v-for="(c, i) in selected" :key="c.id" class="segment">
              <strong>{{ i + 1 }} · {{ c.group }}</strong>
              <select
                :aria-label="'替换第' + (i + 1) + '段'"
                :value="c.id"
                @change="replace(i, ($event.target as HTMLSelectElement).value)">
                <option v-for="option in replacements(c)" :key="option.id" :value="option.id">{{ option.description }}</option>
              </select>
              <div>{{ c.spokenCopy }}</div>
              <div class="row">
                <button @click="inspect(c)">{{ ready(c) ? "试听" : "去复核" }}</button>
                <button v-if="role(c.group) === 'middle' && selected.length > 3" @click="remove(i)">移出方案</button>
              </div>
            </div>
            <select v-if="extra.length" value="" aria-label="增加卖点" @change="insert(($event.target as HTMLSelectElement).value)">
              <option value="">＋ 添加一个卖点</option>
              <option v-for="c in extra" :key="c.id" :value="c.id">{{ c.group }} · {{ c.description }}</option>
            </select>
            <strong>完整口播 · {{ (duration / 1000).toFixed(1) }} 秒</strong>
            <div>{{ selected.map((c) => c.spokenCopy).join(" ") }}</div>
            <p v-if="candidateError" class="warn">{{ candidateError }}</p>
            <button v-if="unreviewed" @click="inspect(unreviewed)">复核下一段</button>
            <button class="primary" :disabled="!!candidateError" @click="confirmBatch">确认方案并冻结 {{ selected.length }} 段</button>
          </template>
          <button @click="go(1)">返回预审</button>
        </template>
        <template v-else>
          <h3>生产与下载</h3>
          <template v-if="activeBatch">
            <select
              v-if="batches.length > 1"
              :value="activeBatch.id"
              aria-label="查看批次"
              @change="batchId = ($event.target as HTMLSelectElement).value">
              <option v-for="b in batches" :key="b.id" :value="b.id">{{ b.id.slice(0, 8) }} · {{ b.output ? "已完成" : "待生成" }}</option>
            </select>
            <strong>已冻结 {{ activeBatch.clips.length }} 段 · {{ activeBatch.id.slice(0, 8) }}</strong>
            <p>新增素材不会改变这条方案。当前由画布生成。</p>
            <div v-for="c in activeBatch.clips" :key="c.id">
              <b>{{ c.group }}</b>
              　{{ c.spokenCopy }}
            </div>
            <button v-if="!activeBatch.output" class="primary" @click="renderBatch">在当前画布生成</button>
            <template v-else>
              <video :src="outputUrl" controls playsinline aria-label="商品混剪成片" />
              <a :href="outputUrl" download>下载成片</a>
            </template>
          </template>
          <p v-else>还没有已确认的方案。先在第 3 步选片并冻结组合。</p>
          <button @click="go(2)">返回选方案</button>
          <button @click="go(0)">继续添加素材</button>
        </template>
      </fieldset>
    </div>
  </section>
</template>
<script setup lang="ts">
import { computed, onScopeDispose, ref, watch } from "vue";
import type { NodeMediaValue } from "@toonflow/nodes-scaffold/runtime";
import { z } from "@toonflow/nodes-scaffold/runtime";
import { useNodeFiles } from "@toonflow/nodes-scaffold/workspaceFiles";
import {
  defaultReview,
  fingerprint,
  ready,
  risks,
  role,
  testPlans,
  type ReviewedClip,
  type ProductBatch,
  type ProductClip,
  type ProductWorkbenchState,
} from "./productWorkbench";

const props = defineProps<{ directory?: string; nodeId: string; disabled?: boolean; connectedVideos: NodeMediaValue[] }>();
const state = defineModel<ProductWorkbenchState>({ required: true });
const emit = defineEmits<{ save: [] }>();
const { getWorkspaceFiles, uploadFile, useFileUrl } = useNodeFiles();
const indexedClips = ref<ProductClip[]>([]);
const clips = computed(() => {
  const merged = new Map(
    state.value.materials.filter((clip) => clip.productId === state.value.productId.trim()).map((clip) => [clip.id, clip]),
  );
  for (const clip of indexedClips.value) merged.set(clip.id, clip);
  return [...merged.values()];
});
const busy = ref(false);
const status = ref("");
const error = ref("");
let request: AbortController | undefined;
const steps = ["素材", "预审", "方案", "生产"];
const step = ref(0);
const panel = ref<HTMLElement>();
const picker = ref<HTMLInputElement>();
const focusId = ref("");
const filter = ref("");
const batchId = ref("");
const returnPlan = ref(false);
const items = computed(() => clips.value.map((c) => ({ ...c, ...review(c) })));
const groups = computed(() => {
  const result = new Map<string, { name: string; first: ReviewedClip; count: number }>();
  for (const c of items.value) {
    const name = c.group || "待分组";
    const g = result.get(name);
    if (g) g.count++;
    else result.set(name, { name, first: c, count: 1 });
  }
  return [...result.values()];
});
const duplicateCount = computed(() => items.value.length - new Set(items.value.map(fingerprint)).size);
const spokenCount = computed(() => items.value.filter((c) => c.spokenCopy.trim()).length);
const riskCount = computed(() => items.value.filter((c) => c.enabled && !ready(c) && risks(c.spokenCopy).length).length);
const approved = computed(() => items.value.filter(ready).length);
const nextReview = computed(() => items.value.find((c) => c.enabled && !ready(c)) ?? items.value[0]);
const filtered = computed(() => items.value.filter((c) => !filter.value || (c.group || "待分组") === filter.value));
const focus = computed(() => filtered.value.find((c) => c.id === focusId.value) ?? filtered.value[0]);
const at = computed(() => filtered.value.findIndex((c) => c.id === focus.value?.id));
const edit = computed(() => (focus.value ? review(focus.value) : undefined));
const issues = computed(() => risks(edit.value?.spokenCopy ?? ""));
const repeat = computed(
  () => focus.value && items.value.find((c) => c.id !== focus.value!.id && fingerprint(c) === fingerprint(focus.value!)),
);
const canApprove = computed(() => focus.value && ready({ ...focus.value, status: "approved" }));
const pool = computed(() => {
  const seen = new Set<string>();
  return items.value
    .filter((c) => c.enabled && c.group.trim() && c.group !== "待分组" && c.spokenCopy.trim())
    .sort((a, b) => Number(ready(b)) - Number(ready(a)) || risks(a.spokenCopy).length - risks(b.spokenCopy).length)
    .filter((c) => {
      const key = fingerprint(c);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
});
const missingRoles = computed(
  () =>
    Object.entries({ start: "开头", middle: "卖点", end: "结尾" })
      .filter(([r]) => !pool.value.some((c) => role(c.group) === r))
      .map(([, name]) => name)
      .join("、") || "90 秒内的组合",
);
const plans = computed(() => testPlans(pool.value));
const selected = computed(() => state.value.selectedIds.flatMap((id) => items.value.filter((c) => c.id === id)));
const chosen = computed(() =>
  plans.value.find((p) => p.clips.length === selected.value.length && p.clips.every((c, i) => c.id === selected.value[i]?.id)),
);
const duration = computed(() => selected.value.reduce((sum, c) => sum + c.endMs - c.startMs, 0));
const unreviewed = computed(() => selected.value.find((c) => !ready(c)));
const extra = computed(() => pool.value.filter((c) => role(c.group) === "middle" && !selected.value.some((s) => s.group === c.group)));
const candidateError = computed(() => {
  const list = selected.value;
  if (list.length < 3 || list.length > 24 || list.length !== state.value.selectedIds.length) return "需要 3 到 24 段，请重新选择方案";
  if (list.some((c, i) => role(c.group) !== (i === 0 ? "start" : i === list.length - 1 ? "end" : "middle")))
    return "请按开头、卖点、结尾重新选方案";
  if (new Set(list.map((c) => c.group)).size !== list.length || new Set(list.map(fingerprint)).size !== list.length)
    return "同组或重复片段请只留一段";
  if (duration.value > 90000) return "超过 90 秒，请移除部分卖点";
  if (unreviewed.value) return "还有 " + list.filter((c) => !ready(c)).length + " 段待确认或已停用，复核后再生产";
  return "";
});
const batches = computed(() =>
  [state.value.batch, ...(state.value.history ?? [])].filter((b): b is ProductBatch => !!b && b.productId === state.value.productId.trim()),
);
const activeBatch = computed(() => batches.value.find((b) => b.id === batchId.value) ?? batches.value[0]);
const outputUrl = useFileUrl(
  computed(() => (activeBatch.value?.output ? { url: activeBatch.value.output.path, mimeType: "video/mp4" } : undefined)),
  showError,
);
const previewPath = computed(() => (step.value === 1 ? focus.value?.sourcePath : undefined));
const previewUrl = useFileUrl(
  computed(() => (previewPath.value ? { url: previewPath.value, mimeType: "video/mp4" } : undefined)),
  showError,
);
const previewKey = computed(() => focus.value?.id);
function go(i: number) {
  if (i === 0 || i === 3) returnPlan.value = false;
  step.value = i;
  error.value = "";
  status.value = "";
  if (i === 1 && focus.value) focusId.value = focus.value.id;
  if (i === 2 && (!selected.value.length || selected.value.length !== state.value.selectedIds.length) && plans.value[0])
    choose(plans.value[0].clips);
  if (panel.value) panel.value.scrollTop = 0;
}
function openClip(c?: ReviewedClip, group = "") {
  filter.value = group;
  focusId.value = c?.id ?? "";
  returnPlan.value = false;
  go(1);
}
function inspect(c: ReviewedClip) {
  openClip(c);
  returnPlan.value = true;
}
function choose(list: ReviewedClip[]) {
  state.value.selectedIds = list.map((c) => c.id);
}
function replacements(c: ReviewedClip) {
  return [c, ...pool.value.filter((x) => x.group === c.group && x.id !== c.id)];
}
function replace(i: number, id: string) {
  state.value.selectedIds.splice(i, 1, id);
}
function remove(i: number) {
  state.value.selectedIds.splice(i, 1);
}
function insert(id: string) {
  if (id) state.value.selectedIds.splice(-1, 0, id);
}
let timer: ReturnType<typeof setTimeout> | undefined;
onScopeDispose(() => {
  request?.abort();
  clearTimeout(timer);
});
watch(
  () => state.value.productId,
  () => {
    request?.abort();
    indexedClips.value = [];
    state.value.selectedIds = [];
    filter.value = "";
    focusId.value = "";
    batchId.value = "";
    returnPlan.value = false;
    go(0);
  },
  { flush: "sync" },
);
watch(
  [() => state.value.productId, () => props.directory],
  () => {
    clearTimeout(timer);
    if (state.value.productId && props.directory) timer = setTimeout(() => void loadClips(), 400);
  },
  { immediate: true },
);

function review(clip: ProductClip) {
  return (state.value.reviews[clip.id] ??= defaultReview(clip));
}
function invalidate(clip: ProductClip) {
  review(clip).status = "pending";
}
function startPreview(event: Event) {
  if (focus.value) (event.currentTarget as HTMLVideoElement).currentTime = focus.value.startMs / 1000;
}
function limitPreview(event: Event) {
  const v = event.currentTarget as HTMLVideoElement;
  if (focus.value && v.currentTime >= focus.value.endMs / 1000) v.pause();
}
async function extractMissing() {
  await work(async (signal) => {
    const missing = clips.value.filter((c) => !review(c).spokenCopy.trim() && review(c).enabled);
    const paths = [...new Set(missing.map((c) => c.sourcePath))];
    for (const [i, path] of paths.entries()) {
      status.value = "正在提取口播 " + (i + 1) + " / " + paths.length;
      const parts = missing.filter((c) => c.sourcePath === path);
      const transcript = await transcribe(path, parts[0]!.sourceRevision, signal);
      signal.throwIfAborted();
      for (const c of parts) {
        const copy = transcript.segments
          ?.filter((s) => s.end * 1000 > c.startMs && s.start * 1000 < c.endMs)
          .map((s) => s.text)
          .join("，");
        const text = copy || (clips.value.filter((x) => x.sourcePath === path).length === 1 ? transcript.text : "");
        if (text && !review(c).spokenCopy.trim()) {
          review(c).spokenCopy = text.slice(0, 2000);
          invalidate(c);
        }
      }
      emit("save");
    }
    status.value = "已有口播 " + spokenCount.value + " / " + items.value.length + " 段，未识别的请试听补录";
  });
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
  clearTimeout(timer);
  const current = (request = new AbortController());
  busy.value = true;
  error.value = "";
  try {
    await action(current.signal);
  } catch (reason) {
    if (!current.signal.aborted) {
      status.value = "";
      showError(reason);
    }
  } finally {
    if (request === current) request = undefined;
    busy.value = false;
  }
}

async function loadClips() {
  const productId = state.value.productId.trim();
  if (!props.directory || !productId) return;
  await work(async (signal) => {
    status.value = "正在读取商品素材…";
    const params = new URLSearchParams({ directory: props.directory!, productId });
    const listing = await api(
      "/api/mashup/materials/productClips?" + params,
      z.object({
        truncated: z.boolean().optional(),
        clips: z.array(
          z.object({
            id: z.string(),
            sourcePath: z.string().startsWith("assets/"),
            sourceRevision: z.string(),
            startMs: z.number(),
            endMs: z.number(),
            description: z.string(),
            tags: z.array(z.string()),
          }),
        ),
      }),
      { signal },
    );
    signal.throwIfAborted();
    indexedClips.value = listing.clips.map((clip) => ({ ...clip, productId }));
    state.value.selectedIds = state.value.selectedIds.filter((id) => clips.value.some((clip) => clip.id === id));

    status.value = listing.truncated
      ? "项目索引超过 96 段，只读取了前 96 段，已保留节点中的其他片段"
      : `已读取 ${clips.value.length} 段素材`;
  });
}

async function transcribe(path: string, revision: string, signal: AbortSignal) {
  const transcript = await api(
    "/api/workspaces/transcribe",
    z.object({
      text: z.string(),
      revision: z.string(),
      segments: z
        .array(
          z.object({
            text: z.string(),
            start: z.number(),
            end: z.number(),
            speaker: z.string(),
          }),
        )
        .optional(),
    }),
    {
      method: "POST",
      signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ directory: props.directory, path, revision }),
    },
  );
  return transcript;
}

async function uploadSources(event: Event) {
  const input = event.target as HTMLInputElement;
  const chosen = Array.from(input.files ?? []);
  input.value = "";
  if (!chosen.length || !props.directory) return;
  await ingest(chosen.map((file) => ({ file })));
}

async function importConnected() {
  await ingest(props.connectedVideos.map((video) => ({ video })));
}

async function ingest(sources: ({ file: File; video?: never } | { video: NodeMediaValue; file?: never })[]) {
  if (!props.directory) return;
  await work(async (signal) => {
    const files = getWorkspaceFiles();
    if (!files.analyzeProductVideo || !files.indexProductClips) throw new Error("当前画布未提供商品素材分析");
    let transcriptWarning = "";
    for (const [fileIndex, source] of sources.entries()) {
      status.value = `正在接入第 ${fileIndex + 1} / ${sources.length} 个视频`;
      const path = source.file ? await uploadFile(props.nodeId, source.file, { signal }) : source.video.url;
      if (!path.startsWith("assets/")) throw new Error("画布视频尚未绑定到当前工作区，请先保存为画布素材");
      const analysis = z
        .object({ sourceRevision: z.string(), shots: z.array(z.object({ startMs: z.number(), endMs: z.number() })) })
        .parse(await files.analyzeProductVideo(path, signal));
      status.value = `正在提取第 ${fileIndex + 1} / ${sources.length} 个视频的口播`;
      let transcript: Awaited<ReturnType<typeof transcribe>> | undefined;
      try {
        transcript = await transcribe(path, analysis.sourceRevision, signal);
      } catch (reason) {
        signal.throwIfAborted();
        transcriptWarning = `口播提取未完成：${reason instanceof Error ? reason.message : String(reason)}，请手工补录`;
      }
      const clipsToIndex = analysis.shots.map((shot, shotIndex) => ({
        ...shot,
        description: `${source.file?.name ?? path.split("/").at(-1) ?? "画布视频"} 第 ${shotIndex + 1} 段`,
        tags: ["商品素材"],
      }));
      const stored = z
        .object({
          clips: z.array(
            z.object({
              id: z.string(),
              sourcePath: z.string(),
              startMs: z.number(),
              endMs: z.number(),
              description: z.string(),
              tags: z.array(z.string()),
            }),
          ),
        })
        .parse(
          await files.indexProductClips(
            { path, productId: state.value.productId.trim(), sourceRevision: analysis.sourceRevision, clips: clipsToIndex },
            signal,
          ),
        );
      const additions = stored.clips.map((storedClip, shotIndex) => {
        const shot = analysis.shots[shotIndex]!;
        const spokenCopy =
          transcript?.segments
            ?.filter((segment) => segment.end * 1000 > shot.startMs && segment.start * 1000 < shot.endMs)
            .map((segment) => segment.text)
            .join("，") ?? (analysis.shots.length === 1 ? (transcript?.text ?? "") : "");
        const clip: ProductClip = { ...storedClip, productId: state.value.productId.trim(), sourceRevision: analysis.sourceRevision };
        state.value.reviews[clip.id] ??= { ...defaultReview(clip), spokenCopy: spokenCopy.slice(0, 2000) };
        return clip;
      });
      state.value.materials.push(...additions.filter((c) => !state.value.materials.some((old) => old.id === c.id)));
      emit("save");
    }

    status.value = transcriptWarning || `已新增 ${sources.length} 个视频的片段`;
  });
}

function approve(clip: ProductClip) {
  const current = review(clip);
  if (!ready({ ...clip, ...current, status: "approved" })) return;
  current.status = "approved";
  if (returnPlan.value) go(2);
  emit("save");
}

function confirmBatch() {
  if (candidateError.value) return;
  const batch: ProductBatch = {
    id: crypto.randomUUID(),
    productId: state.value.productId.trim(),
    createdAt: Date.now(),
    execution: "canvas",
    clips: selected.value.map((clip) => ({ ...clip, tags: [...clip.tags] })),
  };
  if (state.value.batch) (state.value.history ??= []).unshift(state.value.batch);
  state.value.batch = batch;
  batchId.value = batch.id;
  go(3);
  emit("save");
  status.value = "已冻结生产批次";
}

async function renderBatch() {
  const batch = activeBatch.value;
  if (!batch || !props.directory) return;
  await work(async (signal) => {
    status.value = "正在生成商品混剪成片…";
    const output = await api("/api/mashup/runs/render", z.object({ path: z.string().startsWith("assets/"), mimeType: z.string() }), {
      method: "POST",
      signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        directory: props.directory,
        segments: batch.clips.map((clip) => ({
          text: clip.spokenCopy,
          videoPath: clip.sourcePath,
          videoRevision: clip.sourceRevision,
          videoRange: { startMs: clip.startMs, endMs: clip.endMs },
          audioPath: clip.sourcePath,
          audioRange: { startMs: clip.startMs, endMs: clip.endMs },
        })),
      }),
    });
    if (!batches.value.some((b) => b.id === batch.id)) throw new Error("生产批次已变化，请重试");
    batch.output = output;
    emit("save");
    status.value = "商品混剪成片已生成";
  });
}
</script>

<style scoped lang="scss">
.productWorkbench {
  font-size: 13px;
  line-height: 1.5;
  color: var(--el-text-color-primary);
  nav,
  .groups,
  .row {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    align-items: center;
  }
  nav {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 3px;
    padding: 4px;
    background: var(--el-fill-color-light);
    border-radius: 10px;
    margin-bottom: 10px;
  }
  nav button {
    padding: 7px 1px;
    border: 0;
    font-size: 12px;
    background: transparent;
  }
  button[aria-current="step"] {
    color: var(--el-color-primary);
    font-weight: 700;
    background: var(--el-bg-color);
    box-shadow: var(--el-box-shadow-lighter);
  }
  .body {
    max-height: min(610px, 65vh);
    overflow: auto;
    overscroll-behavior: contain;
    padding: 2px 5px 4px 1px;
  }
  fieldset,
  .segment {
    display: grid;
    gap: 10px;
    grid-template-columns: minmax(0, 1fr);
    min-width: 0;
    margin: 0;
    padding: 0;
    border: none;
    overflow-wrap: anywhere;
  }
  .segment {
    background: var(--el-fill-color-light);
    padding: 10px;
    border-radius: 8px;
    gap: 5px;
  }
  h3 {
    font-size: 15px;
    margin: 0;
  }
  p {
    margin: 0;
    color: var(--el-text-color-secondary);
  }
  .warn {
    color: var(--el-color-warning-dark-2);
  }
  [role="alert"] {
    color: var(--el-color-danger);
  }
  [role="status"],
  [role="alert"] {
    margin-bottom: 7px;
  }
  .groups {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .groups button {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 5px;
    text-align: left;
  }
  .groups b {
    color: var(--el-color-primary);
  }
  video {
    width: 100%;
    max-height: 170px;
    background: #151515;
    border-radius: 7px;
  }
  input:not([type="checkbox"]),
  textarea,
  select {
    box-sizing: border-box;
    width: 100%;
    min-width: 0;
    font: inherit;
    color: inherit;
    background: var(--el-bg-color);
    border: 1px solid var(--el-border-color);
    border-radius: 6px;
    padding: 6px;
  }
  textarea {
    min-height: 74px;
    resize: vertical;
  }
  button {
    font: inherit;
    cursor: pointer;
    background: var(--el-bg-color);
    border: 1px solid var(--el-border-color);
    border-radius: 6px;
    padding: 6px 9px;
    color: inherit;
  }
  button.primary {
    color: #fff;
    background: var(--el-color-primary);
    border-color: var(--el-color-primary);
    font-weight: 600;
  }
  button:disabled {
    opacity: 0.55;
    cursor: not-allowed;
  }
  button:not(:disabled):hover {
    border-color: var(--el-color-primary);
  }
  a {
    color: var(--el-color-primary);
  }
}
</style>
