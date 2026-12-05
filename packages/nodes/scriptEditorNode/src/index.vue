<template>
  <nodeSkeleton v-bind="nodeProps" class="scriptEditorNode">
    <div class="scriptEditor nodrag nopan nowheel" @pointerdown.stop @dblclick.stop @keydown.stop>
      <section class="sourceSection">
        <label :for="id + '-paste'">手工贴稿</label>
        <textarea :id="id + '-paste'" v-model="pastedText" :disabled="busy" maxlength="20000" rows="4" />
        <div class="actions">
          <button type="button" :disabled="busy || !pastedText.trim()" @click="startPasted">使用贴稿</button>
          <button type="button" :disabled="busy || !connectedText.trim()" @click="startConnectedText">使用连接文本</button>
          <button type="button" :disabled="busy || !videoSource" @click="transcribeVideo">转写连接视频</button>
        </div>
        <small>稿件最多 20000 字、100 段，单段最多 2000 字。视频转写上限 100 MB。</small>
      </section>

      <p v-if="sourceMismatch" role="alert">连接的视频来源已变化，请重新转写后继续编辑。旧稿仍保存在画布数据中，但不会用于当前来源。</p>
      <template v-if="document && !sourceMismatch">
        <section class="modelSection">
          <select v-model="model" :disabled="busy" aria-label="文案 AI 模型" @focus="loadModels">
            <option value="">选择 AI 模型</option>
            <option v-for="choice in models" :key="getNodeModelKey(choice)" :value="getNodeModelKey(choice)">{{ choice.label }}</option>
          </select>
          <button type="button" :disabled="busy || !selectedModel" @click="suggestStructure">AI 建议分段角色</button>
          <button type="button" :disabled="busy" @click="addSegment">增加段落</button>
          <button type="button" :disabled="busy" @click="save">保存画布</button>
        </section>

        <details open>
          <summary>原稿对照</summary>
          <pre>{{ document.originalText }}</pre>
        </details>

        <ol class="segments">
          <li v-for="(segment, index) in document.segments" :key="segment.id" :data-segmentId="segment.id">
            <div class="segmentHeader">
              <select :value="segment.role" :disabled="busy" aria-label="段落角色" @change="changeRole(segment.id, $event)">
                <option v-for="role in roleOptions" :key="role.value" :value="role.value">{{ role.label }}</option>
              </select>
              <button type="button" :disabled="busy || index === 0" aria-label="上移段落" @click="moveScriptSegment(document!, segment.id, 'up')">↑</button>
              <button type="button" :disabled="busy || index === document.segments.length - 1" aria-label="下移段落" @click="moveScriptSegment(document!, segment.id, 'down')">↓</button>
              <button type="button" :disabled="busy" aria-label="删除段落" @click="removeSegment(segment.id)">删除</button>
            </div>
            <textarea :value="segment.text" :disabled="busy" maxlength="2000" rows="3" @input="changeText(segment.id, $event)" />
            <div v-if="segment.role === 'pain'" class="suggestionArea">
              <button type="button" :disabled="busy || !selectedModel || !segment.text.trim()" @click="suggestPain(segment.id)">AI 痛点建议</button>
              <template v-if="segment.aiSuggestion">
                <p>{{ segment.aiSuggestion.text }}</p>
                <button type="button" :disabled="busy" @click="acceptSuggestion(segment.id)">采纳建议</button>
              </template>
            </div>
          </li>
        </ol>
      </template>

      <p v-if="status" role="status">{{ status }}</p>
      <p v-if="errorMessage" role="alert">{{ errorMessage }}</p>
    </div>
  </nodeSkeleton>
</template>

