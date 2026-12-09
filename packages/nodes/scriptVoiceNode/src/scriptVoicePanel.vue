<template>
  <section class="scriptVoicePanel" aria-label="文案配音">
    <div v-if="speakers.length" class="voiceOptions">
      <label>
        说话人
        <select v-model="speakerSelection" aria-label="配音说话人" :disabled="generating">
          <option value="">默认配音</option>
          <option v-for="speaker in speakers" :key="speaker" :value="speaker">{{ speaker }}</option>
        </select>
      </label>
      <button v-if="activeSpeaker && hasActiveOverride" type="button" :disabled="generating" @click="clearSpeakerVoice">
        使用默认音色
      </button>
    </div>
    <div class="voiceOptions">
      <label>
        配音方式
        <select v-model="mode" aria-label="配音方式" :disabled="generating">
          <option value="preset">预设音色</option>
          <option value="clone">已保存音色</option>
        </select>
      </label>
      <template v-if="mode === 'preset'">
        <label>
          配音模型
          <select v-model="modelKey" aria-label="配音模型" :disabled="generating || loadingModels">
            <option value="">选择配音模型</option>
            <option v-for="choice in models" :key="getNodeModelKey(choice)" :value="getNodeModelKey(choice)">
              {{ choice.label }} · {{ choice.providerLabel }}
            </option>
          </select>
        </label>
        <label>
          预设音色
          <select v-model="voiceId" aria-label="预设音色" :disabled="generating || !voices.length">
            <option value="">选择预设音色</option>
            <option v-for="choice in voices" :key="choice.voice" :value="choice.voice">{{ choice.title }}</option>
          </select>
        </label>
      </template>
      <label v-else>
        已保存的设计或克隆音色
        <select v-model="profileId" aria-label="授权克隆音色" :disabled="generating || loadingProfiles">
          <option value="">选择已保存音色</option>
          <option v-for="profile in profiles" :key="profile.id" :value="profile.id">{{ profile.name }}</option>
        </select>
      </label>
      <button type="button" :disabled="generating || creatingCustomVoice || !source" @click="generatePreview">生成分段试听</button>
      <button v-if="generating" type="button" @click="controller?.abort()">停止生成试听</button>
    </div>

    <p v-if="mode === 'preset' && !loadingModels && !models.length && !error" role="status">当前没有可用的预设音色。请在模型设置中配置，或联系管理员开通。</p>
    <p v-if="mode === 'clone' && !loadingProfiles && !profiles.length && !error" role="status">这个工作区暂无可用的授权克隆音色。</p>
    <p v-if="mode === 'clone' && !activeSpeaker && !reference && !profiles.length && !error" role="status">要登记原声音色，请连接已上传的 100 MB 以内的 MP4 参考视频。</p>
    <div v-if="mode === 'clone' && !activeSpeaker && canEnrollReference" class="voicePlayback" aria-label="参考视频音色">
      <p v-if="enrollment" role="status">{{ enrollmentMessages[enrollment.state] }}</p>
      <label v-if="canStartEnrollment">
        <input v-model="enrollmentConsent" type="checkbox" :disabled="loadingEnrollment" />
        我是声音本人或已获得授权，同意将参考视频中最多 25 秒的原声发送给火山引擎用于克隆。
      </label>
      <div class="voiceOptions">
        <button v-if="canStartEnrollment" type="button" :disabled="generating || loadingEnrollment || !enrollmentConsent" @click="requestEnrollment('startEnrollment')">克隆参考视频原声</button>
        <button v-if="enrollment?.state === 'submitting' || (!enrollment && !loadingEnrollment)" type="button"
          :disabled="loadingEnrollment" @click="requestEnrollment('enrollmentStatus')">刷新参考音色状态</button>
        <button v-if="enrollment?.id && enrollment.state !== 'revoked'" type="button"
          :disabled="generating || loadingEnrollment" @click="requestEnrollment('revokeEnrollment')">撤销 Toonflow 使用授权</button>
      </div>
    </div>
    <scriptCustomVoiceForm v-model:working="creatingCustomVoice" v-model:pending="pendingCustomVoice" :models="models" :draft="draft" :speaker="activeSpeaker" :disabled="generating"
      @ready="useCustomProfile" />
    <p v-if="generating" role="status">{{ progress }}</p>
    <p v-if="error" role="alert">{{ error }}</p>

    <div v-if="preview" class="voicePlayback">
      <label>
        分段试听
        <select v-model="selectedSegmentId" aria-label="分段试听">
          <option v-for="(segment, index) in preview.segments" :key="segment.id" :value="segment.id">
            第 {{ index + 1 }} 段{{ draft.segments[index]?.speaker ? ' · ' + draft.segments[index]?.speaker : '' }} · {{ segment.duration.toFixed(2) }} 秒
          </option>
        </select>
      </label>
      <audio v-if="previewUrl" :key="previewUrl" :src="previewUrl" :aria-label="`试听第 ${selectedSegmentIndex + 1} 段`" preload="metadata" controls />
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, onScopeDispose, ref, shallowRef, watch } from "vue";
import { useNodeId } from "@vue-flow/core";
import { z } from "@toonflow/nodes-scaffold/runtime";
import {
  findNodeModel, getNodeModelIdentity, getNodeModelKey, useNodeAi, type NodeMediaModel,
} from "@toonflow/nodes-scaffold/nodeAi";
import { useNodeFiles } from "@toonflow/nodes-scaffold/workspaceFiles";
import { useNodePersistence, type NodePersistenceContext } from "@toonflow/nodes-scaffold/nodeDocument";
import {
  generateScriptVoicePreview, isScriptVoicePreviewCurrent, type ScriptVoicePreview, type ScriptVoicePreviewSource,
} from "@toonflow/node-audio-generation/scriptVoicePreview";
import type { ScriptDraftValue } from "@toonflow/nodes-scaffold/values";
import { getContentRevision } from "@toonflow/node-shared/contentRevision";
import type { CustomVoicePending, ScriptVoiceChoice, ScriptVoiceSelection } from "./scriptVoiceState";
import scriptCustomVoiceForm from "./scriptCustomVoiceForm.vue";
import { cloneRequest, enrollmentSchema } from "./voiceEnrollmentClient";

