<template>
  <nodeSkeleton v-bind="nodeProps" class="scriptEditorNode" resizeHorizontally>
    <div class="scriptEditor nodrag nopan nowheel" @pointerdown.stop @dblclick.stop @keydown.stop>
      <section class="sourceSection">
        <label :for="id + '-paste'">手工贴稿</label>
        <textarea :id="id + '-paste'" v-model="pastedText" :disabled="busy" maxlength="20000" rows="4" />
        <div class="actions">
          <button type="button" :disabled="busy || !pastedText.trim()" @click="startPasted">使用贴稿</button>
          <button type="button" :disabled="busy || !connectedText.trim()" @click="startConnectedText">使用连接文本</button>
          <button type="button" :disabled="busy || !videoSource" @click="transcribeVideo">转写连接视频</button>
          <button v-if="transcribing" type="button" @click="controller?.abort()">取消转写</button>
        </div>
        <label v-if="videoSource">
          <input v-model="identifySpeakers" type="checkbox" :disabled="busy" />
          识别说话人（OpenRouter / ElevenLabs 云端处理音频，团队账号按模型配置计费）
        </label>
        <small>稿件最多 20000 字、100 段，单段最多 2000 字。服务器转写最长 5 分钟。</small>
        <p v-if="transcribing" role="status">{{ status }}</p>
        <p v-if="errorMessage" role="alert">{{ errorMessage }}</p>
      </section>

      <p v-if="sourceMismatch && validatingVideoSource" role="status">正在核对原视频…</p>
      <p v-else-if="sourceMismatch && videoValidationFailed" role="alert">暂时无法核对原视频。稿件仍保存在画布中。</p>
      <p v-else-if="sourceMismatch" role="alert">连接的视频来源已变化，请重新转写后继续编辑。旧稿仍保存在画布数据中，但不会用于当前来源。</p>
      <template v-if="document && !sourceMismatch">
        <details open>
          <summary>原稿对照</summary>
          <pre>{{ document.originalText }}</pre>
          <small v-if="transcribedSpeakerCount">识别出 {{ transcribedSpeakerCount }} 位说话人</small>
        </details>

        <div v-if="!hasSegmentGraph" class="rawDraft">
          <label :for="id + '-draft'">未分段文案</label>
          <textarea :id="id + '-draft'" v-model="rawDraft" aria-label="未分段文案" :disabled="busy" maxlength="20000" rows="4" />
        </div>

        <section class="modelSection" aria-label="文案分析">
          <select v-model="model" :disabled="busy" aria-label="文案 AI 模型" @focus="loadModels">
            <option value="">选择 AI 模型</option>
            <option v-for="choice in models" :key="getNodeModelKey(choice)" :value="getNodeModelKey(choice)">{{ choice.label }}</option>
          </select>
          <button type="button" :disabled="busy || !selectedModel || !draftText.trim()" @click="suggestStructure">分析文案</button>
          <button v-if="hasSegmentGraph" type="button" :disabled="busy" @click="addSegment">增加段落</button>
          <button v-else type="button" :disabled="busy || !rawDraft.trim()" @click="migrateSegments">
            {{ document.segments.length && legacyDraft ? "将已有段落拆成节点" : "按换行拆分" }}
          </button>
          <button type="button" :disabled="busy" @click="save">保存画布</button>
          <small v-if="!loadingModels && !models.length">暂无可用的文案 AI 模型。可以先改稿，配置模型后再分析。</small>
        </section>

        <section v-if="structure" class="structurePreview" aria-label="文案分析结果">
          <button type="button" :disabled="busy" @click="applyStructure">应用分段</button>
          <ol class="structureCards">
            <li v-for="(segment, index) in structure" :key="index">
              <article class="analysisCard">
                <h3>{{ structureTitles[index] }}</h3>
                <p>{{ segment.text }}</p>
              </article>
            </li>
          </ol>
        </section>

        <details v-if="hasSegmentGraph" class="segmentOrder">
          <summary>段落顺序（{{ orderedCards.length }} 段）</summary>
          <ol>
            <li v-for="(card, index) in orderedCards" :key="card.node.id">
              <span>{{ segmentTitles[index] }}{{ card.value.speaker ? ' · ' + card.value.speaker : '' }}</span>
              <button type="button" :disabled="busy || index === 0" aria-label="上移段落" @click="moveSegment(index, -1)">↑</button>
              <button type="button" :disabled="busy || index === orderedCards.length - 1" aria-label="下移段落" @click="moveSegment(index, 1)">↓</button>
            </li>
          </ol>
        </details>
      </template>

      <p v-if="status && !transcribing" role="status">{{ status }}</p>
    </div>
  </nodeSkeleton>