<script setup lang="ts">
import { computed, onMounted, onScopeDispose, ref, shallowRef, watch } from "vue";
import { IconFileText } from "@tabler/icons-vue";
import {
  getNodeModelIdentity,
  getNodeModelKey,
  nodeSkeleton,
  preferredCreativeTextModel,
  useNode,
  useNodeInputs,
  useNodeModelSelection,
  type NodeAiModel,
  type NodeHandle,
  type NodeMediaValue,
} from "@toonflow/nodes-scaffold/runtime";
import { useNodePersistence } from "@toonflow/nodes-scaffold/nodeDocument";
import { processVideo } from "@toonflow/node-shared/videoProcessing";
import { getContentRevision } from "@toonflow/node-shared/contentRevision";
import {
  acceptScriptSuggestion,
  applySuggestedSegments,
  createScriptDocument,
  moveScriptSegment,
  parseScriptDocument,
  parseSuggestedSegments,
  scriptRoles,
  updateScriptSegment,
  type ScriptDocument,
  type ScriptRole,
  type ScriptSource,
} from "./scriptDocument";

defineOptions({
  inheritAttrs: false,
  icon: IconFileText,
  handles: [
    { id: "video", type: "target", dataType: "VIDEO", label: "参考视频" },
    { id: "text", type: "target", dataType: "STRING", label: "已有稿件" },
    { id: "script", type: "source", dataType: "STRING", label: "编辑稿" },
  ] satisfies NodeHandle[],
});

const roleOptions: { value: ScriptRole; label: string }[] = [
  { value: "hook", label: "钩子" },
  { value: "pain", label: "痛点" },
  { value: "product", label: "产品" },
  { value: "evidence", label: "证据" },
  { value: "cta", label: "行动号召" },
];
const { id, node, nodeProps, outputs, ai, asr, files, ffmpeg: loadFfmpeg } = useNode({ label: "文案编辑", outputs: { script: { dataType: "STRING", value: "" } }, onModelsChanged: () => loadModels() });
const nodeData = node.data as typeof node.data & { scriptEditor?: unknown; scriptEditorModel?: unknown };
const document = shallowRef<ScriptDocument>();
let savedDocumentError = "";
try { if (nodeData.scriptEditor) document.value = parseScriptDocument(nodeData.scriptEditor); }
catch (error) { savedDocumentError = error instanceof Error ? error.message : "保存的文案无法读取"; }
const pastedText = ref("");
const model = computed({
  get: () => typeof nodeData.scriptEditorModel === "string" ? nodeData.scriptEditorModel : "",
  set: value => { nodeData.scriptEditorModel = value; },
});
const models = ref<NodeAiModel[]>([]);
const selectedModel = useNodeModelSelection(models, model);
const loadingModels = ref(false);
const controller = shallowRef<AbortController>();
const validatedVideoRevision = ref("");
let sourceValidation = 0;
const status = ref("");
const errorMessage = ref(savedDocumentError);
const inputs = useNodeInputs();
const getPersistence = useNodePersistence();
const busy = computed(() => !!controller.value || loadingModels.value);
const connectedText = computed(() => inputs.getTargetValues(id, "text").flatMap(input => input.dataType === "STRING" && typeof input.value === "string" ? [input.value] : []).join("\n\n"));
const videoSource = computed<NodeMediaValue | undefined>(() => {
  const input = inputs.getTargetValues(id, "video")[0];
  return input?.dataType === "VIDEO" && input.value && typeof input.value === "object" ? input.value as NodeMediaValue : undefined;
});
const sourceMismatch = computed(() => document.value?.source.kind === "video"
  && (document.value.source.path !== videoSource.value?.url || document.value.source.revision !== validatedVideoRevision.value));

watch([document, sourceMismatch], ([value, mismatch]) => {
  if (value || !savedDocumentError) nodeData.scriptEditor = value;
  outputs.value.script.value = !mismatch && value ? value.segments.map(segment => segment.text).join("\n\n") : "";
}, { deep: true, immediate: true });
watch(() => [videoSource.value?.url, videoSource.value?.revision], () => {
  controller.value?.abort();
  void validateVideoSource();
}, { flush: "sync", immediate: true });
const validateOnFocus = () => { void validateVideoSource(); };
onMounted(() => window.addEventListener("focus", validateOnFocus));
onScopeDispose(() => {
  controller.value?.abort();
  sourceValidation++;
  window.removeEventListener("focus", validateOnFocus);
});

