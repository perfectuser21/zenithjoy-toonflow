<template>
  <section class="scriptVoicePanel" aria-label="文案配音">
    <div class="voiceOptions">
      <label>
        配音方式
        <select v-model="mode" aria-label="配音方式" :disabled="generating">
          <option value="preset">预设音色</option>
          <option value="design">描述创建音色</option>
          <option value="clone">授权克隆音色</option>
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
      <template v-else-if="mode === 'design'">
        <label>
          配音模型
          <select v-model="modelKey" aria-label="音色设计模型" :disabled="generating || designing">
            <option value="">选择阿里云配音模型</option>
            <option v-for="choice in designModels" :key="getNodeModelKey(choice)" :value="getNodeModelKey(choice)">
              {{ choice.label }} · {{ choice.providerLabel }}
            </option>
          </select>
        </label>
        <label>
          音色描述
          <textarea v-model="designDescription" aria-label="音色描述" maxlength="500" :disabled="generating || designing" />
        </label>
        <button type="button" :disabled="generating || designing || !canDesignVoice" @click="createDesignedVoice">{{ designing ? "正在创建…" : "创建并保存音色" }}</button>
        <span v-if="designVoiceId" role="status">音色已保存，可在改稿后复用。</span>
      </template>
      <label v-else>
        授权克隆音色
        <select v-model="profileId" aria-label="授权克隆音色" :disabled="generating || loadingProfiles">
          <option value="">选择授权克隆音色</option>
          <option v-for="profile in profiles" :key="profile.id" :value="profile.id">{{ profile.name }}</option>
        </select>
      </label>
      <button type="button" :disabled="generating || !source" @click="generatePreview">生成分段试听</button>
      <button v-if="generating" type="button" @click="controller?.abort()">停止生成试听</button>
    </div>

    <p v-if="mode === 'preset' && !loadingModels && !models.length && !error" role="status">当前没有可用的预设音色。请在模型设置中配置，或联系管理员开通。</p>
    <p v-if="mode === 'clone' && !loadingProfiles && !profiles.length && !error" role="status">这个工作区暂无可用的授权克隆音色。</p>
    <p v-if="mode === 'clone' && !reference && !profiles.length && !error" role="status">要登记原声音色，请连接已上传的 100 MB 以内的 MP4 参考视频。</p>
    <div v-if="mode === 'clone' && reference" class="voicePlayback" aria-label="参考视频音色">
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
    <p v-if="generating" role="status">{{ progress }}</p>
    <p v-if="error" role="alert">{{ error }}</p>

    <div v-if="preview" class="voicePlayback">
      <label>
        分段试听
        <select v-model="selectedSegmentId" aria-label="分段试听">
          <option v-for="(segment, index) in preview.segments" :key="segment.id" :value="segment.id">
            第 {{ index + 1 }} 段 · {{ segment.duration.toFixed(2) }} 秒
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
  getNodeModelIdentity, getNodeModelKey, useNodeAi, useNodeModelSelection, type NodeMediaModel,
} from "@toonflow/nodes-scaffold/nodeAi";
import { useNodeFiles } from "@toonflow/nodes-scaffold/workspaceFiles";
import { useNodePersistence, type NodePersistenceContext } from "@toonflow/nodes-scaffold/nodeDocument";
import {
  generateScriptVoicePreview, isScriptVoicePreviewCurrent, type ScriptVoicePreview, type ScriptVoicePreviewSource,
} from "@toonflow/node-audio-generation/scriptVoicePreview";
import type { ScriptDraftValue } from "@toonflow/nodes-scaffold/values";
import type { ScriptVoiceSelection } from "./scriptVoiceState";

