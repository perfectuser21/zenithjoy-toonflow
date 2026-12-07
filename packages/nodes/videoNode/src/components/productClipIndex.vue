<template>
  <el-dialog v-model="visible" title="识别产品素材" width="460px" appendToBody>
    <el-form labelPosition="top" @submit.prevent="indexClips">
      <el-form-item label="产品">
        <el-input v-model="productId" maxlength="120" placeholder="例如 爆炸盐" :disabled="busy" />
      </el-form-item>
      <el-form-item label="画面识别模型">
        <el-select v-model="modelKey" :disabled="busy">
          <el-option v-for="model in models" :key="getNodeModelKey(model)" :label="model.label" :value="getNodeModelKey(model)" />
        </el-select>
      </el-form-item>
      <p v-if="status" role="status">{{ status }}</p>
      <p v-if="error" role="alert">{{ error }}</p>
      <el-button v-if="busy" @click="request?.abort()">停止识别</el-button>
      <el-button v-else type="primary" nativeType="submit" :disabled="!productId.trim() || !modelKey">识别并入库</el-button>
    </el-form>
  </el-dialog>
</template>

<script setup lang="ts">
import { onScopeDispose, ref, shallowRef, watch } from "vue";
import { ElButton, ElDialog, ElForm, ElFormItem, ElInput, ElOption, ElSelect } from "element-plus";
import { z, type NodeMediaValue } from "@toonflow/nodes-scaffold/runtime";
import { getNodeModelIdentity, getNodeModelKey, preferredCreativeTextModel, useNodeAi, type NodeAiModel } from "@toonflow/nodes-scaffold/nodeAi";
import { useNodePersistence } from "@toonflow/nodes-scaffold/nodeDocument";

const props = defineProps<{ file: NodeMediaValue }>();
const visible = defineModel<boolean>({ required: true });
const getPersistence = useNodePersistence();
const ai = useNodeAi();
const models = shallowRef<NodeAiModel[]>([]);
const modelKey = ref("");
const productId = ref("");
const busy = ref(false);
const status = ref("");
const error = ref("");
let request: AbortController | undefined;

const shotSchema = z.object({ startMs: z.number(), endMs: z.number(), sampleMs: z.number() });
const analysisSchema = z.object({ sourceRevision: z.string(), shots: z.array(shotSchema) });
const tagSchema = z.object({
  description: z.string().trim().min(1).max(300),
  tags: z.array(z.string().trim().min(1).max(40)).min(1).max(8),
});
const indexedSchema = z.object({ clips: z.array(z.object({ id: z.string() })) });

onScopeDispose(() => request?.abort());
watch(() => props.file.url, () => request?.abort(), { flush: "sync" });
watch(visible, open => { if (open) void loadModels(); else request?.abort(); }, { immediate: true });

async function loadModels() {
  try {
    const available = await ai.getModels();
    models.value = available;
    const preferred = available.find(model => model.modelId === "qwen3.7-plus")
      ?? preferredCreativeTextModel(available) ?? available[0];
    if (!modelKey.value && preferred) modelKey.value = getNodeModelKey(preferred);
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : "无法加载画面识别模型";
  }
}

async function fileRequest(route: string, body: Record<string, unknown>, signal: AbortSignal) {
  const response = await fetch(`/api/workspaces/files/${route}`, {
    method: "POST", signal, headers: { "Content-Type": "application/json", "x-toonflow-workspace": "1" },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    const details = z.object({ message: z.string() }).safeParse(await response.json().catch(() => undefined));
    throw new Error(details.success ? details.data.message : `素材处理失败（HTTP ${response.status}）`);
  }
  return response;
}

async function base64Frame(response: Response) {
  const bytes = new Uint8Array(await response.arrayBuffer());
  const pieces: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    pieces.push(String.fromCharCode(...bytes.subarray(offset, offset + 8192)));
  }
  return btoa(pieces.join(""));
}

async function indexClips() {
  const product = productId.value.trim();
  const model = models.value.find(model => getNodeModelKey(model) === modelKey.value);
  const persistence = getPersistence?.();
  if (!product || !model || !persistence || request) return;
  const source = { directory: persistence.directory, path: props.file.url };
  const controller = request = new AbortController();
  const { signal } = controller;
  busy.value = true;
  error.value = "";
  status.value = "正在检测镜头边界";
  let saved = 0;
  try {
    const identified = await fileRequest("analyzeProductVideo", source, signal);
    const analysis = z.object({ data: analysisSchema }).parse(await identified.json()).data;
    const clips = [];
    for (const [index, shot] of analysis.shots.entries()) {
      status.value = `正在识别第 ${index + 1} / ${analysis.shots.length} 段素材`;
      const frame = await fileRequest("productVideoFrame", { ...source, sampleMs: shot.sampleMs }, signal);
      const answer = await ai.generate({
        ...getNodeModelIdentity(model), signal,
        images: [{ type: "image", mimeType: "image/png", data: await base64Frame(frame) }],
        systemPrompt: "你在为广告剪辑标注一帧实际画面。只返回 JSON 对象，包含 description 和 tags。用中文描述可见人物、动作、物品、镜头和能支持的产品卖点。不要推定没有显示的产品成分、效果或承诺。tags 包含一到八个简短标签，description 最多三百字。",
        prompt: `产品名称：${product}。请识别这段产品素材的画面。`,
      });
      const tags = tagSchema.parse(JSON.parse(answer.text.trim().replace(/^```(?:json)?\s*|\s*```$/gi, "")));
      clips.push({ startMs: shot.startMs, endMs: shot.endMs, ...tags });
    }
    for (let offset = 0; offset < clips.length; offset += 80) {
      const stored = await fileRequest("indexProductClips", {
        ...source, productId: product, sourceRevision: analysis.sourceRevision, clips: clips.slice(offset, offset + 80),
      }, signal);
      const result = z.object({ data: indexedSchema }).parse(await stored.json()).data;
      saved += result.clips.length;
      status.value = `已将 ${saved} / ${clips.length} 段素材存入「${product}」`;
    }
  } catch (cause) {
    if (signal.aborted) status.value = saved ? `已停止，已入库 ${saved} 段素材` : "已停止素材识别";
    else {
      status.value = saved ? `已有 ${saved} 段素材入库，可重试剩余素材` : "";
      error.value = cause instanceof z.ZodError || cause instanceof SyntaxError ? "识别模型未返回有效标签，请换一个支持图片输入的模型再试"
        : cause instanceof Error ? cause.message : "素材识别未完成";
    }
  } finally {
    request = undefined;
    busy.value = false;
  }
}
</script>