</template>

<script setup lang="ts">
import { computed, inject, nextTick, onMounted, onScopeDispose, ref, shallowRef, watch } from "vue";
import { useVueFlow, type Edge, type GraphNode, type Node } from "@vue-flow/core";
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
  type ScriptDraftValue,
  type ScriptSegmentValue,
} from "@toonflow/nodes-scaffold/runtime";
import { useNodePersistence } from "@toonflow/nodes-scaffold/nodeDocument";
import { isBrowserAudioAsrSupported } from "@toonflow/nodes-scaffold/nodeAsr";
import { getContentRevision } from "@toonflow/node-shared/contentRevision";
import { scriptVideoInput, useScriptExtractors } from "@toonflow/node-shared/scriptExtraction";
import { scriptSegmentTitles } from "@toonflow/node-shared/scriptSegments";
import { transcribeOnServer, type ScriptTranscript } from "./scriptTranscription";
import {
  createScriptDocument, parseScriptDocument, parseSuggestedSegments, scriptRoles, type ScriptDocument, type ScriptRole, type ScriptSegment, type ScriptSource,
} from "./scriptDocument";
import {
  reconcileScriptSegments, scriptDraftRevision, scriptMashupNodeType, scriptSegmentNodeType, scriptVoiceNodeType,
} from "./scriptGraph";

defineOptions({
  inheritAttrs: false,
  icon: IconFileText,
  handles: [
    { id: scriptVideoInput, type: "target", dataType: "VIDEO", label: "参考视频" },
    { id: "text", type: "target", dataType: "STRING", label: "已有稿件" },
    { id: "segments", type: "target", dataType: "SCRIPT_SEGMENT", label: "各段文案" },
    { id: "draft", type: "source", dataType: "SCRIPT_DRAFT", label: "有序文案" },
    { id: "materials", type: "target", dataType: "VIDEO", label: "混剪素材" },
    { id: "result", type: "source", dataType: "VIDEO", label: "混剪成片" },
    { id: "script", type: "source", dataType: "STRING", label: "编辑稿" },
  ] satisfies NodeHandle[],
});

