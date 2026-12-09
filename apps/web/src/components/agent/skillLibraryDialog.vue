<template>
  <el-dialog v-model="visible" title="技能库" width="min(1020px, calc(100vw - 32px))" alignCenter appendToBody :beforeClose="close">
    <div class="library">
      <aside class="browser">
        <nav class="scopes" aria-label="技能范围">
          <button
            v-for="(label, scope) in scopeLabels" :key="scope" type="button" class="scope"
            :aria-pressed="activeScope === scope" :disabled="busy || reading"
            @click="selectScope(scope)">{{ label }}</button>
        </nav>
        <div v-if="canCreate" class="actions">
          <el-button size="small" :disabled="busy || reading" @click="startDraft()">新建技能</el-button>
          <el-button size="small" :disabled="busy || reading" @click="fileInput?.click()">导入 SKILL.md</el-button>
          <input ref="fileInput" type="file" accept=".md,text/markdown" hidden @change="importFile" />
        </div>
        <p v-if="listLoading" class="muted" role="status">正在加载技能…</p>
        <div v-else-if="listError" class="muted" role="alert">
          <p>{{ listError }}</p>
          <el-button size="small" :disabled="busy" @click="refreshList()">重试</el-button>
        </div>
        <p v-else-if="!scopeItems.length" class="muted">暂无技能</p>
        <ul v-else class="skills" aria-label="技能列表">
          <li v-for="item in scopeItems" :key="item.id">
            <button
              type="button" class="skill" :aria-pressed="selectionId === item.id"
              :disabled="busy || reading" @click="selectSkill(item.id)">
              <strong>{{ item.name }}</strong>
              <span>{{ item.archived ? "已归档" : item.description }}</span>
            </button>
          </li>
        </ul>
      </aside>

      <section class="detail" aria-label="技能详情" :aria-busy="reading || busy">
        <p v-if="error" class="error" role="alert">{{ error }}</p>
        <p v-if="reading" class="muted" role="status">正在读取技能…</p>
        <template v-else-if="draft">
          <h2>{{ draft.mode === "edit" ? "编辑技能" : draft.mode === "import" ? "导入技能" : "新建技能" }}</h2>
          <p class="muted">{{ scopeLabels[draft.scope] }}<template v-if="draft.mode === 'edit'"> · 版本 {{ draft.version }}</template></p>
          <el-form v-if="draft.mode === 'create'" labelPosition="top" :disabled="busy" @submit.prevent="save">
            <el-form-item label="技能名称">
              <el-input v-model="draft.name" maxlength="64" placeholder="例如 pain-points" aria-label="技能名称" />
            </el-form-item>
            <el-form-item label="用途">
              <el-input v-model="draft.description" aria-label="用途" />
            </el-form-item>
            <el-form-item label="指令">
              <el-input v-model="draft.instructions" type="textarea" :rows="7" aria-label="指令" />
            </el-form-item>
            <el-form-item label="运行结果">
              <select v-model="draft.outputKind" class="outputKind" :disabled="busy" aria-label="运行结果">
                <option value="auto">由 AI 自动编排</option>
                <option value="text">文本卡片</option>
                <option value="image">直接出图</option>
              </select>
            </el-form-item>
            <el-form-item v-if="draft.outputKind !== 'auto'" :label="draft.outputKind === 'image' ? '图片卡片标题' : '画布输出卡片（每行一个标题）'">
              <el-input v-model="draft.outputTitles" type="textarea" :rows="draft.outputKind === 'image' ? 1 : 3"
                :placeholder="draft.outputKind === 'image' ? '生成图片' : '文本结果'" aria-label="画布输出卡片" />
            </el-form-item>
          </el-form>
          <label v-else class="markdownLabel">
            SKILL.md
            <textarea v-model="draft.content" class="markdownInput" rows="16" :disabled="busy" :spellcheck="false" />
          </label>
          <div class="actions">
            <el-button type="primary" :loading="busy" :disabled="!draftContent.trim() || !dirty" @click="save">保存技能</el-button>
            <el-button :disabled="busy" @click="cancelDraft">取消</el-button>
          </div>
        </template>
        <template v-else-if="detail">
          <h2>{{ detail.item.name }}</h2>
          <p class="muted">{{ scopeLabels[detail.item.scope] }} · 版本 {{ detail.item.version }}<template v-if="detail.item.archived"> · 已归档</template></p>
          <p class="description">{{ detail.item.description }}</p>
          <div class="actions">
            <el-button v-if="detail.item.editable && !detail.item.archived" :disabled="busy" size="small" @click="startEditing">编辑</el-button>
            <el-button :disabled="busy" size="small" @click="download">导出 SKILL.md</el-button>
            <el-button v-if="detail.item.canArchive && !detail.item.archived" :disabled="busy" size="small" @click="archive">归档</el-button>
          </div>
          <pre class="preview" tabindex="0" aria-label="SKILL.md 预览">{{ detail.content }}</pre>
          <div v-if="canPublish" class="actions">
            <el-select v-model="publishTarget" placeholder="选择团队或组织" aria-label="共享范围" :disabled="busy" class="target">
              <el-option v-for="target in targets" :key="targetKey(target)" :value="targetKey(target)" :label="`${scopeLabels[target.scope]} · ${target.label}`" />
            </el-select>
            <el-button :disabled="!publishTarget || busy" @click="publish">共享</el-button>
          </div>
          <div v-if="canLoad" class="canvas">
            <el-input v-model="sourceText" type="textarea" :rows="3" maxlength="16000" :disabled="busy" placeholder="可选，粘贴要处理的文案" aria-label="要处理的文案" />
            <el-button type="primary" :loading="busy" @click="loadCanvas">加入画布</el-button>
          </div>
          <p v-else-if="canvasId && !detail.item.canvasCompatible && !detail.item.archived" class="muted">在 SKILL.md 中选择自动编排或声明固定输出卡片后，即可加入画布。</p>
        </template>
        <p v-else-if="!error" class="muted">选择技能查看内容</p>
      </section>
    </div>
  </el-dialog>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from "vue";
