<template>
  <nodeSkeleton v-bind="nodeProps">
    <div class="skillContent nodrag nopan nowheel">
      <small v-if="workspaceSkill">{{ workspaceSkill.name }} · {{ workspaceSkill.canvasOutputKind === "auto" ? "AI 自动编排" : workspaceSkill.canvasOutputKind === "image" ? "直接出图" : `${workspaceSkill.outputTitles.length} 张文本卡` }}</small>
      <details v-if="workspaceSkill?.canvasOutputKind === 'auto' && !workspaceSkill.linkedInstructions">
        <summary>Skill 指令</summary>
        <el-input v-model="instructions" type="textarea" :rows="4" :disabled="running" :maxlength="16000" aria-label="Skill 指令" />
      </details>
      <template v-else-if="!workspaceSkill?.linkedInstructions">
        <label :for="id + '-instructions'">Skill 指令</label>
        <el-input :id="id + '-instructions'" v-model="instructions" type="textarea" :rows="3" :disabled="running" :maxlength="16000" />
        <label :for="id + '-input'">文本输入</label>
        <el-input :id="id + '-input'" v-model="input" type="textarea" :rows="2" :disabled="running" />
      </template>
      <small v-else-if="!skillInstructions.trim()">需要连接包含指令的 Skill 文本卡。</small>
      <small v-if="connected.length">已连接上游文本，运行时会一起传入。</small>

      <label :for="id + '-model'">模型</label>
      <el-select
        :id="id + '-model'"
        v-model="model"
        filterable
        :loading="loading"
        :disabled="running"
        placeholder="选择模型"
        noDataText="当前账号没有可用的文字模型"
        @visible-change="visible => visible && loadModels()">
        <el-option
          v-for="choice in models"
          :key="getNodeModelKey(choice)"
          :value="getNodeModelKey(choice)"
          :label="choice.label" />
      </el-select>
      <p v-if="modelError" class="errorMessage" role="alert">{{ modelError }}</p>
      <small v-else-if="!loading && !model && models.length">当前账号没有可设为默认的 GPT 模型，请手动选择。</small>
      <small v-else-if="!loading && !model && !models.length">当前账号没有可用的文字模型。</small>
      <small v-else-if="!loading && model && !selectedModel">已保存的模型不可用，请重新选择。</small>

      <el-button type="primary" :loading="running" :disabled="!canRun" @click="run">运行 Skill</el-button>
      <p v-if="errorMessage" class="errorMessage" role="alert">{{ errorMessage }}</p>
      <p v-if="cardStatus" role="status">{{ cardStatus }}</p>
      <template v-if="!workspaceSkill && outputs.text?.value">
        <span>文本输出</span>
        <pre class="skillOutput">{{ outputs.text.value }}</pre>
      </template>
    </div>
  </nodeSkeleton>
</template>

<script setup lang="ts">
import { computed, inject, nextTick, onMounted, onScopeDispose, ref } from "vue";
import { useNode as useFlowNode, useVueFlow, type Edge, type Node } from "@vue-flow/core";
import { ElButton, ElInput, ElOption, ElSelect } from "element-plus";
import { IconSparkles } from "@tabler/icons-vue";
import { useNodePersistence, type NodePersistenceContext } from "@toonflow/nodes-scaffold/nodeDocument";
import { getNodeModelIdentity, getNodeModelKey, nodeSkeleton, preferredCreativeTextModel, useNode, useNodeInputs, useNodeModelSelection, useNodeToolsContext, z, type NodeAiModel, type NodeData, type NodeHandle, type NodeOutputs } from "@toonflow/nodes-scaffold/runtime";
import { adaptiveNodes, adaptiveOutputContract, adaptivePlanSchema, adaptiveRunSchema, mediaTools, type AdaptiveOutput } from "./adaptiveOutputs";

defineOptions({
  inheritAttrs: false,
  icon: IconSparkles,
  handles: [
    { id: "in", type: "target", dataType: "STRING", label: "文本输入" },
    { id: "text", type: "source", dataType: "STRING", label: "文本输出" },
  ] satisfies NodeHandle[],
});

