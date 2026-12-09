<template>
  <nodeSkeleton v-bind="nodeProps">
    <div class="skillContent nodrag nopan nowheel">
      <small v-if="workspaceSkill">{{ workspaceSkill.version ? "技能库 Skill" : "项目 Skill" }} · {{ workspaceSkill.name }} · {{ workspaceSkill.outputTitles.length }} 张输出卡</small>
      <label :for="id + '-instructions'">Skill 指令</label>
      <el-input
        :id="id + '-instructions'"
        v-model="instructions"
        type="textarea"
        :rows="3"
        :disabled="running"
        :maxlength="16000" />

      <label :for="id + '-input'">文本输入</label>
      <el-input
        :id="id + '-input'"
        v-model="input"
        type="textarea"
        :rows="2"
        :disabled="running" />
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
import { getNodeModelIdentity, getNodeModelKey, nodeSkeleton, preferredCreativeTextModel, useNode, useNodeInputs, useNodeModelSelection, z, type NodeAiModel, type NodeData, type NodeHandle, type NodeOutputs } from "@toonflow/nodes-scaffold/runtime";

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
  outputTitles: z.array(z.string().trim().min(1).max(120)).min(1).max(12)
    .refine(titles => new Set(titles).size === titles.length),
});
type WorkspaceSkill = z.infer<typeof workspaceSkillSchema>;
type SkillSettings = { instructions?: unknown; input?: unknown; model?: unknown; workspaceSkill?: unknown };
const { node: flowNode } = useFlowNode<NodeData & SkillSettings>();
const data = computed(() => flowNode.data);
const parsedSkill = computed(() => workspaceSkillSchema.safeParse(data.value.workspaceSkill));
const workspaceSkill = computed(() => parsedSkill.value.data);
const textPort = (index: number) => `card${index + 1}`;
const { id, node, nodeProps, outputs, ai, files } = useNode<NodeOutputs>({
  label: "Skill",
  handles: workspaceSkill.value ? [
    { id: "in", type: "target", dataType: "STRING", label: "文本输入" },
    ...workspaceSkill.value.outputTitles.map((label, index) => ({ id: textPort(index), type: "source" as const, dataType: "STRING", label })),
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
const batchHistory = inject<(action: () => Promise<void>) => Promise<void>>("batchCanvasHistory", action => action());
const lifetime = new AbortController();
onScopeDispose(() => lifetime.abort());
const selectedModel = useNodeModelSelection(models, model);
const { getTargetValues } = useNodeInputs();
const connected = computed(() => getTargetValues(id, "in"));
const prompt = computed(() => [...connected.value.map(value => value.dataType === "STRING" ? value.value : undefined), input.value]
  .map(value => value?.trim()).filter(Boolean).join("\n\n"));
const canRun = computed(() => !!selectedModel.value && !!instructions.value.trim() && !!prompt.value && !running.value);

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
  const titles = new Set(skill.outputTitles);
  const existing = new Map<string, string>();
  for (const card of flow.getNodes.value) {
    const slot = card.data?.skillOutputSlot;
    if (card.type !== "remote-textNode" || slot?.sourceId !== id || slot.cardId !== card.id || typeof slot.title !== "string" || !titles.has(slot.title)) continue;
    existing.set(slot.title, card.id);
  }
  return existing;
}

async function publishCards(skill: WorkspaceSkill, texts: string[], persistence: NodePersistenceContext) {
  function verifyCanvas() {
    lifetime.signal.throwIfAborted();
    const current = getPersistence?.();
    if (current?.directory !== persistence.directory || current.canvasPath !== persistence.canvasPath || flow.findNode(id) !== node) {
      throw new Error("画布已切换，未创建输出卡。");
    }
  }
  verifyCanvas();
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
  if (created.length) {
    const workspace = files.getWorkspaceFiles();
    await workspace.mkdir("assets", lifetime.signal).catch((error: { response?: { data?: { data?: { code?: string } } } }) => {
      if (error.response?.data?.data?.code !== "EEXIST") throw error;
    });
    for (const { card, textPath, text } of created) {
      await workspace.mkdir(`assets/${card.id}`, lifetime.signal);
      await workspace.write(textPath, text, true, lifetime.signal);
    }
  }
  verifyCanvas();
  await batchHistory(async () => {
    Object.assign(outputs.value, publishedValues);
    flow.addNodes(created.map(({ card }) => card));
    flow.addEdges(edges);
    await nextTick();
    await persistence.save(lifetime.signal);
  });
  await flow.fitView({ nodes: [id, ...cards.values()], padding: 0.12, maxZoom: 1 });
  cardStatus.value = created.length ? `已生成 ${created.length} 张输出卡` : "输出卡已存在，已保留当前内容。";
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
    if (skill && persistence && existingCards(skill).size === skill.outputTitles.length) {
      await publishCards(skill, [], persistence);
      return;
    }
    const outputContract = skill
      ? `\n\n输出约定：只返回 JSON 字符串数组。严格按这些标题的顺序返回对应正文：${JSON.stringify(skill.outputTitles)}。每个标题对应一个非空正文，只输出正文，不加 Markdown 代码块。`
      : "";
    const result = await ai.generate({
      ...getNodeModelIdentity(choice),
      systemPrompt: instructions.value.trim() + outputContract,
      prompt: prompt.value,
    });
    if (skill && persistence) {
      const payload = result.text.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, "$1");
      let parsed: unknown;
      try { parsed = JSON.parse(payload); }
      catch { throw new Error("模型返回的内容无法读取为输出卡，请重新运行。"); }
      const texts = z.array(z.string().trim().min(1)).length(skill.outputTitles.length).safeParse(parsed);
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

onMounted(loadModels);
</script>

<style lang="scss" scoped>
.skillContent {
  width: 320px;
  display: grid;
  gap: 8px;
  padding: 14px;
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