const props = defineProps<{ draft: ScriptDraftValue }>();
const preview = defineModel<ScriptVoicePreview>("preview");
const selection = defineModel<ScriptVoiceSelection>("selection", { required: true });
const pendingCustomVoice = defineModel<CustomVoicePending>("pendingCustomVoice");
const id = useNodeId();
const getPersistence = useNodePersistence();
const files = useNodeFiles();
const ai = useNodeAi({ onModelsChanged: loadModels });
const models = shallowRef<NodeMediaModel[]>([]);
const loadingModels = ref(true);
const speakers = computed(() => [...new Set(props.draft.segments.flatMap(segment => segment.speaker ? [segment.speaker] : []))]);
const speakerSelection = ref("");
const activeSpeaker = computed(() => speakers.value.includes(speakerSelection.value) ? speakerSelection.value : "");
const hasActiveOverride = computed(() => selection.value.speakerVoices.some(entry => entry.speaker === activeSpeaker.value));

function choiceFor(speaker: string): ScriptVoiceChoice {
  return selection.value.speakerVoices.find(entry => entry.speaker === speaker)?.choice ?? selection.value;
}

function setChoiceFor(speaker: string, change: Partial<ScriptVoiceChoice>) {
  if (!speaker) {
    selection.value = { ...selection.value, ...change };
    return;
  }
  const { mode, modelKey, voiceId, profileId } = choiceFor(speaker);
  const retained = selection.value.speakerVoices.filter(entry => entry.speaker !== speaker && speakers.value.includes(entry.speaker));
  selection.value = { ...selection.value, speakerVoices: [...retained, { speaker, choice: { mode, modelKey, voiceId, profileId, ...change } }] };
}