const workspaceSkillSchema = z.object({
  version: z.string().optional(),
  name: z.string().trim().min(1).max(64),
  linkedInstructions: z.boolean().optional(),
  canvasOutputKind: z.enum(["text", "image", "auto"]).optional(),
  outputTitles: z.array(z.string().trim().min(1).max(120)).max(12)
    .refine(titles => new Set(titles).size === titles.length),
}).refine(skill => {
  if (skill.canvasOutputKind === "auto") return skill.outputTitles.length === 0;
  return skill.canvasOutputKind === "image" ? skill.outputTitles.length === 1 : skill.outputTitles.length > 0;
});
type WorkspaceSkill = z.infer<typeof workspaceSkillSchema>;
type AdaptiveRun = z.infer<typeof adaptiveRunSchema>;
type SkillSettings = { instructions?: unknown; input?: unknown; model?: unknown; workspaceSkill?: unknown; adaptiveRun?: unknown };
const { node: flowNode } = useFlowNode<NodeData & SkillSettings>();
const data = computed(() => flowNode.data);
const parsedSkill = computed(() => workspaceSkillSchema.safeParse(data.value.workspaceSkill));
const workspaceSkill = computed(() => parsedSkill.value.data);
const textPort = (index: number) => `card${index + 1}`;
const instructionsHandle = { id: "instructions", type: "target", dataType: "STRING", label: "Skill 文本" } satisfies NodeHandle;
const { id, node, nodeProps, handles, outputs, ai, files } = useNode<NodeOutputs>({
  label: "Skill",
  handles: workspaceSkill.value ? [
    ...(workspaceSkill.value.linkedInstructions ? [instructionsHandle] : []),
    { id: "in", type: "target", dataType: "STRING", label: "文本输入" },
    ...workspaceSkill.value.outputTitles.map((label, index) => ({ id: textPort(index), type: "source" as const, dataType: "STRING", label })),
    ...(workspaceSkill.value.canvasOutputKind === "auto" ? (data.value.handles ?? [])
      .filter(handle => handle.type === "source" && handle.id.startsWith("result-") && handle.dataType === "STRING") : []),
  ] : undefined,
  outputs: workspaceSkill.value ? {} : { text: { dataType: "STRING", value: "" } },
  onModelsChanged: () => loadModels(),
});
const instructions = computed({
  get: () => typeof data.value.instructions === "string" ? data.value.instructions : "",
  set: value => { data.value.instructions = value; },
});
const input = computed({
  get: () => typeof data.value.input === "string" ? data.value.input : "",
  set: value => { data.value.input = value; },
});
const model = computed({
  get: () => typeof data.value.model === "string" ? data.value.model : "",
  set: value => { data.value.model = value; },
});
const models = ref<NodeAiModel[]>([]);
const loading = ref(false);
const running = ref(false);
const modelError = ref("");
const errorMessage = ref("");
const cardStatus = ref("");
const flow = useVueFlow();
const getPersistence = useNodePersistence();
const getNodeTools = useNodeToolsContext();
const ensureNodeType = inject<(nodeType: string) => Promise<void>>("ensureCanvasNodeType");
const batchHistory = inject<(action: () => Promise<void>) => Promise<void>>("batchCanvasHistory", action => action());
const lifetime = new AbortController();
onScopeDispose(() => lifetime.abort());
const selectedModel = useNodeModelSelection(models, model);
const { getTargetValues } = useNodeInputs();
const connected = computed(() => getTargetValues(id, "in"));
const skillInstructions = computed(() => {
  if (!workspaceSkill.value?.linkedInstructions) return instructions.value;
  const instruction = getTargetValues(id, instructionsHandle.id).find(value => value.dataType === "STRING");
  return typeof instruction?.value === "string" ? instruction.value : "";
});
const prompt = computed(() => [...connected.value.map(value => value.dataType === "STRING" ? value.value : undefined), input.value]
  .map(value => value?.trim()).filter(Boolean).join("\n\n"));
