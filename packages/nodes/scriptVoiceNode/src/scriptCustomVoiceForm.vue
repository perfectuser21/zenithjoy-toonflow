<template>
  <details class="customVoiceForm">
    <summary>创建自定义音色{{ targetSpeaker ? ' · ' + targetSpeaker : '' }}</summary>
    <form v-if="customVoiceModels.length || pending" @submit.prevent="submitVoice">
      <fieldset :disabled="disabled || working || !!pending || !!submission">
        <label>
          创建方式
          <select v-model="kind" aria-label="音色创建方式">
            <option value="design">用文字设计音色</option>
            <option value="clone">克隆授权录音</option>
          </select>
        </label>
        <label>
          阿里云语音模型
          <select v-model="modelRouteId" aria-label="自定义音色语音模型" required>
            <option value="">选择支持音色创建的阿里云音频路由</option>
            <option v-for="model in customVoiceModels" :key="getNodeModelKey(model)" :value="model.routeId ?? model.modelId">
              {{ model.label }} · {{ model.providerLabel }}
            </option>
          </select>
        </label>
        <label>
          音色名称
          <input v-model.trim="name" maxlength="50" aria-label="音色名称" required />
        </label>
        <template v-if="kind === 'design'">
          <label>
            声音描述
            <textarea v-model.trim="description" maxlength="500" rows="3" aria-label="声音描述" required />
          </label>
          <label>
            试听文案（15–200 字）
            <textarea v-model.trim="previewText" minlength="15" maxlength="200" rows="2" aria-label="试听文案" required />
          </label>
        </template>
        <template v-else>
          <label>
            上传单人参考录音
            <input type="file" accept=".mp4,.wav,.mp3,.m4a,.ogg,.flac,.webm" aria-label="授权参考录音" @change="selectFile" />
          </label>
          <small v-if="!recording && referenceSample">
            {{ speaker ? '使用该说话人的识别片段' : '使用当前参考视频' }}。
          </small>
          <small v-else-if="!recording">上传最多 100 MB 的清晰单人录音，至少 5 秒。</small>
          <label class="consent">
            <input v-model="consent" type="checkbox" aria-label="同意复刻授权录音" />
            我是声音本人或已获得授权，同意将参考音频发送给阿里云用于克隆。
          </label>
        </template>
      </fieldset>
      <div class="actions">
        <button v-if="!pending && !submission" type="submit" :disabled="disabled || working || !canSubmit">
          {{ kind === 'design' ? '创建设计音色' : '克隆参考音色' }}
        </button>
        <template v-else>
          <button v-if="submission && (!status || status.state === 'reserved')" type="submit" :disabled="disabled || working">重试提交</button>
          <button type="button" :disabled="disabled || working" @click="refreshVoice">刷新状态</button>
          <button v-if="status?.state === 'reserved' && !submission" type="button" :disabled="disabled || working"
            @click="clearReserved">重新填写</button>
        </template>
      </div>
      <p v-if="working" role="status">正在处理音色…</p>
      <p v-else-if="feedback" role="status">{{ feedback }}</p>
      <p v-else-if="pending" role="status">此画布有待确认的音色，刷新状态后可继续。</p>
      <p v-if="error" role="alert">{{ error }}</p>
    </form>
    <p v-else>当前工作区尚未开放自定义音色模型。</p>
  </details>
</template>

<script setup lang="ts">
import { computed, nextTick, onScopeDispose, ref, shallowRef, watch } from "vue";
import { useNodeId } from "@vue-flow/core";
import { getNodeModelKey, type NodeMediaModel } from "@toonflow/nodes-scaffold/nodeAi";
import { useNodeFiles } from "@toonflow/nodes-scaffold/workspaceFiles";
import { useNodePersistence, type NodePersistenceContext } from "@toonflow/nodes-scaffold/nodeDocument";
import type { ScriptDraftValue } from "@toonflow/nodes-scaffold/values";
import { getContentRevision } from "@toonflow/node-shared/contentRevision";
import type { CustomVoicePending } from "./scriptVoiceState";
import { cloneRequest, enrollmentSchema } from "./voiceEnrollmentClient";