async function validateVideoSource() {
  const source = videoSource.value;
  const request = ++sourceValidation;
  validatedVideoRevision.value = "";
  if (!source || document.value?.source.kind !== "video") return;
  try {
    const revision = await getContentRevision(await files.getWorkspaceFiles().read(source.url));
    if (request === sourceValidation && videoSource.value?.url === source.url && videoSource.value?.revision === source.revision) {
      validatedVideoRevision.value = revision;
    }
  } catch (error) {
    if (request === sourceValidation) showError(error);
  }
}

async function loadModels() {
  if (loadingModels.value) return;
  loadingModels.value = true;
  try {
    models.value = await ai.getModels();
    if (!model.value) {
      const choice = preferredCreativeTextModel(models.value);
      if (choice) model.value = getNodeModelKey(choice);
    }
  } catch (error) { showError(error); }
  finally { loadingModels.value = false; }
}

function showError(error: unknown) {
  if (!(error instanceof Error) || error.name !== "AbortError") errorMessage.value = error instanceof Error ? error.message : String(error);
}

async function confirmReplacement() {
  if (!document.value?.originalText && !document.value?.segments.length) return true;
  return window.confirm("新来源会替换当前原稿和改稿。确认继续？");
}

async function startSource(source: ScriptSource, text: string) {
  if (!await confirmReplacement()) return;
  document.value = createScriptDocument(source, text);
  errorMessage.value = "";
}

function startPasted() { void startSource({ kind: "pasted" }, pastedText.value); }
function startConnectedText() { void startSource({ kind: "pasted" }, connectedText.value); }

async function transcribeVideo() {
  const source = videoSource.value;
  if (!source || !await confirmReplacement()) return;
  await runBound("正在读取视频并转写", async signal => {
    const bytes = await files.getWorkspaceFiles().read(source.url, signal);
    if (!bytes.byteLength || bytes.byteLength > 100 * 1024 * 1024) throw new Error("视频不能为空且不能超过 100 MB");
    const revision = await getContentRevision(bytes);
    if (source.revision && source.revision !== revision) throw new Error("视频内容已变化，请重试");
    const audioPath = `assets/scriptEditor${id.replace(/[^a-z\d]/gi, "")}Audio${revision.slice(0, 16)}.m4a`;
    const ffmpeg = await loadFfmpeg(signal);
    await processVideo(ffmpeg, source.url, { action: "extractAudio", audioPath }, signal);
    const latestRevision = await getContentRevision(await files.getWorkspaceFiles().read(source.url, signal));
    if (latestRevision !== revision) throw new Error("视频内容已变化，请重试");
    const text = (await asr.transcribe(audioPath, { lang: "zh-CN", signal })).trim();
    if (!text) throw new Error("视频中未识别到口播文案，可改用手工贴稿");
    return () => {
      validatedVideoRevision.value = revision;
      document.value = createScriptDocument({ kind: "video", path: source.url, revision }, text);
    };
  });
}

async function runBound(label: string, action: (signal: AbortSignal) => Promise<() => void>) {
  if (controller.value) return;
  const persistence = getPersistence?.();
  if (!persistence) return showError(new Error("请先打开一个已保存的工作区画布"));
  const binding = { directory: persistence.directory, canvasPath: persistence.canvasPath, video: videoSource.value?.url, revision: videoSource.value?.revision };
  const current = new AbortController();
  controller.value = current;
  status.value = label;
  errorMessage.value = "";
  try {
    const apply = await action(current.signal);
    current.signal.throwIfAborted();
    const latest = getPersistence?.();
    if (!latest || latest.directory !== binding.directory || latest.canvasPath !== binding.canvasPath
      || videoSource.value?.url !== binding.video || videoSource.value?.revision !== binding.revision) throw new Error("来源、画布或工作区已变化，请重试");
    apply();
  } catch (error) { showError(error); }
  finally { if (controller.value === current) controller.value = undefined; status.value = ""; }
}