function clearSpeakerVoice() {
  selection.value = { ...selection.value, speakerVoices: selection.value.speakerVoices.filter(entry => entry.speaker !== activeSpeaker.value) };
}

const activeChoice = computed(() => choiceFor(activeSpeaker.value));
const model = computed(() => findNodeModel(models.value, activeChoice.value.modelKey));
const voices = computed(() => model.value?.voices ?? []);
const modelKey = computed({
  get: () => model.value ? getNodeModelKey(model.value) : "",
  set: value => {
    const next = findNodeModel(models.value, value);
    setChoiceFor(activeSpeaker.value, { modelKey: value, voiceId: next?.voices?.[0]?.voice ?? "" });
  },
});
const voiceId = computed({
  get: () => activeChoice.value.voiceId || voices.value[0]?.voice || "",
  set: value => setChoiceFor(activeSpeaker.value, { voiceId: value }),
});
const mode = computed({
  get: () => activeChoice.value.mode,
  set: value => setChoiceFor(activeSpeaker.value, { mode: value }),
});
const profileId = computed({
  get: () => activeChoice.value.profileId,
  set: value => setChoiceFor(activeSpeaker.value, { profileId: value }),
});
const profileSchema = z.object({ id: z.uuid(), name: z.string().min(1), revision: z.number().int().positive() });
const enrollmentMessages = {
  available: "可从当前参考视频克隆原声音色。",
  unavailable: "此工作区暂无可用的参考音色额度，请联系管理员。",
  reserved: "参考音色额度已保留，可以重新确认后提交。",
  submitting: "参考音色登记中，可刷新查看供应商进度。",
  ready: "参考音色已就绪，可使用当前修改后的文案生成试听。",
  failed: "供应商未能完成音色登记，请联系管理员。",
  revoked: "Toonflow 已撤销对此参考音色的使用授权。",
};
const reference = computed(() => props.draft.referenceVideo);
const canEnrollReference = computed(() => !!reference.value && speakers.value.length <= 1);
const enrollment = shallowRef<z.infer<typeof enrollmentSchema>>();
const enrollmentRequest = shallowRef<AbortController>();
const loadingEnrollment = computed(() => !!enrollmentRequest.value);
const enrollmentConsent = ref(false);
const canStartEnrollment = computed(() => enrollment.value?.state === "available" || enrollment.value?.state === "reserved");
const audioAssetSchema = z.object({ path: z.string().min(1), mimeType: z.string().startsWith("audio/"), duration: z.number().finite().positive() });
const profiles = shallowRef<z.infer<typeof profileSchema>[]>([]);
const profileRequest = shallowRef<AbortController>();
const loadingProfiles = computed(() => profileRequest.value !== undefined);
const controller = shallowRef<AbortController>();
const generating = computed(() => controller.value !== undefined);
const creatingCustomVoice = ref(false);
const progress = ref("");
const error = ref("");
const selectedSegmentId = ref(preview.value?.segments[0]?.id ?? "");
const needsProfiles = computed(() => mode.value === "clone" || props.draft.segments.some(segment => choiceFor(segment.speaker ?? "").mode === "clone"));
type SegmentBinding = NonNullable<ScriptVoicePreviewSource["segments"][number]["binding"]>;

function resolveVoice(choice: ScriptVoiceChoice): SegmentBinding | undefined {
  if (choice.mode === "clone") {
    const profile = profiles.value.find(item => item.id === choice.profileId);
    if (!profile || loadingProfiles.value) return;
    return {
      providerId: "authorizedClone", modelId: profile.id, revision: profile.revision,
      voice: { type: "clone", voice: profile.id, authorized: true },
    };
  }
  const route = findNodeModel(models.value, choice.modelKey);
  const voice = choice.voiceId || route?.voices?.[0]?.voice;
  if (!route || !voice || !route.voices?.some(item => item.voice === voice)) return;
  return { ...getNodeModelIdentity(route), voice: { type: "preset", voice } };
}