import { ElMessageBox } from "element-plus";
import { librarySkillCanvasSchema, type LibrarySkillCanvas } from "@toonflow/tool-canvas/runtime";
import http from "@/lib/http";

const scopeLabels = { personal: "我的", project: "项目", team: "团队", organization: "组织" };
type Scope = keyof typeof scopeLabels;
type EditableScope = "personal" | "project";
type LibraryItem = {
  id: string;
  name: string;
  description: string;
  scope: Scope;
  version: string;
  editable: boolean;
  canArchive: boolean;
  archived: boolean;
  canvasCompatible: boolean;
};
type PublishTarget = { scope: "team" | "organization"; organizationId: string; teamId?: string; label: string };
type LibraryDetail = { item: LibraryItem; content: string };
type Draft =
  | { mode: "create"; scope: EditableScope; name: string; description: string; instructions: string; outputTitles: string; outputKind: NonNullable<LibrarySkillCanvas["canvasOutputKind"]> }
  | { mode: "import"; scope: EditableScope; content: string }
  | { mode: "edit"; scope: Scope; id: string; version: string; content: string; original: string };
type LibraryApi = {
  list: { payload: undefined; result: { items: LibraryItem[]; targets: PublishTarget[]; canManageProject: boolean } };
  read: { payload: { id: string }; result: LibraryDetail };
  save: {
    payload: { id: string; version: string; content: string } | { scope: EditableScope; content: string };
    result: { item: LibraryItem };
  };
  archive: { payload: { id: string; version: string }; result: { item: LibraryItem } };
  publish: { payload: { id: string; version: string; target: Omit<PublishTarget, "label"> }; result: { item: LibraryItem } };
  load: { payload: { id: string; version: string }; result: { skill: unknown } };
};