const { id, node, nodeProps, outputs, ai, asr, files } = useNode<{
  script: { dataType: "STRING"; value: string };
  draft?: { dataType: "SCRIPT_DRAFT"; value: ScriptDraftValue };
  result?: { dataType: "VIDEO"; value: NodeMediaValue };
}>({ label: "文案编辑", outputs: { script: { dataType: "STRING", value: "" } }, onModelsChanged: () => loadModels() });
type ScriptEditorData = {
  scriptEditor?: unknown; scriptEditorModel?: unknown; scriptRawDraft?: unknown; scriptGraphSplit?: boolean; scriptIdentifySpeakers?: boolean;
  scriptMaterialAssignments?: unknown; scriptMashupCaptions?: unknown; scriptPlannedShots?: unknown; scriptMashupBatches?: unknown;
};
type SegmentNodeData = { scriptSegment?: unknown; scriptSegmentOrder?: unknown; scriptEditorModel?: unknown; scriptGeneratedSegment?: boolean };
const nodeData = node.data as typeof node.data & ScriptEditorData;
const { addNodes, addEdges, findNode, fitView, getEdges, getNodes, removeEdges, removeNodes } = useVueFlow();
const batchHistory = inject<(action: () => Promise<void>) => Promise<void>>("batchCanvasHistory", action => action());
const document = ref<ScriptDocument>();
let savedDocumentError = "";
try { if (nodeData.scriptEditor) document.value = parseScriptDocument(nodeData.scriptEditor); }
catch (error) { savedDocumentError = error instanceof Error ? error.message : "保存的文案无法读取"; }
const pastedText = ref("");
const identifySpeakers = computed({
  get: () => nodeData.scriptIdentifySpeakers === true,
  set: value => { nodeData.scriptIdentifySpeakers = value; },
});
const model = computed({
  get: () => typeof nodeData.scriptEditorModel === "string" ? nodeData.scriptEditorModel : "",
  set: value => { nodeData.scriptEditorModel = value; },
});
const models = ref<NodeAiModel[]>([]);
const selectedModel = useNodeModelSelection(models, model);
const loadingModels = ref(false);
const controller = shallowRef<AbortController>();
const transcribing = ref(false);
const validatedVideoRevision = ref("");
const validatingVideoSource = ref(false);
const videoValidationFailed = ref(false);
let sourceValidation = 0;
const status = ref("");
const errorMessage = ref(savedDocumentError);
const inputs = useNodeInputs();
const getPersistence = useNodePersistence();
const hasSavedLegacy = !!document.value && nodeData.scriptGraphSplit !== true && typeof nodeData.scriptRawDraft !== "string";
const legacyDraft = ref(hasSavedLegacy);
const rawDraft = computed({
  get: () => typeof nodeData.scriptRawDraft === "string" ? nodeData.scriptRawDraft
    : (legacyDraft.value ? document.value?.segments.map(segment => segment.text).join("\n\n") : document.value?.originalText) ?? "",
  set: text => { nodeData.scriptRawDraft = text; },
});
type LinkedCard = { node: GraphNode; value: ScriptSegmentValue; order: number };
function segmentData(card: GraphNode): SegmentNodeData {
  return card.data;
}
const orderedCards = computed(() => {
  const values = inputs.getTargetValues(id, "segments");
  const cards = values.flatMap<LinkedCard>(input => {
    if (input.dataType !== "SCRIPT_SEGMENT" || !input.value) return [];
    const card = findNode(input.source);
    if (!card || card.type !== scriptSegmentNodeType) return [];
    const order = segmentData(card).scriptSegmentOrder;
    return [{ node: card, value: input.value, order: typeof order === "number" ? order : Number.MAX_SAFE_INTEGER }];
  });
  return [...new Map(cards.map(card => [card.node.id, card])).values()].sort((left, right) => left.order - right.order);
});
const hasSegmentGraph = computed(() => nodeData.scriptGraphSplit === true || orderedCards.value.length > 0);
const draftText = computed(() => orderedCards.value.length
  ? orderedCards.value.map(card => card.value.text).join("\n\n") : rawDraft.value);
type SuggestedSegment = Pick<ScriptSegment, "text" | "speaker"> & { role: ScriptRole };
const structure = shallowRef<SuggestedSegment[]>();
const structureTitles = computed(() => scriptSegmentTitles(structure.value ?? []));
const segmentTitles = computed(() => scriptSegmentTitles(orderedCards.value.map(card => card.value)));
const cardRevision = computed(() => scriptDraftRevision(orderedCards.value.map(card => card.value)));
const transcribedSpeakerCount = computed(() => new Set(document.value?.segments.flatMap(segment => segment.speaker ? [segment.speaker] : [])).size);
watch([document, draftText, cardRevision], () => { structure.value = undefined; });
const changingGraph = ref(false);
const busy = computed(() => !!controller.value || loadingModels.value || changingGraph.value);
const connectedText = computed(() => inputs.getTargetValues(id, "text").flatMap(input => input.dataType === "STRING" && typeof input.value === "string" ? [input.value] : []).join("\n\n"));
const videoSource = computed<NodeMediaValue | undefined>(() => {
  const input = inputs.getTargetValues(id, scriptVideoInput)[0];
  return input?.dataType === "VIDEO" && input.value && typeof input.value === "object" ? input.value as NodeMediaValue : undefined;
});
const sourceMismatch = computed(() => document.value?.source.kind === "video"
  && (document.value.source.path !== videoSource.value?.url || document.value.source.revision !== validatedVideoRevision.value));