const source = computed<ScriptVoicePreviewSource | undefined>(() => {
  const { draft } = props;
  const segments = draft.segments.map(({ id, text }) => ({ id, text: text.trim() }));
  if (!segments.length || segments.some(segment => !segment.text)) return;
  if (draft.segments.some(segment => segment.speaker)) {
    const bindings = draft.segments.map(segment => resolveVoice(choiceFor(segment.speaker ?? "")));
    if (bindings.some(binding => !binding)) return;
    return {
      scriptVersion: JSON.stringify([draft.revision, "speaker-voices"]),
      voice: bindings[0]!.voice,
      segments: segments.map((segment, index) => ({ ...segment, binding: bindings[index]! })),
    };
  }
  const binding = resolveVoice(selection.value);
  if (!binding) return;
  const scriptVersion = binding.voice.type === "clone"
    ? [draft.revision, binding.voice.voice, binding.revision]
    : [draft.revision, JSON.stringify([binding.providerId, binding.modelId])];
  return { scriptVersion: JSON.stringify(scriptVersion), voice: binding.voice, segments };
});

const speakerVoiceIdentity = computed(() => source.value?.segments.some(segment => segment.binding)
  ? JSON.stringify(source.value.segments.map(({ id, binding }) =>
      [id, binding?.providerId, binding?.modelId, binding?.voice.type, binding?.voice.voice, binding?.revision]))
  : "");
const speakerVoiceKey = ref("");
watch(speakerVoiceIdentity, async (identity, _, onCleanup) => {
  let obsolete = false;
  onCleanup(() => { obsolete = true; });
  speakerVoiceKey.value = "";
  if (!identity) return;
  try {
    const key = await getContentRevision(new TextEncoder().encode(identity).buffer);
    if (!obsolete) speakerVoiceKey.value = key;
  } catch (cause) {
    if (!obsolete) showError(cause);
  }
}, { immediate: true, flush: "sync" });
const selectedSegmentIndex = computed(() => preview.value?.segments.findIndex(segment => segment.id === selectedSegmentId.value) ?? -1);
const previewFile = computed(() => {
  const segment = preview.value?.segments[selectedSegmentIndex.value];
  return segment && { url: segment.path, mimeType: segment.mimeType };
});
const previewUrl = files.useFileUrl(previewFile, showError);

watch(source, (current, previous) => {
  if (JSON.stringify(current) === JSON.stringify(previous)) return;
  controller.value?.abort();
  if ((current || !loadingModels.value && !loadingProfiles.value) && (!current || !isScriptVoicePreviewCurrent(preview.value, current))) preview.value = undefined;
}, { flush: "sync" });

watch([mode, activeSpeaker], () => { error.value = ""; });
watch(needsProfiles, needed => {
  if (needed) void loadProfiles();
  else profileRequest.value?.abort();
});
watch([mode, reference, activeSpeaker, canEnrollReference], ([kind, current, speaker, canEnroll]) => {
  enrollmentRequest.value?.abort();
  enrollmentRequest.value = undefined;
  enrollment.value = undefined;
  enrollmentConsent.value = false;
  if (kind === "clone" && current && !speaker && canEnroll) void requestEnrollment("enrollmentStatus");
}, { immediate: true });

async function requestEnrollment(action: "enrollmentStatus" | "startEnrollment" | "revokeEnrollment") {
  const source = reference.value;
  const binding = getPersistence?.();
  if (!source || !binding || !canEnrollReference.value || activeSpeaker.value || loadingEnrollment.value) return;
  const current = new AbortController();
  enrollmentRequest.value = current;
  error.value = "";
  const scope = { directory: binding.directory, sourceSha256: source.revision };
  try {
    const body = action === "startEnrollment"
      ? { ...scope, sourcePath: source.path, consent: "reference-voice-volcengine-v1" }
      : action === "revokeEnrollment" ? { ...scope, id: enrollment.value?.id } : scope;
    const status = await cloneRequest(action, body, enrollmentSchema, current.signal);
    ensureCurrent(binding, current.signal);
    if (reference.value !== source) return;
    enrollment.value = status;
    if (status.state === "ready" || status.state === "revoked") {
      await loadProfiles();
      if (status.state === "ready" && profiles.value.some(profile => profile.id === status.id)) setChoiceFor("", { profileId: status.id });
    }
  } catch (value) {
    if (!current.signal.aborted) showError(value);
  } finally {
    if (enrollmentRequest.value === current) enrollmentRequest.value = undefined;
  }
}