const props = defineProps<{
  directory: string;
  canvasId?: string;
  loadIntoCanvas?: (skill: LibrarySkillCanvas, target: { directory: string; canvasId: string }) => Promise<void>;
}>();
const visible = defineModel<boolean>({ required: true });
const emit = defineEmits<{ projectChanged: [] }>();
const activeScope = ref<Scope>("personal");
const items = ref<LibraryItem[]>([]);
const targets = ref<PublishTarget[]>([]);
const canManageProject = ref(false);
const detail = ref<LibraryDetail>();
const selectionId = ref("");
const draft = ref<Draft>();
const sourceText = ref("");
const publishTarget = ref("");
const fileInput = ref<HTMLInputElement>();
const reading = ref(false);
const busy = ref(false);
const listLoading = ref(false);
const listError = ref("");
const error = ref("");
const confirming = ref(false);
const directory = props.directory;
const session = new AbortController();
const scopeItems = computed(() => items.value.filter(item => item.scope === activeScope.value).sort((left, right) => Number(left.archived) - Number(right.archived)));
const canCreate = computed(() => activeScope.value === "personal" || (activeScope.value === "project" && canManageProject.value));
const canPublish = computed(() => detail.value?.item.scope === "personal" && detail.value.item.editable && !detail.value.item.archived && targets.value.length > 0);
const canLoad = computed(() => props.canvasId && props.loadIntoCanvas && detail.value?.item.canvasCompatible && !detail.value.item.archived);
const outputTitles = computed(() => {
  if (draft.value?.mode !== "create" || draft.value.outputKind === "auto") return [];
  const titles = draft.value.outputTitles.split("\n").map(title => title.trim()).filter(Boolean);
  if (titles.length) return titles;
  return [draft.value.outputKind === "image" ? "生成图片" : "文本结果"];
});
const draftContent = computed(() => {
  const value = draft.value;
  if (!value) return "";
  if (value.mode !== "create") return value.content;
  const { name, description, instructions } = value;
  if (!name.trim() || !description.trim() || !instructions.trim()) return "";
  const titles = outputTitles.value;
  const metadata = value.outputKind === "auto"
    ? "\nmetadata:\n  canvasOutputKind: auto"
    : `\nmetadata:\n  canvasOutputCards: ${JSON.stringify(titles)}${value.outputKind === "image" ? "\n  canvasOutputKind: image" : ""}`;
  return `---\nname: ${JSON.stringify(name.trim())}\ndescription: ${JSON.stringify(description.trim())}${metadata}\n---\n\n${instructions.trim()}`;
});
const dirty = computed(() => {
  const value = draft.value;
  if (!value) return false;
  if (value.mode === "edit") return value.content !== value.original;
  if (value.mode === "import") return Boolean(value.content);
  return Boolean(value.name || value.description || value.instructions || value.outputTitles || value.outputKind !== "auto");
});

onBeforeUnmount(() => session.abort());
void refreshList();

function request<Action extends keyof LibraryApi>(action: Action, payload: LibraryApi[Action]["payload"]): Promise<LibraryApi[Action]["result"]> {
  return http<LibraryApi[Action]["result"]>({
    method: "POST",
    url: `/api/agent/skillLibrary/${action}`,
    data: { directory, ...payload },
    signal: session.signal,
  });
}

function message(cause: unknown, fallback: string) {
  return cause instanceof Error ? cause.message : fallback;
}

async function refreshList() {
  listLoading.value = true;
  listError.value = "";
  try {
    const result = await request("list", undefined);
    if (session.signal.aborted) return;
    items.value = result.items;
    targets.value = result.targets;
    canManageProject.value = result.canManageProject;
  } catch (cause) {
    if (!session.signal.aborted) listError.value = message(cause, "读取技能库失败");
  } finally {
    listLoading.value = false;
  }
}

async function confirmDiscard() {
  if (!dirty.value) return true;
  if (confirming.value) return false;
  confirming.value = true;
  try {
    await ElMessageBox.confirm("放弃未保存的修改？", "未保存的修改", { confirmButtonText: "放弃修改", cancelButtonText: "继续编辑", type: "warning" });
    return !session.signal.aborted;
  } catch {
    return false;
  } finally {
    confirming.value = false;
  }
}

async function close(done: () => void) {
  if (!busy.value && await confirmDiscard()) done();
}

function clearSelection() {
  detail.value = undefined;
  selectionId.value = publishTarget.value = sourceText.value = error.value = "";
}

async function selectScope(scope: Scope) {
  if (activeScope.value === scope || !await confirmDiscard()) return;
  activeScope.value = scope;
  draft.value = undefined;
  clearSelection();
}

async function readSkill(id: string) {
  clearSelection();
  selectionId.value = id;
  reading.value = true;
  try {
    const result = await request("read", { id });
    if (!session.signal.aborted && selectionId.value === id) detail.value = result;
  } catch (cause) {
    if (!session.signal.aborted && selectionId.value === id) error.value = message(cause, "读取技能失败");
  } finally {
    if (selectionId.value === id) reading.value = false;
  }
}

async function selectSkill(id: string) {
  if (!await confirmDiscard()) return;
  draft.value = undefined;
  await readSkill(id);
}