const voiceReferenceVideo = computed(() => {
  const source = videoSource.value;
  const revision = validatedVideoRevision.value || source?.revision;
  if (source && revision && /^[a-f0-9]{64}$/.test(revision)) return { path: source.url, revision };
});

watch([document, sourceMismatch, draftText], ([value, mismatch, text]) => {
  if (value || !savedDocumentError) nodeData.scriptEditor = value;
  outputs.value.script.value = !mismatch && value ? text : "";
}, { deep: true, immediate: true });
watch([orderedCards, sourceMismatch, voiceReferenceVideo], async ([cards, mismatch, referenceVideo], _previous, invalidate) => {
  let current = true;
  invalidate(() => { current = false; });
  outputs.value.draft = undefined;
  if (mismatch || !cards.length) return;
  const segments = cards.map(card => card.value);
  const key = JSON.stringify([scriptDraftRevision(segments), referenceVideo]);
  try {
    const revision = await getContentRevision(new TextEncoder().encode(key).buffer);
    if (current) outputs.value.draft = { dataType: "SCRIPT_DRAFT", value: { revision, segments, ...(referenceVideo ? { referenceVideo } : {}) } };
  } catch (error) { if (current) showError(error); }
}, { immediate: true, flush: "sync" });
watch([orderedCards, segmentTitles], ([cards, titles]) => {
  cards.forEach((card, index) => {
    if (card.node.data.label !== titles[index]) card.node.data.label = titles[index];
  });
}, { immediate: true });
watch([() => videoSource.value?.url, () => videoSource.value?.revision], () => {
  controller.value?.abort();
  validatedVideoRevision.value = "";
  void validateVideoSource();
}, { flush: "sync", immediate: true });
const validateOnFocus = () => { void validateVideoSource(); };
onMounted(() => window.addEventListener("focus", validateOnFocus));
const scriptExtractors = useScriptExtractors();
const extractScript = async (sourceId: string) => {
  if (savedDocumentError || controller.value) return;
  const input = inputs.getTargetValues(id, scriptVideoInput)[0];
  const source = videoSource.value;
  if (input?.source !== sourceId || input.sourceHandle !== "video" || !source) {
    showError(new Error("参考视频连接已变化，请重新提取文案"));
    return;
  }
  const draft = document.value;
  if (draft?.source.kind === "video" && draft.source.path === source.url) {
    const revision = await validateVideoSource();
    if (!revision || draft.source.revision === revision || document.value !== draft) return;
    const latestInput = inputs.getTargetValues(id, scriptVideoInput)[0];
    if (latestInput?.source !== sourceId || latestInput.sourceHandle !== "video") return;
  }
  await transcribeVideo();
};
scriptExtractors.set(node, extractScript);
onScopeDispose(() => {
  if (scriptExtractors.get(node) === extractScript) scriptExtractors.delete(node);
  controller.value?.abort();
  sourceValidation++;
  window.removeEventListener("focus", validateOnFocus);
});