async function useCustomProfile(profileId: string, speaker: string) {
  if (speaker && !speakers.value.includes(speaker)) return;
  const needed = needsProfiles.value;
  setChoiceFor(speaker, { mode: "clone", profileId });
  if (needed) await loadProfiles();
}

async function loadProfiles() {
  const binding = getPersistence?.();
  if (!binding) return showError(new Error("请先打开一个已保存的工作区画布"));
  profileRequest.value?.abort();
  const current = new AbortController();
  profileRequest.value = current;
  try {
    const choices = await cloneRequest("list", { directory: binding.directory }, z.array(profileSchema), current.signal);
    ensureCurrent(binding, current.signal);
    profiles.value = choices;
    if (mode.value === "clone" && !profileId.value && choices[0]) profileId.value = choices[0].id;
  } catch (value) {
    if (!current.signal.aborted) showError(value);
  } finally {
    if (profileRequest.value === current) profileRequest.value = undefined;
  }
}

function showError(value: unknown) {
  error.value = value instanceof Error ? value.message : String(value);
}

async function loadModels() {
  loadingModels.value = true;
  try {
    models.value = (await ai.getMediaModels()).filter(choice => choice.type === "audio" && choice.voices?.length);
    if (!selection.value.modelKey && models.value[0]) {
      setChoiceFor("", { modelKey: getNodeModelKey(models.value[0]), voiceId: models.value[0].voices?.[0]?.voice ?? "" });
    }
  } catch (value) {
    if (!(value instanceof Error && value.name === "AbortError")) showError(value);
  } finally {
    loadingModels.value = false;
  }
}

function ensureCurrent(binding: NodePersistenceContext, signal: AbortSignal) {
  signal.throwIfAborted();
  const current = getPersistence?.();
  if (current?.directory !== binding.directory || current.canvasPath !== binding.canvasPath) {
    throw new Error("画布或工作区已变化，请重新生成试听");
  }
}

function voiceSelectionKey() {
  const current = source.value;
  if (!current) return;
  if (speakerVoiceIdentity.value) return speakerVoiceKey.value ? `speaker-voices:${speakerVoiceKey.value}` : undefined;
  const binding = resolveVoice(selection.value);
  if (!binding) return;
  return JSON.stringify(current.voice.type === "clone"
    ? [current.voice.type, current.voice.voice, binding.revision]
    : [current.voice.type, current.voice.voice, JSON.stringify([binding.providerId, binding.modelId])]);
}

function getBatchVoice() {
  const snapshot = source.value;
  const draftRevision = props.draft.revision;
  const baseVoice = resolveVoice(selection.value);
  const binding = getPersistence?.();
  const key = voiceSelectionKey();
  const existing = preview.value;
  if (!snapshot || !binding || !id || !key || generating.value || creatingCustomVoice.value) return;
  return {
    key,
    async synthesize(segments: ScriptVoicePreviewSource["segments"], signal: AbortSignal) {
      if (voiceSelectionKey() !== key) throw new Error("音色已变化，请恢复本批次使用的音色");
      const byId = new Map(snapshot.segments.map(segment => [segment.id, segment.binding]));
      const draft = { ...snapshot, segments: segments.map(({ id, text }) => {
        if (!byId.has(id)) throw new Error("混剪稿包含未绑定音色的段落");
        const binding = byId.get(id);
        return { id, text, ...(binding ? { binding } : {}) };
      }) };
      if (existing && isScriptVoicePreviewCurrent(existing, draft)) return existing;
      if (controller.value) throw new Error("此配音节点正在生成，请稍后重试");
      signal.throwIfAborted();
      const current = new AbortController();
      const cancel = () => current.abort(signal.reason);
      signal.addEventListener("abort", cancel, { once: true });
      controller.value = current;
      progress.value = "正在为混剪生成分段配音…";
      try {
        return await synthesize(draft, baseVoice, binding, current.signal, () => {
          if (voiceSelectionKey() !== key || props.draft.revision !== draftRevision) throw new Error("文案或音色已变化，请重新生成");
        });
      } finally {
        signal.removeEventListener("abort", cancel);
        if (controller.value === current) controller.value = undefined;
      }
    },
  };
}