async function startDraft(content?: string) {
  const scope = activeScope.value;
  if ((scope !== "personal" && scope !== "project") || !canCreate.value || !await confirmDiscard()) return;
  clearSelection();
  draft.value = content === undefined
    ? { mode: "create", scope, name: "", description: "", instructions: "", outputTitles: "", outputKind: "auto" }
    : { mode: "import", scope, content };
}

async function importFile(event: Event) {
  const input = event.currentTarget;
  if (!(input instanceof HTMLInputElement)) return;
  const file = input.files?.[0];
  input.value = "";
  if (!file || busy.value || reading.value) return;
  error.value = "";
  if (file.size > 128 * 1024) {
    error.value = "SKILL.md 最大为 128 KB";
    return;
  }
  const scope = activeScope.value;
  busy.value = true;
  try {
    const content = await file.text();
    if (session.signal.aborted || scope !== activeScope.value) return;
    await startDraft(content);
  } catch (cause) {
    if (!session.signal.aborted) error.value = message(cause, "读取 SKILL.md 失败");
  } finally {
    busy.value = false;
  }
}

function startEditing() {
  const selected = detail.value;
  if (!selected) return;
  const { id, scope, version } = selected.item;
  error.value = "";
  draft.value = { mode: "edit", scope, id, version, content: selected.content, original: selected.content };
}

async function cancelDraft() {
  if (!await confirmDiscard()) return;
  draft.value = undefined;
  error.value = "";
}

async function mutate(action: () => Promise<void>, fallback: string) {
  if (busy.value) return;
  busy.value = true;
  error.value = "";
  try {
    await action();
  } catch (cause) {
    if (!session.signal.aborted) error.value = message(cause, fallback);
  } finally {
    busy.value = false;
  }
}

async function save() {
  const value = draft.value;
  const content = draftContent.value;
  if (!value || !content.trim()) return;
  if (value.mode === "create" && !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(value.name.trim())) {
    error.value = "技能名称须以小写英文字母开头，可包含小写字母、数字和连字符";
    return;
  }
  const titles = outputTitles.value;
  if (value.mode === "create" && value.outputKind === "image" && titles.length !== 1) {
    error.value = "直接出图需要一个图片卡片标题";
    return;
  }
  if (titles.length > 12 || titles.some(title => title.length > 120) || new Set(titles).size !== titles.length) {
    error.value = "画布输出卡片最多 12 张，每个标题最多 120 个字符，且标题不能重复";
    return;
  }
  await mutate(async () => {
    const { item } = await request("save", value.mode === "edit" ? { id: value.id, version: value.version, content } : { scope: value.scope, content });
    if (session.signal.aborted) return;
    draft.value = undefined;
    if (item.scope === "project") emit("projectChanged");
    await refreshList();
    if (!session.signal.aborted) await readSkill(item.id);
  }, "保存技能失败");
}

function targetKey(target: PublishTarget) {
  return [target.scope, target.organizationId, target.teamId].join("/");
}

async function publish() {
  const selected = detail.value?.item;
  const target = targets.value.find(value => targetKey(value) === publishTarget.value);
  if (!selected || !target) return;
  const { scope, organizationId, teamId } = target;
  await mutate(async () => {
    const { item } = await request("publish", { id: selected.id, version: selected.version, target: { scope, organizationId, teamId } });
    if (session.signal.aborted) return;
    activeScope.value = item.scope;
    await refreshList();
    if (!session.signal.aborted) await readSkill(item.id);
  }, "共享技能失败");
}

async function archive() {
  const selected = detail.value?.item;
  if (!selected || busy.value) return;
  try {
    await ElMessageBox.confirm(`归档“${selected.name}”？归档后将无法从技能库加入画布。`, "归档技能", { confirmButtonText: "归档", cancelButtonText: "取消", type: "warning" });
  } catch {
    return;
  }
  if (session.signal.aborted || detail.value?.item.id !== selected.id) return;
  await mutate(async () => {
    const { item } = await request("archive", { id: selected.id, version: selected.version });
    if (session.signal.aborted) return;
    if (selected.scope === "project") emit("projectChanged");
    await refreshList();
    if (!session.signal.aborted) await readSkill(item.id);
  }, "归档技能失败");
}

