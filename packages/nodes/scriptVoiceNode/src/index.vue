<template>
  <nodeSkeleton v-bind="nodeProps" class="scriptVoiceNode" resizeHorizontally>
    <div class="voiceContent nodrag nopan nowheel" @pointerdown.stop @dblclick.stop @keydown.stop>
      <scriptVoicePanel v-if="draft?.segments.length" ref="panel" :draft="draft" v-model:selection="selection" v-model:preview="preview" v-model:pendingCustomVoice="pendingCustomVoice" />
      <p v-else>连接文案编辑节点的分段稿后选择音色。</p>
    </div>
  </nodeSkeleton>
</template>

<script setup lang="ts">
import { IconMicrophone } from "@tabler/icons-vue";
import { computed, onScopeDispose, ref, shallowRef, watch } from "vue";
import { nodeSkeleton, useNode, useNodeInputs, type NodeHandle } from "@toonflow/nodes-scaffold/runtime";
import type { ScriptDubbingValue } from "@toonflow/nodes-scaffold/values";
import { useScriptVoiceRuntimes, type ScriptVoiceRuntime } from "@toonflow/node-shared/scriptVoiceSynthesis";
import type { ScriptVoicePreview } from "@toonflow/node-audio-generation/scriptVoicePreview";
import scriptVoicePanel from "./scriptVoicePanel.vue";
import { customVoicePendingSchema, scriptVoicePreviewSchema, scriptVoiceSelectionSchema } from "./scriptVoiceState";

defineOptions({
  inheritAttrs: false,
  icon: IconMicrophone,
  handles: [
    { id: "draft", type: "target", dataType: "SCRIPT_DRAFT", label: "分段稿" },
    { id: "dubbing", type: "source", dataType: "SCRIPT_DUBBING", label: "分段配音" },
  ] satisfies NodeHandle[],
});

const { id, node, nodeProps, outputs } = useNode<{ dubbing?: { dataType: "SCRIPT_DUBBING"; value: ScriptDubbingValue } }>({ label: "文案配音" });
const inputs = useNodeInputs();
const runtimeRegistry = useScriptVoiceRuntimes();
const data = node.data as typeof node.data & { scriptVoiceSelection?: unknown; scriptVoicePreview?: unknown; scriptCustomVoicePending?: unknown };
data.workspaceScoped = true;
const draft = computed(() => {
  const values = inputs.getTargetValues(id, "draft");
  const input = values[0];
  return values.length === 1 && input?.dataType === "SCRIPT_DRAFT" ? input.value : undefined;
});

const pendingCustomVoice = ref(customVoicePendingSchema.safeParse(data.scriptCustomVoicePending).data);
const savedSelection = scriptVoiceSelectionSchema.safeParse(data.scriptVoiceSelection);
const savedPreview = scriptVoicePreviewSchema.safeParse(data.scriptVoicePreview);
const selection = ref(savedSelection.success ? savedSelection.data : scriptVoiceSelectionSchema.parse({}));
const preview = shallowRef<ScriptVoicePreview | undefined>(savedPreview.success ? savedPreview.data : undefined);
const panel = ref<InstanceType<typeof scriptVoicePanel>>();
const runtime: ScriptVoiceRuntime = {
  draftRevision: () => draft.value?.revision,
  voiceKey: () => panel.value?.voiceSelectionKey(),
  getBatchVoice: () => panel.value?.getBatchVoice(),
};
runtimeRegistry.set(node, runtime);
onScopeDispose(() => {
  if (runtimeRegistry.get(node) === runtime) runtimeRegistry.delete(node);
});

watch(selection, value => { data.scriptVoiceSelection = value; }, { flush: "sync" });
watch(pendingCustomVoice, value => { data.scriptCustomVoicePending = value; }, { flush: "sync" });
watch(preview, value => { data.scriptVoicePreview = value; }, { flush: "sync" });
watch([draft, () => panel.value?.currentPreview(), runtime.voiceKey], ([current, result, voiceKey]) => {
  outputs.value.dubbing = current && result && voiceKey ? { dataType: "SCRIPT_DUBBING", value: {
    draftRevision: current.revision,
    voiceKey,
    segments: result.segments.map(({ id, path, mimeType, duration }) => ({ id, path, mimeType, duration })),
  } } : undefined;
}, { immediate: true, flush: "sync" });
</script>

<style scoped lang="scss">
.scriptVoiceNode { width: 440px; }
.voiceContent {
  display: grid;
  padding: 12px;
  font-size: 13px;
  p { margin: 0; }
}
</style>