function currentPreview() {
  const result = preview.value;
  return source.value && isScriptVoicePreviewCurrent(result, source.value) ? result : undefined;
}

defineExpose({ voiceSelectionKey, getBatchVoice, currentPreview });

function synthesize(snapshot: ScriptVoicePreviewSource, baseVoice: SegmentBinding | undefined,
  binding: NodePersistenceContext, signal: AbortSignal, onSegment: () => void) {
  const first = snapshot.segments[0]?.binding ?? baseVoice;
  if (!first) throw new Error("请先为文案选择音色");
  return generateScriptVoicePreview(snapshot, {
    providerId: first.providerId,
    modelId: first.modelId,
    prompt: snapshot.segments[0]?.text ?? "文案配音",
    directory: binding.directory,
    outputDirectory: `assets/${id}`,
  }, async (request, segment) => {
    ensureCurrent(binding, signal);
    onSegment();
    const selected = segment.binding?.voice ?? snapshot.voice;
    if (selected.type === "clone") {
      const audio = await cloneRequest("synthesize", {
        directory: binding.directory, profileId: selected.voice,
        taskId: crypto.randomUUID(), segments: [segment.text], resultFormat: "asset",
      }, audioAssetSchema, signal);
      ensureCurrent(binding, signal);
      return audio;
    }
    const [audio] = await ai.generateAudio({ ...request, prompt: segment.text }, signal, { nodeId: id, canvasPath: binding.canvasPath });
    ensureCurrent(binding, signal);
    if (!audio || audio.mediaType !== "audio" || !audio.mimeType.startsWith("audio/")) throw new Error("生成任务未返回对应的音频结果");
    return { path: audio.path, mimeType: audio.mimeType, duration: audio.duration };
  });
}

async function generatePreview() {
  const snapshot = source.value;
  const baseVoice = resolveVoice(selection.value);
  if (generating.value || creatingCustomVoice.value || !snapshot) return;
  const binding = getPersistence?.();
  if (!binding || !id) return showError(new Error("请先打开一个已保存的工作区画布"));

  const current = new AbortController();
  const { signal } = current;
  controller.value = current;
  error.value = "";
  preview.value = undefined;
  progress.value = "正在准备分段配音…";
  let segmentNumber = 0;
  try {
    const result = await synthesize(snapshot, baseVoice, binding, signal, () => {
      progress.value = `正在生成第 ${++segmentNumber} / ${snapshot.segments.length} 段…`;
    });
    const latest = source.value;
    if (!latest || !isScriptVoicePreviewCurrent(result, latest)) throw new Error("文案或音色已变化，请重新生成试听");
    ensureCurrent(binding, signal);
    selectedSegmentId.value = result.segments[0]?.id ?? "";
    preview.value = result;
  } catch (value) {
    if (!signal.aborted) showError(value);
  } finally {
    controller.value = undefined;
  }
}

onMounted(() => {
  void loadModels();
  if (needsProfiles.value) void loadProfiles();
});
onScopeDispose(() => {
  enrollmentRequest.value?.abort();
  controller.value?.abort();
  profileRequest.value?.abort();
});
</script>

<style scoped lang="scss">
.scriptVoicePanel {
  display: grid;
  gap: 8px;

  .voiceOptions,
  .voicePlayback {
    display: flex;
    align-items: end;
    flex-wrap: wrap;
    gap: 6px;

    label {
      display: grid;
      gap: 4px;
      min-width: 0;
    }

    select,
    audio {
      max-width: 100%;
    }
  }

  p {
    margin: 0;
  }
}
</style>