function download() {
  if (!detail.value) return;
  const link = document.createElement("a");
  const url = URL.createObjectURL(new Blob([detail.value.content], { type: "text/markdown;charset=utf-8" }));
  link.href = url;
  link.download = "SKILL.md";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function loadCanvas() {
  const selected = detail.value?.item;
  const { canvasId, loadIntoCanvas } = props;
  if (!selected || !canLoad.value || !canvasId || !loadIntoCanvas) return;
  const text = sourceText.value.trim();
  await mutate(async () => {
    const { skill } = await request("load", { id: selected.id, version: selected.version });
    if (session.signal.aborted) return;
    if (props.directory !== directory || props.canvasId !== canvasId) throw new Error("画布已切换，请在目标画布中重新加载技能");
    const parsed = librarySkillCanvasSchema.safeParse(skill);
    if (!parsed.success) throw new Error("画布技能响应格式不正确");
    await loadIntoCanvas({ ...parsed.data, sourceText: text || undefined }, { directory, canvasId });
    if (!session.signal.aborted) visible.value = false;
  }, "加入画布失败");
}
</script>

<style lang="scss" scoped>
.library {
  display: grid;
  grid-template-columns: minmax(180px, 245px) minmax(0, 1fr);
  min-height: min(460px, 65dvh);
  max-height: 70dvh;
  overflow: auto;

  .browser {
    padding-right: 16px;
    border-right: 1px solid var(--el-border-color-light);

    .scopes {
      display: flex;
      flex-wrap: wrap;
      gap: 4px;

      .scope {
        flex: 1 1 40%;
        padding: 8px;
      }
    }

    .skills {
      display: grid;
      gap: 4px;
      list-style: none;
      margin: 16px 0 0;
      padding: 0;

      .skill {
        display: grid;
        gap: 4px;
        width: 100%;
        padding: 10px;
        text-align: left;
        overflow-wrap: anywhere;

        span {
          display: -webkit-box;
          overflow: hidden;
          color: var(--el-text-color-secondary);
          -webkit-box-orient: vertical;
          -webkit-line-clamp: 2;
        }
      }
    }

    .scope,
    .skill {
      border: 1px solid transparent;
      border-radius: var(--el-border-radius-base);
      background: transparent;
      color: var(--el-text-color-primary);
      font: inherit;
      cursor: pointer;

      &:hover:not(:disabled) {
        background: var(--el-fill-color-light);
      }

      &[aria-pressed="true"] {
        border-color: var(--el-color-primary-light-5);
        background: var(--el-color-primary-light-9);
      }

      &:focus-visible {
        outline: 2px solid var(--el-color-primary);
        outline-offset: -2px;
      }
    }
  }

  .detail {
    min-width: 0;
    padding: 0 8px 12px 20px;
    overflow-wrap: anywhere;

    .outputKind {
      min-height: 32px;
      width: 100%;
      padding: 0 10px;
      color: var(--el-text-color-regular);
      background: var(--el-bg-color);
      border: 1px solid var(--el-border-color);
      border-radius: var(--el-border-radius-base);
    }

    h2 {
      margin: 0;
      font-size: 18px;
      color: var(--el-text-color-primary);
    }

    .description {
      white-space: pre-wrap;
    }

    .preview,
    .markdownInput {
      box-sizing: border-box;
      width: 100%;
      padding: 12px;
      border: 1px solid var(--el-border-color);
      border-radius: var(--el-border-radius-base);
      background: var(--el-fill-color-light);
      color: var(--el-text-color-primary);
      font: 13px/1.6 ui-monospace, Consolas, monospace;
    }

    .preview {
      max-height: 36dvh;
      overflow: auto;
      white-space: pre-wrap;
    }

    .markdownLabel {
      display: grid;
      gap: 6px;
    }

    .markdownInput {
      min-height: 200px;
      resize: vertical;
    }

    .canvas {
      display: grid;
      justify-items: end;
      gap: 8px;
      margin-top: 16px;
    }

    .target {
      width: min(240px, 100%);
    }

    .error {
      color: var(--el-color-danger);
    }
  }

  .actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    margin-top: 12px;

    :deep(.el-button + .el-button) {
      margin-left: 0;
    }
  }

  .muted {
    color: var(--el-text-color-secondary);
  }
}

@media (max-width: 620px) {
  .library {
    display: block;

    .browser {
      max-height: 27dvh;
      overflow: auto;
      padding: 0 0 12px;
      border-right: 0;
      border-bottom: 1px solid var(--el-border-color-light);

      .scopes .scope {
        flex-basis: auto;
      }
    }

    .detail {
      padding: 12px 0 0;
    }
  }
}
</style>