const canRun = computed(() => !!selectedModel.value && !!skillInstructions.value.trim()
  && (!!prompt.value || (workspaceSkill.value?.linkedInstructions && workspaceSkill.value.canvasOutputKind !== "auto")) && !running.value);

async function loadModels() {
  if (loading.value) return;
  loading.value = true;
  modelError.value = "";
  try {
    models.value = await ai.getModels();
    if (!model.value) {
      const available = preferredCreativeTextModel(models.value);
      if (available) model.value = getNodeModelKey(available);
    }
  } catch (error) {
    if (!(error instanceof Error) || error.name !== "AbortError") modelError.value = "模型列表读取失败，请重新打开下拉列表重试。";
  } finally {
    loading.value = false;
  }
}

function existingCards(skill: WorkspaceSkill) {
  const outputType = skill.canvasOutputKind === "image" ? "remote-imageGenerationNode" : "remote-textNode";
  const titles = new Set(skill.outputTitles);
  const existing = new Map<string, string>();
  for (const card of flow.getNodes.value) {
    const slot = card.data?.skillOutputSlot;
    if (card.type !== outputType || slot?.sourceId !== id || slot.cardId !== card.id || typeof slot.title !== "string" || !titles.has(slot.title)) continue;
    existing.set(slot.title, card.id);
  }
  return existing;
}

function verifyCanvas(persistence: NodePersistenceContext) {
  lifetime.signal.throwIfAborted();
  const current = getPersistence?.();
  if (current?.directory !== persistence.directory || current.canvasPath !== persistence.canvasPath || flow.findNode(id) !== node) {
    throw new Error("画布已切换，未创建输出卡。");
  }
}

function fitWorkflow(cardIds: Iterable<string>) {
  const inputs = flow.getEdges.value.filter(edge => edge.target === id).map(edge => edge.source);
  return flow.fitView({ nodes: [...inputs, id, ...cardIds], padding: 0.12, maxZoom: 1 });
}

async function saveTextCards(cards: { cardId: string; textPath: string; text: string }[]) {
  if (!cards.length) return;
  const workspace = files.getWorkspaceFiles();
  await workspace.mkdir("assets", lifetime.signal).catch((error: { response?: { data?: { data?: { code?: string } } } }) => {
    if (error.response?.data?.data?.code !== "EEXIST") throw error;
  });
  for (const { cardId, textPath, text } of cards) {
    await workspace.mkdir(`assets/${cardId}`, lifetime.signal);
    await workspace.write(textPath, text, true, lifetime.signal);
  }
}

async function publishCards(skill: WorkspaceSkill, texts: string[], persistence: NodePersistenceContext) {
  verifyCanvas(persistence);
  const cards = existingCards(skill);
  const created: { card: Node; textPath: string; text: string }[] = [];
  const edges: Edge[] = [];
  const publishedValues: NodeOutputs = {};
  const occupied = [...flow.getNodes.value].sort((a, b) => a.computedPosition.y - b.computedPosition.y);
  const x = node.computedPosition.x + (node.dimensions.width || 350) + 100;
  let y = node.computedPosition.y;
  skill.outputTitles.forEach((title, index) => {
    const sourceHandle = textPort(index);
    let cardId = cards.get(title);
    if (!cardId) {
      for (const item of occupied) {
        const position = item.computedPosition;
        const width = item.dimensions.width || 240;
        const height = item.dimensions.height || 320;
        if (position.x + width > x && position.x < x + 240 && position.y + height > y && position.y < y + 320) {
          y = position.y + height + 40;
        }
      }
      cardId = crypto.randomUUID();
      const text = texts[index];
      const textPath = `assets/${cardId}/content.md`;
      publishedValues[sourceHandle] = { dataType: "STRING", value: text };
      created.push({
        card: {
          id: cardId, type: "remote-textNode", position: { x, y },
          data: { label: title, textPath, skillOutputSlot: { sourceId: id, title, cardId } },
        },
        textPath, text,
      });
      cards.set(title, cardId);
      y += 360;
    }
    if (!flow.getEdges.value.some(edge => edge.source === id && edge.sourceHandle === sourceHandle && edge.target === cardId && edge.targetHandle === "in")) {
      edges.push({ id: crypto.randomUUID(), source: id, sourceHandle, target: cardId, targetHandle: "in" });
    }
  });
  await saveTextCards(created.map(({ card, textPath, text }) => ({ cardId: card.id, textPath, text })));
  verifyCanvas(persistence);
  await batchHistory(async () => {
    Object.assign(outputs.value, publishedValues);
    flow.addNodes(created.map(({ card }) => card));
    flow.addEdges(edges);
    await nextTick();
    await persistence.save(lifetime.signal);
  });
  await fitWorkflow(cards.values());
  cardStatus.value = created.length ? `已生成 ${created.length} 张输出卡` : "输出卡已存在，已保留当前内容。";
}