const props = defineProps<{ models: NodeMediaModel[]; draft: ScriptDraftValue; speaker: string; disabled: boolean }>();
const emit = defineEmits<{ ready: [profileId: string, speaker: string] }>();
const customVoiceModels = computed(() => props.models.filter(model => model.supportsCustomVoice === true));
const busy = defineModel<boolean>("working", { default: false });
const pending = defineModel<CustomVoicePending>("pending");
type EnrollmentState = Awaited<ReturnType<typeof requestVoice>>;
type ReferenceSample = { sourcePath: string; sourceSha256: string; start?: number; end?: number };
type Submission = {
  binding: NodePersistenceContext;
  speaker: string;
  payload: { directory: string; requestId: string; modelRouteId: string; name: string }
    & ({ kind: "design"; description: string; previewText: string } | ({ kind: "clone"; consent: "authorized-reference-audio-v1" } & ReferenceSample));
};

const id = useNodeId();
const getPersistence = useNodePersistence();
const files = useNodeFiles();
const kind = ref<"design" | "clone">("design");
const modelRouteId = ref("");
const name = ref("");
const description = ref("");
const previewText = ref("");
const consent = ref(false);
const recording = shallowRef<File>();
const request = shallowRef<AbortController>();
const working = computed(() => request.value !== undefined);
const status = shallowRef<EnrollmentState>();
const submission = shallowRef<Submission>();
const targetSpeaker = computed(() => pending.value?.speaker ?? submission.value?.speaker ?? props.speaker);
watch(working, value => { busy.value = value; }, { flush: "sync" });
const error = ref("");
const feedback = ref("");
const maxSampleBytes = 100 * 1024 * 1024;

const referenceSample = computed<ReferenceSample | undefined>(() => {
  const video = props.draft.referenceVideo;
  if (!video) return;
  const source = { sourcePath: video.path, sourceSha256: video.revision };
  const labeled = props.draft.segments.filter(segment => segment.speaker);
  if (!props.speaker && !labeled.length) return source;
  const speaker = props.speaker || (labeled.length === props.draft.segments.length
    && labeled.every(segment => segment.speaker === labeled[0]?.speaker) ? labeled[0]?.speaker : "");
  if (!speaker) return;
  const range = labeled.filter(segment => segment.speaker === speaker)
    .flatMap(segment => segment.sourceAudioRange && segment.sourceAudioRange.end - segment.sourceAudioRange.start >= 5
      ? [segment.sourceAudioRange] : [])
    .sort((left, right) => right.end - right.start - (left.end - left.start))[0];
  return range ? { ...source, start: range.start, end: Math.min(range.end, range.start + 25) } : undefined;
});

watch([() => props.speaker, () => props.draft.referenceVideo], () => {
  if (!submission.value) consent.value = false;
});
const canSubmit = computed(() => !!(name.value
  && customVoiceModels.value.some(model => (model.routeId ?? model.modelId) === modelRouteId.value) &&
  (kind.value === "design" ? description.value && previewText.value.length >= 15 && previewText.value.length <= 200
    : consent.value && (recording.value || referenceSample.value))));

function selectFile(event: Event) {
  if (!(event.currentTarget instanceof HTMLInputElement)) return;
  error.value = "";
  recording.value = undefined;
  const selected = event.currentTarget.files?.[0];
  if (!selected) return;
  if (!selected.size || selected.size > maxSampleBytes || !/\.(mp4|wav|mp3|m4a|ogg|flac|webm)$/i.test(selected.name)) {
    error.value = "请选择 100 MB 以内的 MP4、WAV、MP3、M4A、OGG、FLAC 或 WEBM 录音";
    event.currentTarget.value = "";
    return;
  }
  recording.value = selected;
}

function ensureScope(binding: NodePersistenceContext, signal: AbortSignal) {
  signal.throwIfAborted();
  const latest = getPersistence?.();
  if (latest?.directory !== binding.directory || latest.canvasPath !== binding.canvasPath) {
    throw new Error("画布或工作区已变化，请重新创建音色");
  }
}

function requestVoice(action: "startEnrollment" | "enrollmentStatus", body: unknown, signal: AbortSignal) {
  return cloneRequest(action, body, enrollmentSchema, signal);
}