async function validateVideoSource() {
  const source = videoSource.value;
  const request = ++sourceValidation;
  validatingVideoSource.value = false;
  videoValidationFailed.value = false;
  if (!source || document.value?.source.kind !== "video") return;
  validatingVideoSource.value = true;
  try {
    const workspace = files.getWorkspaceFiles();
    const revision = workspace.readRevision ? await workspace.readRevision(source.url) : await getContentRevision(await workspace.read(source.url));
    if (request === sourceValidation && videoSource.value?.url === source.url && videoSource.value?.revision === source.revision) {
      validatedVideoRevision.value = revision;
      return revision;
    }
  } catch (error) {
    if (request === sourceValidation) {
      validatedVideoRevision.value = "";
      videoValidationFailed.value = true;
      showError(error);
    }
  } finally {
    if (request === sourceValidation) validatingVideoSource.value = false;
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
  replaceSource(createScriptDocument(source, text, undefined, []));
  errorMessage.value = "";
}

function startPasted() { void startSource({ kind: "pasted" }, pastedText.value); }
function startConnectedText() { void startSource({ kind: "pasted" }, connectedText.value); }

async function transcribeVideo() {
  const source = videoSource.value;
  if (!source || !await confirmReplacement()) return;
  const identify = identifySpeakers.value;
  await runBound("正在连接服务器转写…", async (signal, directory) => {
    transcribing.value = true;
    try {
      const { text, revision, segments } = await getVideoTranscript(source, directory, identify, signal);
      if (!text) throw new Error("视频中未识别到口播文案，可改用手工贴稿");
      const parts = segments?.map(({ speaker, text, start, end }) => ({
        role: "unclassified" as const, text, speaker, sourceAudioRange: { start, end },
      })) ?? [];
      const next = createScriptDocument({ kind: "video", path: source.url, revision }, text, undefined, parts);
      return async () => {
        validatedVideoRevision.value = revision;
        replaceSource(next);
        if (next.segments.length) await writeSegmentGraph(next.segments);
      };
    } finally { transcribing.value = false; }
  });
}

async function getVideoTranscript(source: NodeMediaValue, directory: string, identify: boolean, signal: AbortSignal): Promise<ScriptTranscript> {
  const result = await transcribeOnServer({
    directory, path: source.url, revision: source.revision, ...(identify ? { identifySpeakers: true } : {}),
  }, signal, message => { status.value = message; }, () => !identify && isBrowserAudioAsrSupported());
  if (result && (!identify || result.segments?.length)) return result;
  if (identify) throw new Error("没有取得说话人分段，无法建立角色配音，请重新识别");
  status.value = "正在使用本机语音识别…";
  const bytes = await files.getWorkspaceFiles().read(source.url, signal);
  if (!bytes.byteLength || bytes.byteLength > 100 * 1024 * 1024) throw new Error("浏览器转写须使用不超过 100 MB 的视频");
  const revision = await getContentRevision(bytes);
  if (source.revision && source.revision !== revision) throw new Error("视频内容已变化，请重试");
  signal.throwIfAborted();
  validatedVideoRevision.value = revision;
  const text = (await asr.transcribe(new Blob([bytes], { type: source.mimeType }), { lang: "zh-CN", signal })).trim();
  if (await getContentRevision(await files.getWorkspaceFiles().read(source.url, signal)) !== revision) throw new Error("视频内容已变化，请重试");
  return { text, revision };
}

async function runBound(label: string, action: (signal: AbortSignal, directory: string) => Promise<() => void | Promise<void>>) {
  if (controller.value) return;
  const persistence = getPersistence?.();
  if (!persistence) return showError(new Error("请先打开一个已保存的工作区画布"));
  const binding = { directory: persistence.directory, canvasPath: persistence.canvasPath, video: videoSource.value?.url, revision: videoSource.value?.revision };
  const current = new AbortController();
  controller.value = current;
  status.value = label;
  errorMessage.value = "";
  try {
    const apply = await action(current.signal, binding.directory);
    current.signal.throwIfAborted();
    const latest = getPersistence?.();
    if (!latest || latest.directory !== binding.directory || latest.canvasPath !== binding.canvasPath
      || videoSource.value?.url !== binding.video || videoSource.value?.revision !== binding.revision) throw new Error("来源、画布或工作区已变化，请重试");
    await apply();
  } catch (error) { showError(error); }
  finally { if (controller.value === current) controller.value = undefined; status.value = ""; }
}

function analyzeSpeakerSegments(result: string, segments: ScriptSegmentValue[]): SuggestedSegment[] {
  let roles: unknown;
  try { roles = JSON.parse(result.trim().replace(/^```(?:json)?\s*|\s*```$/gi, "")); }
  catch { throw new Error("AI 未返回有效的段落分类"); }
  if (!Array.isArray(roles) || roles.length !== segments.length) throw new Error("AI 未返回同样数量的段落分类");
  return segments.map(({ text, speaker }, index) => {
    const role = scriptRoles.find(candidate => candidate === roles[index]);
    if (!role) throw new Error("AI 返回的段落分类无效");
    return { role, text, speaker };
  });
}

async function suggestStructure() {
  const choice = selectedModel.value;
  const current = document.value;
  const text = draftText.value;
  if (!choice || !current || !text.trim()) return;
  const revision = cardRevision.value;
  const segments = orderedCards.value.map(card => card.value);
  const preserveSpeakers = segments.some(segment => segment.speaker);
  await runBound("正在分析文案", async signal => {
    structure.value = undefined;
    const response = await ai.generate({
      ...getNodeModelIdentity(choice), signal,
      systemPrompt: preserveSpeakers
        ? "按输入顺序给每段中文广告文案标记表达作用。只返回等长的 JSON 字符串数组。每项必须是 hook、pain、product、evidence 或 cta。"
        : [
        "按表达作用拆解中文广告文案。每段是完整的表达片段，可以包含多句话。每个不同的痛点各拆成一段，按稿件实际内容确定段数。",
        "按原顺序覆盖整份文案。每段逐字摘录原文和标点，不改写、概括、增删、重复或调整顺序。",
        "只输出 JSON 数组。每项严格且仅含 role 和 text。role 只能是 hook（钩子）、pain（痛点）、product（产品）、evidence（证据）、cta（行动号召）。角色允许重复或缺项。最多100段，单段最多2000字。",
      ].join("\n"),
      prompt: preserveSpeakers ? JSON.stringify(segments.map(segment => segment.text)) : `对以下当前文案分段并建议角色：\n${text}`,
    });
    const suggested = preserveSpeakers ? analyzeSpeakerSegments(response.text, segments) : parseSuggestedSegments(response.text, text);
    return () => {
      if (document.value !== current || draftText.value !== text || cardRevision.value !== revision) throw new Error("当前稿已变化，请重新分析");
      structure.value = suggested;
    };
  });
}

function connectedCards() {
  return getEdges.value.filter(edge => edge.target === id && edge.targetHandle === "segments" && edge.sourceHandle === "segment")
    .filter(edge => findNode(edge.source)?.type === scriptSegmentNodeType);
}

function removeCardConnections(sources: Set<string>) {
  const edges = connectedCards().filter(edge => sources.has(edge.source));
  removeEdges(edges);
  for (const cardId of sources) {
    const card = findNode(cardId);
    if (card && segmentData(card).scriptGeneratedSegment
      && !getEdges.value.some(edge => edge.source === cardId || edge.target === cardId)) {
      removeNodes(cardId, false, false);
    }
  }
}

function replaceSource(next: ScriptDocument) {
  removeCardConnections(new Set(connectedCards().map(edge => edge.source)));
  document.value = next;
  nodeData.scriptRawDraft = next.originalText;
  nodeData.scriptGraphSplit = false;
  legacyDraft.value = false;
}

function edge(source: string, sourceHandle: string, target: string, targetHandle: string): Edge {
  return { id: crypto.randomUUID(), source, sourceHandle, target, targetHandle };
}

function setLinkedStages(x: number, y: number) {
  const stages = [scriptVoiceNodeType, scriptMashupNodeType];
  const linked = stages.map(type => getEdges.value.find(item => item.source === id && item.sourceHandle === "draft"
    && item.targetHandle === "draft" && findNode(item.target)?.type === type)?.target);
  const voice = linked[0] ?? crypto.randomUUID();
  const mashup = linked[1] ?? crypto.randomUUID();
  const legacy = getEdges.value.filter(item => item.target === id && item.targetHandle === "materials"
    || item.source === id && item.sourceHandle === "result");
  if (!linked[0]) addNodes({ id: voice, type: scriptVoiceNodeType, position: { x, y }, data: { label: "文案配音" } });
  if (!linked[1]) addNodes({
    id: mashup, type: scriptMashupNodeType, position: { x: x + 500, y }, data: {
      label: "产品混剪",
      scriptEditorModel: nodeData.scriptEditorModel,
      scriptMaterialAssignments: nodeData.scriptMaterialAssignments,
      scriptMashupCaptions: nodeData.scriptMashupCaptions,
      scriptPlannedShots: nodeData.scriptPlannedShots,
      scriptMashupBatches: nodeData.scriptMashupBatches,
      ...(outputs.value.result ? { outputs: { result: outputs.value.result } } : {}),
    },
  });
  const newEdges: Edge[] = [];
  if (!linked[0]) newEdges.push(edge(id, "draft", voice, "draft"));
  if (!linked[1]) newEdges.push(edge(id, "draft", mashup, "draft"));
  if (!getEdges.value.some(item => item.source === voice && item.sourceHandle === "dubbing"
    && item.target === mashup && item.targetHandle === "dubbing")) newEdges.push(edge(voice, "dubbing", mashup, "dubbing"));
  for (const item of legacy) {
    newEdges.push(item.target === id
      ? { ...item, target: mashup }
      : { ...item, source: mashup });
  }
  removeEdges(legacy);
  addEdges(newEdges);
  return [voice, mashup];
}

async function writeSegmentGraph(segments: readonly ScriptSegment[]) {
  if (changingGraph.value) return false;
  if (!segments.length || segments.length > 100) {
    showError(new Error("稿件须有 1 到 100 段"));
    return false;
  }
  const context = getPersistence?.();
  if (!context) {
    showError(new Error("请先打开一个已保存的工作区画布"));
    return false;
  }
  changingGraph.value = true;
  const focus: string[] = [];
  try {
    await batchHistory(async () => {
      const titles = scriptSegmentTitles(segments);
      const existing = new Map(orderedCards.value.map(card => [card.value.id, card.node]));
      const { x, y } = node.computedPosition;
      const baseX = x + (node.dimensions.width || 440) + 80;
      const used = new Set<string>();
      const created: Node[] = [];
      const edges: Edge[] = [];
      function freeY(columnX: number, top: number, width: number, height: number) {
        const occupied = [...getNodes.value].sort((a, b) => a.computedPosition.y - b.computedPosition.y);
        for (const item of occupied) {
          const { x, y } = item.computedPosition;
          if (x < columnX + width && x + (item.dimensions.width || 340) > columnX
            && y < top + height && y + (item.dimensions.height || 230) > top) {
            top = y + (item.dimensions.height || 230) + 40;
          }
        }
        return top;
      }
      let segmentY = y;
      segments.forEach((segment, index) => {
        const previous = existing.get(segment.id);
        const nodeId = previous?.id ?? crypto.randomUUID();
        used.add(nodeId);
        focus.push(nodeId);
        const data = { label: titles[index], scriptSegment: segment, scriptSegmentOrder: index, scriptEditorModel: model.value };
        if (previous) Object.assign(previous.data, data);
        else {
          segmentY = freeY(baseX, segmentY, 340, 170);
          created.push({ id: nodeId, type: scriptSegmentNodeType, position: { x: baseX, y: segmentY }, data: { ...data, scriptGeneratedSegment: true } });
          segmentY += 170;
          edges.push(edge(nodeId, "segment", id, "segments"));
        }
      });
      addNodes(created);
      addEdges(edges);
      removeCardConnections(new Set(connectedCards().map(item => item.source).filter(source => !used.has(source))));
      const stageX = Math.max(baseX + 420, ...focus.map(cardId => {
        const card = findNode(cardId);
        return (card?.computedPosition.x ?? baseX) + (card?.dimensions.width || 340) + 80;
      }));
      focus.push(...setLinkedStages(stageX, freeY(stageX, y, 940, 320)));
      nodeData.scriptGraphSplit = true;
      legacyDraft.value = false;
      structure.value = undefined;
      await nextTick();
      await context.save();
    });
    await fitView({ nodes: [id, ...focus], padding: 0.12, maxZoom: 1 });
    return true;
  } catch (error) {
    showError(error);
    return false;
  } finally { changingGraph.value = false; }
}

async function applyStructure() {
  const suggested = structure.value;
  if (!document.value || !suggested || hasSegmentGraph.value
    && !window.confirm("重新应用会更新画布段落，原稿保持不变。确认继续？")) return;
  const previous = hasSegmentGraph.value ? orderedCards.value.map(card => card.value) : document.value.segments;
  await writeSegmentGraph(reconcileScriptSegments(previous, suggested));
}

function migrateSegments() {
  const current = document.value;
  if (!current) return;
  try {
    void writeSegmentGraph(current.segments.some(segment => segment.speaker) && rawDraft.value === current.originalText
      ? current.segments
      : typeof nodeData.scriptRawDraft === "string" ? createScriptDocument(current.source, rawDraft.value).segments : current.segments);
  } catch (error) { showError(error); }
}

function addSegment() {
  const before = orderedCards.value.map(card => card.value);
  void writeSegmentGraph([...before, { id: crypto.randomUUID(), role: "unclassified", text: "", revision: 0 }]);
}

async function moveSegment(index: number, direction: -1 | 1) {
  const cards = [...orderedCards.value];
  const other = cards[index + direction];
  const card = cards[index];
  if (!card || !other || changingGraph.value) return;
  await batchHistory(async () => {
    segmentData(other.node).scriptSegmentOrder = index;
    segmentData(card.node).scriptSegmentOrder = index + direction;
    await nextTick();
    await save();
  });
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
  grid-template-columns: minmax(0, 1fr);
  gap: 12px;
  padding: 14px;
  font-size: 13px;
  section, .modelSection, .segmentHeader, .actions { display: flex; gap: 6px; flex-wrap: wrap; }
  .sourceSection, .structurePreview, .rawDraft { display: grid; grid-template-columns: minmax(0, 1fr); }
  .structurePreview { gap: 10px; }
  label, summary { font-weight: 600; }
  textarea { width: 100%; box-sizing: border-box; resize: vertical; color: inherit; background: var(--el-fill-color-blank); border: 1px solid var(--el-border-color); border-radius: 5px; }
  button, select { padding: 5px 8px; color: inherit; background: var(--el-fill-color-blank); border: 1px solid var(--el-border-color); border-radius: 5px; }
  button:disabled { opacity: 0.5; }
  pre { max-height: 160px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; }
  .structureCards { display: grid; gap: 10px; margin: 0; padding: 0; list-style: none; }
  .analysisCard { display: grid; grid-template-columns: minmax(0, 1fr); gap: 6px; padding: 8px; border: 1px solid var(--el-border-color); border-radius: 7px; }
  .analysisCard {
    background: var(--el-fill-color-light);
    p { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
  }
  h3 { margin: 0; font-size: 13px; }
  .segmentOrder li { display: flex; align-items: center; gap: 5px; }
  .segmentOrder li span { flex: 1; }
  [role="status"], [role="alert"] { margin: 0; }
  [role="alert"] { color: var(--el-color-danger); }
  small { color: var(--el-text-color-secondary); }
}
</style>