async function suggestStructure() {
  const choice = selectedModel.value;
  const current = document.value;
  if (!choice || !current) return;
  if (current.segments.length && !window.confirm("AI 分段会替换当前编辑段落并生成新的段落 ID，原稿保持不变。确认继续？")) return;
  const source = JSON.stringify(current.source);
  await runBound("正在建议分段角色", async signal => {
    const response = await ai.generate({
      ...getNodeModelIdentity(choice), signal,
      systemPrompt: "你是中文广告文案编辑。只输出 JSON 数组。每项严格且仅含 role 和 text；role 只能是 hook、pain、product、evidence、cta。角色允许重复或缺项，不增加原稿没有的事实。最多100段，单段最多2000字。",
      prompt: `对以下原稿分段并建议角色：\n${current.originalText}`,
    });
    const suggested = parseSuggestedSegments(response.text);
    return () => {
      if (document.value !== current || JSON.stringify(current.source) !== source) throw new Error("当前稿已变化，请重新建议");
      applySuggestedSegments(current, suggested);
    };
  });
}

async function suggestPain(id: string) {
  const choice = selectedModel.value;
  const current = document.value;
  const segment = current?.segments.find(item => item.id === id);
  if (!choice || !current || !segment || segment.role !== "pain") return;
  const revision = segment.revision;
  await runBound("正在改写痛点段", async signal => {
    const response = await ai.generate({
      ...getNodeModelIdentity(choice), signal,
      systemPrompt: "只改写用户提供的这一段中文痛点文案，不添加事实，不输出解释、标题或 Markdown，最多2000字。",
      prompt: segment.text,
    });
    const suggestion = response.text.trim();
    if (!suggestion || suggestion.length > 2000) throw new Error("AI 痛点建议格式无效");
    return () => {
      const target = document.value?.segments.find(item => item.id === id);
      if (!target || target.revision !== revision || target.role !== "pain") throw new Error("目标段落已变化，请重新生成建议");
      target.aiSuggestion = { text: suggestion, segmentRevision: revision };
    };
  });
}

function changeText(id: string, event: Event) { if (document.value) updateScriptSegment(document.value, id, { text: (event.target as HTMLTextAreaElement).value }); }
function changeRole(id: string, event: Event) { if (document.value) updateScriptSegment(document.value, id, { role: (event.target as HTMLSelectElement).value as ScriptRole }); }
function acceptSuggestion(id: string) { if (document.value) try { acceptScriptSuggestion(document.value, id); } catch (error) { showError(error); } }
function removeSegment(id: string) { if (document.value) document.value.segments = document.value.segments.filter(segment => segment.id !== id); }
function addSegment() {
  if (!document.value || document.value.segments.length >= 100) return showError(new Error("稿件最多 100 段"));
  document.value.segments.push({ id: crypto.randomUUID(), role: scriptRoles[Math.min(document.value.segments.length, scriptRoles.length - 1)], text: "", revision: 0 });
}
async function save() {
  try {
    const persistence = getPersistence?.();
    if (!persistence) throw new Error("请先打开一个已保存的工作区画布");
    await persistence.save();
    status.value = "画布已保存";
  } catch (error) { showError(error); }
}

onMounted(loadModels);
</script>

<style scoped lang="scss">
.scriptEditorNode { width: 440px; }
.scriptEditor {
  display: grid;
  gap: 12px;
  padding: 14px;
  font-size: 13px;
  section, .modelSection, .segmentHeader, .actions { display: flex; gap: 6px; flex-wrap: wrap; }
  .sourceSection { display: grid; }
  label, summary { font-weight: 600; }
  textarea { width: 100%; box-sizing: border-box; resize: vertical; color: inherit; background: var(--el-fill-color-blank); border: 1px solid var(--el-border-color); border-radius: 5px; }
  button, select { padding: 5px 8px; color: inherit; background: var(--el-fill-color-blank); border: 1px solid var(--el-border-color); border-radius: 5px; }
  button:disabled { opacity: 0.5; }
  pre { max-height: 160px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; }
  .segments { display: grid; gap: 10px; margin: 0; padding: 0; list-style: none; }
  .segments li { display: grid; gap: 6px; padding: 8px; border: 1px solid var(--el-border-color); border-radius: 7px; }
  .suggestionArea { display: grid; gap: 5px; }
  .suggestionArea p, [role="status"], [role="alert"] { margin: 0; }
  [role="alert"] { color: var(--el-color-danger); }
  small { color: var(--el-text-color-secondary); }
}
</style>