async function publishImage(title: string, publishedId: string | undefined, imagePrompt: string, persistence: NodePersistenceContext) {
  verifyCanvas(persistence);
  const cardId = publishedId ?? crypto.randomUUID();
  const sourceHandle = textPort(0);
  const edgeExists = flow.getEdges.value.some(edge =>
    edge.source === id && edge.sourceHandle === sourceHandle && edge.target === cardId && edge.targetHandle === "in");
  if (!publishedId || !edgeExists || outputs.value[sourceHandle]?.value !== imagePrompt) {
    await batchHistory(async () => {
      outputs.value[sourceHandle] = { dataType: "STRING", value: imagePrompt };
      if (!publishedId) {
        flow.addNodes({
          id: cardId, type: "remote-imageGenerationNode",
          position: { x: node.computedPosition.x + (node.dimensions.width || 240) + 100, y: node.computedPosition.y },
          data: { label: title, skillOutputSlot: { sourceId: id, title, cardId } },
        });
      }
      if (!edgeExists) flow.addEdges({ id: crypto.randomUUID(), source: id, sourceHandle, target: cardId, targetHandle: "in" });
      await nextTick();
      await persistence.save(lifetime.signal);
    });
  }
  await fitWorkflow([cardId]);
  const status = await launchMedia(cardId, "image", persistence);
  cardStatus.value = status === "ready" ? "图片已生成" : "图片生成已启动，进度见图片卡。";
}