const props = defineProps<{ draft: ScriptDraftValue }>();
const preview = defineModel<ScriptVoicePreview>("preview");
const selection = defineModel<ScriptVoiceSelection>("selection", { required: true });
const id = useNodeId();
const getPersistence = useNodePersistence();
const files = useNodeFiles();
const ai = useNodeAi({ onModelsChanged: loadModels });
const models = shallowRef<NodeMediaModel[]>([]);
const loadingModels = ref(true);
const modelKey = computed({ get: () => selection.value.modelKey, set: modelKey => {
  selection.value = { ...selection.value, modelKey, ...(selection.value.mode === "design" ? { designVoiceId: "" } : {}) };
} });
const voiceId = computed({ get: () => selection.value.voiceId, set: voiceId => { selection.value = { ...selection.value, voiceId }; } });
const mode = computed({ get: () => selection.value.mode, set: mode => { selection.value = { ...selection.value, mode }; } });
const profileId = computed({ get: () => selection.value.profileId, set: profileId => { selection.value = { ...selection.value, profileId }; } });
const designDescription = computed({ get: () => selection.value.designDescription, set: designDescription => { selection.value = { ...selection.value, designDescription, designVoiceId: "" }; } });
const designVoiceId = computed({ get: () => selection.value.designVoiceId, set: designVoiceId => { selection.value = { ...selection.value, designVoiceId }; } });
const designing = ref(false);
const profileSchema = z.object({ id: z.uuid(), name: z.string().min(1), revision: z.number().int().positive() });
const enrollmentSchema = z.discriminatedUnion("state", [
  z.object({ state: z.enum(["available", "unavailable"]), id: z.never().optional() }),
  z.object({ state: z.enum(["reserved", "submitting", "ready", "failed", "revoked"]), id: z.uuid() }),
]);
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
const enrollment = shallowRef<z.infer<typeof enrollmentSchema>>();
const enrollmentRequest = shallowRef<AbortController>();
const loadingEnrollment = computed(() => !!enrollmentRequest.value);
const enrollmentConsent = ref(false);
const canStartEnrollment = computed(() => enrollment.value?.state === "available" || enrollment.value?.state === "reserved");
const audioAssetSchema = z.object({ path: z.string().min(1), mimeType: z.string().startsWith("audio/"), duration: z.number().finite().positive() });
const profiles = shallowRef<z.infer<typeof profileSchema>[]>([]);
const activeProfile = computed(() => profiles.value.find(profile => profile.id === profileId.value));
const profileRequest = shallowRef<AbortController>();
const loadingProfiles = computed(() => profileRequest.value !== undefined);
const controller = shallowRef<AbortController>();
const generating = computed(() => controller.value !== undefined);
const progress = ref("");
const error = ref("");
const selectedSegmentId = ref(preview.value?.segments[0]?.id ?? "");
const model = useNodeModelSelection(models, modelKey);
const voices = computed(() => model.value?.voices ?? []);
const designModels = computed(() => models.value.filter(choice =>
  ["qwen-audio-3.1-tts-plus", "qwen-audio-3.1-tts-flash"].includes(choice.modelId)));
const canDesignVoice = computed(() => !!model.value && designModels.value.includes(model.value)
  && designDescription.value.trim().length > 0 && designDescription.value.trim().length <= 500);
const source = computed<ScriptVoicePreviewSource | undefined>(() => {
  const choice = model.value;
  const { draft } = props;
  const segments = draft.segments.map(segment => ({ id: segment.id, text: segment.text.trim() }));
  if (!segments.length || segments.some(segment => !segment.text)) return;
  const version = [draft.revision];
  if (mode.value === "clone") {
    const profile = activeProfile.value;
    if (!profile || loadingProfiles.value) return;
    return {
      scriptVersion: JSON.stringify([...version, profile.id, profile.revision]),
      voice: { type: "clone", voice: profile.id, authorized: true },
      segments,
    };
  }
  if (mode.value === "design") {
    if (!choice || !designModels.value.includes(choice) || !designVoiceId.value.startsWith(`${choice.modelId}-vd-`)) return;
    return {
      scriptVersion: JSON.stringify([...version, getNodeModelKey(choice), designVoiceId.value]),
      voice: { type: "preset", voice: designVoiceId.value },
      segments,
    };
  }
  if (!choice || !voices.value.some(voice => voice.voice === voiceId.value)) return;
  return {
    scriptVersion: JSON.stringify([...version, getNodeModelKey(choice)]),
    voice: { type: "preset", voice: voiceId.value },
    segments,
  };
});
const selectedSegmentIndex = computed(() => preview.value?.segments.findIndex(segment => segment.id === selectedSegmentId.value) ?? -1);
const previewFile = computed(() => {
  const segment = preview.value?.segments[selectedSegmentIndex.value];
  return segment && { url: segment.path, mimeType: segment.mimeType };
});
const previewUrl = files.useFileUrl(previewFile, showError);

watch(voices, (choices, previous) => {
  if (choices === previous || choices.some(voice => voice.voice === voiceId.value)) return;
  voiceId.value = choices[0]?.voice ?? "";
}, { flush: "sync" });

watch(source, (current, previous) => {
  if (JSON.stringify(current) === JSON.stringify(previous)) return;
  controller.value?.abort();
  if ((current || !loadingModels.value && !loadingProfiles.value) && (!current || !isScriptVoicePreviewCurrent(preview.value, current))) preview.value = undefined;
}, { flush: "sync" });

watch(mode, kind => {
  error.value = "";
  if (kind === "clone") void loadProfiles();
  else profileRequest.value?.abort();
});

async function createDesignedVoice() {
  const choice = model.value;
  const binding = getPersistence?.();
  if (!choice || !canDesignVoice.value || designing.value) return;
  if (!binding) return showError(new Error("请先打开一个已保存的工作区画布"));
  const previewText = props.draft.segments.map(segment => segment.text.trim()).filter(Boolean).join(" ").slice(0, 200);
  if (previewText.length < 15) return showError(new Error("用于创建音色的文案至少需要 15 个字符"));
  designing.value = true;
  error.value = "";
  try {
    const response = await fetch("/api/ai/media/voiceDesign/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ directory: binding.directory, providerId: choice.providerId, modelId: choice.modelId,
        description: designDescription.value.trim(), previewText }),
    });
    const envelope = z.object({ data: z.object({ voiceId: z.string().min(1) }).optional(), message: z.string().optional() }).safeParse(await response.json());
    if (!response.ok || !envelope.success || !envelope.data.data) throw new Error(envelope.success && envelope.data.message || "无法创建描述音色");
    designVoiceId.value = envelope.data.data.voiceId;
  } catch (value) {
    showError(value);
  } finally {
    designing.value = false;
  }
}
watch([mode, reference], ([kind, current]) => {
  enrollmentRequest.value?.abort();
  enrollmentRequest.value = undefined;
  enrollment.value = undefined;
  enrollmentConsent.value = false;
  if (kind === "clone" && current) void requestEnrollment("enrollmentStatus");
}, { immediate: true });