async function updateStatus(value: EnrollmentState, target: string, binding: NodePersistenceContext) {
  status.value = value;
  if (value.state === "reserved" || value.state === "submitting" || value.state === "available") {
    feedback.value = value.state === "reserved" ? "音色已预留，可以继续提交。" : "音色正在处理中，可以刷新状态。";
    return;
  }
  pending.value = undefined;
  submission.value = undefined;
  if (value.state === "ready") {
    feedback.value = "音色已保存，可使用它生成分段试听。";
    consent.value = false;
    emit("ready", value.id, target);
  } else {
    feedback.value = "";
    error.value = "音色创建未完成，请检查模型、授权和录音后重试。";
  }
  await nextTick();
  await binding.save();
}

async function withRequest(run: (signal: AbortSignal) => Promise<void>) {
  if (working.value || props.disabled) return;
  error.value = "";
  const controller = new AbortController();
  request.value = controller;
  try {
    await run(controller.signal);
  } catch (cause) {
    if (!controller.signal.aborted) error.value = cause instanceof Error ? cause.message : "创建音色失败";
  } finally {
    if (request.value === controller) request.value = undefined;
  }
}

async function submitVoice() {
  await withRequest(async signal => {
    let current = submission.value;
    if (!current) {
      if (pending.value) return;
      const binding = getPersistence?.();
      if (!binding || !id) throw new Error("请先打开一个已保存的工作区画布");
      if (!canSubmit.value) return;
      feedback.value = "";
      status.value = undefined;
      const speaker = props.speaker;
      const scope = { directory: binding.directory, requestId: crypto.randomUUID(), modelRouteId: modelRouteId.value, name: name.value };
      let payload: Submission["payload"];
      if (kind.value === "design") {
        payload = { ...scope, kind: "design", description: description.value, previewText: previewText.value };
      } else {
        const file = recording.value;
        let sample = referenceSample.value;
        if (file) {
          const sourceSha256 = await getContentRevision(await file.arrayBuffer());
          ensureScope(binding, signal);
          const sourcePath = await files.uploadFile(id, file, { signal });
          sample = { sourcePath, sourceSha256 };
        }
        if (!sample) throw new Error("请提供能确认说话人的授权参考录音");
        payload = { ...scope, ...sample, kind: "clone", consent: "authorized-reference-audio-v1" };
      }
      current = { binding, speaker, payload };
      submission.value = current;
    }
    ensureScope(current.binding, signal);
    pending.value = { requestId: current.payload.requestId, speaker: current.speaker };
    await nextTick();
    await current.binding.save();
    ensureScope(current.binding, signal);
    const result = await requestVoice("startEnrollment", current.payload, signal);
    ensureScope(current.binding, signal);
    await updateStatus(result, current.speaker, current.binding);
  });
}

async function refreshVoice() {
  await withRequest(async signal => {
    const current = pending.value;
    const binding = submission.value?.binding ?? getPersistence?.();
    if (!current || !binding) return;
    ensureScope(binding, signal);
    const result = await requestVoice("enrollmentStatus", {
      kind: "custom", directory: binding.directory, requestId: current.requestId,
    }, signal);
    ensureScope(binding, signal);
    await updateStatus(result, current.speaker, binding);
  });
}

async function clearReserved() {
  await withRequest(async () => {
    const binding = getPersistence?.();
    if (!binding || status.value?.state !== "reserved" || submission.value) return;
    pending.value = undefined;
    status.value = undefined;
    feedback.value = "";
    await nextTick();
    await binding.save();
  });
}

onScopeDispose(() => request.value?.abort());
</script>

<style scoped lang="scss">
.customVoiceForm {
  summary { cursor: pointer; }
  form, fieldset, label { display: grid; gap: 6px; }
  form { margin-top: 8px; }
  fieldset { min-width: 0; margin: 0; padding: 0; border: 0; }
  select, input, textarea { min-width: 0; }
  .actions, .consent { display: flex; gap: 6px; }
  p { margin: 0; }
  [role="alert"] { color: var(--el-color-danger); }
}
</style>