async function launchMedia(cardId: string, kind: keyof typeof mediaTools, persistence: NodePersistenceContext) {
  const launchTool = mediaTools[kind];
  const tools = getNodeTools();
  const deadline = performance.now() + 10000;
  while (!tools.list([cardId], [launchTool]).next().value) {
    verifyCanvas(persistence);
    if (!flow.findNode(cardId) || performance.now() >= deadline) throw new Error("媒体卡片初始化失败，请重试。");
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  verifyCanvas(persistence);
  const call = (name: "node:getConfig" | "node:getGenerationStatus" | typeof launchTool) =>
    tools.call({ nodeId: cardId, name, args: {} }, lifetime.signal);
  const generation = z.object({
    status: z.enum(["idle", "running", "succeeded", "failed"]),
    outputs: z.record(z.string(), z.unknown()),
  }).parse(await call("node:getGenerationStatus"));
  const saved = z.object({ value: z.object({ url: z.string().min(1) }) }).safeParse(generation.outputs[kind]);
  if (saved.success) return "ready";
  if (generation.status !== "running") {
    await call("node:getConfig");
    await call(launchTool);
  }
  return "generating";
}

async function publishAdaptive(plan: AdaptiveOutput[], key: string, persistence: NodePersistenceContext) {
  if (!ensureNodeType) throw new Error("当前画布无法加载结果节点。");
  await Promise.all([...new Set(plan.map(item => adaptiveNodes[item.kind]))].map(ensureNodeType));
  verifyCanvas(persistence);
  const x = node.computedPosition.x + (node.dimensions.width || 240) + 100;
  const y = flow.getNodes.value.reduce((bottom, current) => {
    const position = current.computedPosition;
    if (position.x + (current.dimensions.width || 240) <= x || position.x >= x + 840) return bottom;
    return Math.max(bottom, position.y + (current.dimensions.height || 300) + 60);
  }, node.computedPosition.y);
  const cards = plan.map(({ title, kind }) => ({ id: crypto.randomUUID(), title, kind }));
  const cardsByTitle = new Map(cards.map(card => [card.title, card]));
  const textCards: { cardId: string; textPath: string; text: string }[] = [];
  const sourceHandles: NodeHandle[] = [];
  const publishedValues: NodeOutputs = {};
  const edges: Edge[] = [];
  const nodes: Node[] = plan.map((item, index) => {
    const card = cards[index]!;
    const previous = "fromText" in item ? cardsByTitle.get(item.fromText) : undefined;
    const sourceHandle = previous ? "text" : `result-${card.id}`;
    const nodeData = { label: item.title, skillOutputSlot: { sourceId: id, title: item.title, cardId: card.id } };
    if (!previous && !("fromText" in item)) {
      sourceHandles.push({ id: sourceHandle, type: "source", dataType: "STRING", label: item.title });
      publishedValues[sourceHandle] = { dataType: "STRING", value: item.kind === "image" ? item.prompt : item.text };
    }
    if (item.kind === "text") {
      const textPath = `assets/${card.id}/content.md`;
      textCards.push({ cardId: card.id, textPath, text: item.text });
      Object.assign(nodeData, { textPath });
    }
    if (item.kind === "audio") Object.assign(nodeData, { readConnectedText: true, format: "mp3" });
    edges.push({ id: crypto.randomUUID(), source: previous?.id ?? id, sourceHandle, target: card.id, targetHandle: "in" });
    return { id: card.id, type: adaptiveNodes[item.kind], position: { x: x + (previous ? 380 : 0), y: y + index * 330 }, data: nodeData };
  });
  await saveTextCards(textCards);
  verifyCanvas(persistence);
  const run = { key, cards: cards.map(({ id, kind }) => ({ id, kind })) };
  await batchHistory(async () => {
    handles.value.push(...sourceHandles);
    Object.assign(outputs.value, publishedValues);
    flow.addNodes(nodes);
    flow.addEdges(edges);
    data.value.adaptiveRun = run;
    await nextTick();
    await persistence.save(lifetime.signal);
  });
  await launchAdaptiveResults(run, persistence);
}

async function launchAdaptiveResults(run: AdaptiveRun, persistence: NodePersistenceContext) {
  await fitWorkflow(run.cards.map(card => card.id));
  const media = run.cards.flatMap(card => card.kind !== "text" ? [{ id: card.id, kind: card.kind }] : []);
  const started = await Promise.allSettled(media.map(card => launchMedia(card.id, card.kind, persistence)));
  const failures = started.flatMap((result, index) => {
    if (result.status === "fulfilled") return [];
    const card = flow.findNode(media[index]?.id ?? "");
    return [`${card?.data.label ?? "媒体卡片"}：${result.reason instanceof Error ? result.reason.message : "无法启动"}`];
  });
  const generating = started.filter(result => result.status === "fulfilled" && result.value === "generating").length;
  cardStatus.value = generating ? `已创建 ${run.cards.length} 张结果卡，媒体进度见对应卡片` : `已创建 ${run.cards.length} 张结果卡`;
  if (failures.length) errorMessage.value = failures.join("\n");
}

async function run() {
  const choice = selectedModel.value;
  if (!choice || !canRun.value) return;
  running.value = true;
  errorMessage.value = "";
  cardStatus.value = "";
  try {
    const skill = workspaceSkill.value;
    if (data.value.workspaceSkill !== undefined && !skill) throw new Error("该项目 Skill 的输出卡配置无效。");
    const persistence = skill ? getPersistence?.() : undefined;
    if (skill && !persistence) throw new Error("请先打开一个已保存的工作区画布。");
    if (skill?.canvasOutputKind === "auto" && persistence) {
      const modelIdentity = getNodeModelIdentity(choice);
      const key = JSON.stringify([modelIdentity, skillInstructions.value.trim(), prompt.value]);
      const previous = adaptiveRunSchema.safeParse(data.value.adaptiveRun);
      if (previous.success && previous.data.key === key) {
        const cards = previous.data.cards.filter(card => {
          const current = flow.findNode(card.id);
          return current?.type === adaptiveNodes[card.kind] && current.data.skillOutputSlot?.sourceId === id;
        });
        if (cards.length) {
          await launchAdaptiveResults({ key, cards }, persistence);
          if (cards.length !== previous.data.cards.length) cardStatus.value = `保留了 ${cards.length} 张结果卡，修改输入后可开启新一轮生成`;
          return;
        }
      }
      const result = await ai.generate({
        ...modelIdentity, systemPrompt: skillInstructions.value.trim() + adaptiveOutputContract, prompt: prompt.value, signal: lifetime.signal,
      });
      const plan = adaptivePlanSchema.safeParse(readJsonResult(result.text));
      if (!plan.success) throw new Error("模型返回的结果卡格式不正确，请重新运行。");
      await publishAdaptive(plan.data, key, persistence);
      return;
    }
    const cards = skill ? existingCards(skill) : undefined;
    if (skill?.canvasOutputKind === "image" && persistence) {
      const title = skill.outputTitles[0];
      const previousPrompt = outputs.value[textPort(0)];
      const cardId = cards?.get(title);
      if (cardId && previousPrompt?.dataType === "STRING" && typeof previousPrompt.value === "string" && previousPrompt.value.trim()) {
        await publishImage(title, cardId, previousPrompt.value, persistence);
        return;
      }
    } else if (skill && persistence && cards?.size === skill.outputTitles.length) {
      await publishCards(skill, [], persistence);
      return;
    }
    const outputContract = skill?.canvasOutputKind === "image"
      ? "\n\n只输出一个可直接交给图片模型的画面描述，包含主体、环境、构图和风格。只返回提示词正文，不加标题、说明、引号或代码块。"
      : skill
      ? `\n\n输出约定：只返回 JSON 字符串数组。严格按这些标题的顺序返回对应正文：${JSON.stringify(skill.outputTitles)}。每个标题对应一个非空正文，只输出正文，不加 Markdown 代码块。`
      : "";
    const result = await ai.generate({
      ...getNodeModelIdentity(choice),
      systemPrompt: skillInstructions.value.trim() + outputContract,
      prompt: prompt.value || "执行 Skill 文本中的指令。",
    });
    if (skill?.canvasOutputKind === "image" && persistence) {
      const imagePrompt = result.text.trim();
      if (!imagePrompt) throw new Error("模型未返回图片提示词，请重新运行。");
      const title = skill.outputTitles[0];
      await publishImage(title, cards?.get(title), imagePrompt, persistence);
    } else if (skill && persistence) {
      const texts = z.array(z.string().trim().min(1)).length(skill.outputTitles.length).safeParse(readJsonResult(result.text));
      if (!texts.success) throw new Error(`模型需返回 ${skill.outputTitles.length} 段非空正文，请重新运行。`);
      await publishCards(skill, texts.data, persistence);
    } else {
      outputs.value.text = { dataType: "STRING", value: result.text };
    }
  } catch (error) {
    if (!(error instanceof Error) || error.name !== "AbortError") {
      errorMessage.value = error instanceof Error ? error.message : "Skill 运行失败。";
    }
  } finally {
    running.value = false;
  }
}

function readJsonResult(text: string): unknown {
  const payload = text.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, "$1");
  try { return JSON.parse(payload); }
  catch { throw new Error("模型返回的内容无法读取为输出卡，请重新运行。"); }
}

onMounted(loadModels);
</script>

<style lang="scss" scoped>
.skillContent {
  width: 100%;
  min-width: 0;
  box-sizing: border-box;
  display: grid;
  gap: 8px;
  padding: 8px;
  font-size: 13px;

  label {
    font-weight: 600;
  }

  small {
    color: var(--el-text-color-secondary);
  }

  .errorMessage {
    margin: 0;
    color: var(--el-color-danger);
  }

  p[role="status"] {
    margin: 0;
  }

  .skillOutput {
    max-height: 220px;
    margin: 0;
    overflow: auto;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    font: inherit;
  }
}
</style>