async function cloneRequest<T>(path: string, body: unknown, schema: z.ZodType<T>, signal: AbortSignal): Promise<T> {
  const response = await fetch("/api/ai/media/voiceClone/" + path, {
    method: "POST", signal,
    headers: { "Content-Type": "application/json", "x-toonflow-workspace": "1" },
    body: JSON.stringify(body),
  });
  const envelope = z.object({ data: schema.optional(), message: z.string().optional() }).safeParse(await response.json());
  if (!response.ok || !envelope.success || envelope.data.data === undefined) {
    throw new Error(envelope.success && envelope.data.message || "无法使用授权克隆音色");
  }
  return envelope.data.data;
}

async function requestEnrollment(action: "enrollmentStatus" | "startEnrollment" | "revokeEnrollment") {
  const source = reference.value;
  const binding = getPersistence?.();
  if (!source || !binding || loadingEnrollment.value) return;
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
    if (status.state === "ready" || status.state === "revoked") await loadProfiles(status.state === "ready" ? status.id : undefined);
  } catch (value) {
    if (!current.signal.aborted) showError(value);
  } finally {
    if (enrollmentRequest.value === current) enrollmentRequest.value = undefined;
  }
}

async function loadProfiles(preferredId?: string) {
  const binding = getPersistence?.();
  if (!binding) return showError(new Error("请先打开一个已保存的工作区画布"));
  profileRequest.value?.abort();
  const current = new AbortController();
  profileRequest.value = current;
  profiles.value = [];
  profileId.value = "";
  try {
    const choices = await cloneRequest("list", { directory: binding.directory }, z.array(profileSchema), current.signal);
    ensureCurrent(binding, current.signal);
    profiles.value = choices;
    profileId.value = choices.find(profile => profile.id === preferredId)?.id ?? choices[0]?.id ?? "";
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
    if (!modelKey.value && models.value[0]) modelKey.value = getNodeModelKey(models.value[0]);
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
  return JSON.stringify(current.voice.type === "clone"
    ? [current.voice.type, current.voice.voice, activeProfile.value?.revision]
    : [current.voice.type, current.voice.voice, modelKey.value]);
}

function getBatchVoice() {
  const snapshot = source.value;
  const draftRevision = props.draft.revision;
  const choice = model.value;
  const binding = getPersistence?.();
  const key = voiceSelectionKey();
  const existing = preview.value;
  if (!snapshot || !binding || !id || !key || generating.value) return;
  return {
    key,
    async synthesize(segments: ScriptVoicePreviewSource["segments"], signal: AbortSignal) {
      if (voiceSelectionKey() !== key) throw new Error("音色已变化，请恢复本批次使用的音色");
      const draft = { ...snapshot, segments };
      if (existing && isScriptVoicePreviewCurrent(existing, draft)) return existing;
      if (controller.value) throw new Error("此配音节点正在生成，请稍后重试");
      signal.throwIfAborted();
      const current = new AbortController();
      const cancel = () => current.abort(signal.reason);
      signal.addEventListener("abort", cancel, { once: true });
      controller.value = current;
      progress.value = "正在为混剪生成分段配音…";
      try {
        return await synthesize(draft, choice, binding, current.signal, () => {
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

function synthesize(snapshot: ScriptVoicePreviewSource, choice: NodeMediaModel | undefined,
  binding: NodePersistenceContext, signal: AbortSignal, onSegment: () => void) {
  return generateScriptVoicePreview(snapshot, {
    ...(choice ? getNodeModelIdentity(choice) : { providerId: "authorizedClone", modelId: snapshot.voice.voice }),
    prompt: snapshot.segments[0]?.text ?? "文案配音",
    directory: binding.directory,
    outputDirectory: `assets/${id}`,
  }, async (request, segment) => {
    ensureCurrent(binding, signal);
    onSegment();
    if (snapshot.voice.type === "clone") {
      const audio = await cloneRequest("synthesize", {
        directory: binding.directory, profileId: snapshot.voice.voice,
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
  const choice = model.value;
  const snapshot = source.value;
  if (generating.value || !snapshot || (snapshot.voice.type === "preset" && !choice)) return;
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
    const result = await synthesize(snapshot, choice, binding, signal, () => {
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
  if (mode.value === "clone") void loadProfiles(profileId.value);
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
    textarea,
    audio {
      max-width: 100%;
    }
  }

  p {
    margin: 0;
  }
}
</style>
