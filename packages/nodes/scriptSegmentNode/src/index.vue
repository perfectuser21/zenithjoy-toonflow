<template>
  <nodeSkeleton v-bind="nodeProps" class="scriptSegmentNode" resizeHorizontally>
    <div class="scriptSegment nodrag nopan nowheel" @pointerdown.stop @dblclick.stop @keydown.stop>
      <template v-if="segment">
        <textarea :value="segment.text" rows="3" maxlength="2000" aria-label="段落文案"
          @input="updateText" />
        <div class="controls">
          <input :value="segment.speaker ?? ''" maxlength="80" aria-label="说话人" placeholder="说话人（默认配音）"
            @change="updateSpeaker" />
          <select :value="segment.role" aria-label="段落角色" @change="updateRole">
            <option v-for="role in scriptSegmentRoles" :key="role" :value="role">{{ scriptRoleLabels[role] }}</option>
          </select>
          <button v-if="segment.role === 'pain'" type="button" :disabled="!!pending || !segment.text.trim()"
            @click="suggestPain">AI 痛点建议</button>
        </div>
        <template v-if="segment.aiSuggestion">
          <p>{{ segment.aiSuggestion.text }}</p>
          <button type="button" @click="acceptSuggestion">采纳建议</button>
        </template>
        <p v-if="pending" role="status">正在改写痛点段</p>
      </template>
      <p v-if="error" role="alert">{{ error }}</p>
    </div>
  </nodeSkeleton>
</template>

<script setup lang="ts">
import { computed, onScopeDispose, ref, shallowRef, watch } from "vue";
import { IconFileText } from "@tabler/icons-vue";
import {
  getNodeModelIdentity, getNodeModelKey, nodeSkeleton, preferredCreativeTextModel,
  scriptSegmentRoles, scriptSegmentSchema, useNode, z, type NodeHandle, type ScriptSegmentValue,
} from "@toonflow/nodes-scaffold/runtime";
import { scriptRoleLabels } from "@toonflow/node-shared/scriptSegments";
import { useNodePersistence } from "@toonflow/nodes-scaffold/nodeDocument";

defineOptions({
  inheritAttrs: false,
  icon: IconFileText,
  handles: [
    { id: "segment", type: "source", dataType: "SCRIPT_SEGMENT", label: "段落" },
    { id: "text", type: "source", dataType: "STRING", label: "段落文本" },
  ] satisfies NodeHandle[],
});

const { node, nodeProps, outputs, nodeEvent, ai } = useNode<{
  segment?: { dataType: "SCRIPT_SEGMENT"; value: ScriptSegmentValue };
  text?: { dataType: "STRING"; value: string };
}>({ label: "文案段落" });
const data = node.data as typeof node.data & { scriptSegment?: unknown; scriptEditorModel?: unknown };
const savedSchema = scriptSegmentSchema.extend({
  aiSuggestion: z.object({ text: z.string().min(1).max(2000), segmentRevision: z.int().nonnegative() }).optional(),
});
data.scriptSegment ??= { id: crypto.randomUUID(), role: "unclassified", text: "", revision: 0 };
const segment = computed(() => savedSchema.safeParse(data.scriptSegment).data);
const error = ref(segment.value ? "" : "保存的文案段落无效");
const pending = shallowRef<AbortController>();
const getPersistence = useNodePersistence();
nodeEvent.on("copy", destination => {
  const current = segment.value;
  if (destination !== "singleNode" || !current) return {};
  const copy = { ...current, id: crypto.randomUUID() };
  return {
    scriptSegment: copy,
    outputs: { ...outputs.value, segment: { dataType: "SCRIPT_SEGMENT", value: scriptSegmentSchema.parse(copy) } },
  };
});
watch(segment, current => {
  outputs.value.segment = current
    ? { dataType: "SCRIPT_SEGMENT", value: scriptSegmentSchema.parse(current) } : undefined;
  outputs.value.text = current ? { dataType: "STRING", value: current.text } : undefined;
}, { immediate: true, flush: "sync" });
onScopeDispose(() => pending.value?.abort());

function update(change: Partial<Pick<ScriptSegmentValue, "role" | "text" | "speaker">>) {
  const before = segment.value;
  if (!before) return;
  pending.value?.abort();
  const { aiSuggestion: _suggestion, ...current } = before;
  data.scriptSegment = { ...current, ...change, revision: before.revision + 1 };
  error.value = "";
}

function updateText(event: Event) {
  if (event.currentTarget instanceof HTMLTextAreaElement) update({ text: event.currentTarget.value });
}

function updateSpeaker(event: Event) {
  if (event.currentTarget instanceof HTMLInputElement) update({ speaker: event.currentTarget.value.trim() || undefined });
}

function updateRole(event: Event) {
  if (!(event.currentTarget instanceof HTMLSelectElement)) return;
  const role = z.enum(scriptSegmentRoles).safeParse(event.currentTarget.value);
  if (role.success) update({ role: role.data });
}

async function suggestPain() {
  const before = segment.value;
  const context = getPersistence?.();
  if (!before || before.role !== "pain" || pending.value || !context) return;
  const controller = new AbortController();
  pending.value = controller;
  error.value = "";
  try {
    const models = await ai.getModels(controller.signal);
    const choice = models.find(model => getNodeModelKey(model) === data.scriptEditorModel)
      ?? preferredCreativeTextModel(models) ?? models[0];
    if (!choice) throw new Error("暂无可用的文案 AI 模型");
    const response = await ai.generate({
      ...getNodeModelIdentity(choice), signal: controller.signal,
      systemPrompt: "只改写这一段中文痛点文案，不添加事实，不输出标题或解释，最多2000字。",
      prompt: before.text,
    });
    controller.signal.throwIfAborted();
    const latest = getPersistence?.();
    if (segment.value !== before || latest?.directory !== context.directory || latest?.canvasPath !== context.canvasPath) return;
    const suggested = response.text.trim();
    if (!suggested || suggested.length > 2000) throw new Error("AI 痛点建议格式无效");
    data.scriptSegment = { ...before, aiSuggestion: { text: suggested, segmentRevision: before.revision } };
  } catch (cause) {
    if (!controller.signal.aborted) error.value = cause instanceof Error ? cause.message : "改写失败";
  } finally {
    if (pending.value === controller) pending.value = undefined;
  }
}

function acceptSuggestion() {
  const current = segment.value;
  if (current?.aiSuggestion?.segmentRevision === current?.revision && current?.aiSuggestion) {
    update({ text: current.aiSuggestion.text });
  }
}
</script>

<style scoped lang="scss">
.scriptSegmentNode { width: 340px; }
.scriptSegment {
  display: grid;
  gap: 8px;
  padding: 10px;
  textarea { width: 100%; box-sizing: border-box; resize: vertical; color: inherit; background: var(--el-fill-color-blank); border: 1px solid var(--el-border-color); border-radius: 5px; }
  .controls { display: flex; gap: 6px; flex-wrap: wrap; }
  button, select, input { padding: 4px 7px; color: inherit; background: var(--el-fill-color-blank); border: 1px solid var(--el-border-color); border-radius: 5px; }
  input { min-width: 0; width: 138px; }
  p { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
  [role="alert"] { color: var(--el-color-danger); }
}
</style>
