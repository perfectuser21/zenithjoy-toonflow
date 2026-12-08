<template>
  <el-dialog :modelValue="modelValue" title="连接 AutoDL GPU" width="min(480px, 92vw)" append-to-body :closeOnClickModal="!busy || undefined"
    :beforeClose="closeDialog" @update:modelValue="emit('update:modelValue', $event)">
    <form @submit.prevent="submit">
      <p v-if="connection.connected" class="connectionInfo">当前连接 {{ connection.host }}:{{ connection.port }} · {{ connection.gpu }}</p>
      <p v-else class="connectionInfo">在 AutoDL 开机后，把控制台上的 SSH 命令粘贴到这里。</p>
      <el-input v-model="command" aria-label="AutoDL SSH 命令" placeholder="ssh -p 端口 root@connect.地区.seetacloud.com" :disabled="busy"
        autocomplete="off" @input="fingerprint = ''" />
      <template v-if="fingerprint">
        <p class="connectionInfo">SSH 主机指纹 <code>{{ fingerprint }}</code></p>
        <p class="connectionInfo">核对实例地址。确认后输入本次 SSH 密码。</p>
        <el-input v-model="password" type="password" show-password aria-label="AutoDL SSH 密码" placeholder="SSH 密码"
          :disabled="busy" autocomplete="new-password" />
      </template>
      <p v-if="message" role="alert" class="connectionError">{{ message }}</p>
      <div class="connectionActions">
        <el-button v-if="connection.connected" :disabled="busy" @click="disconnect">断开连接</el-button>
        <el-button type="primary" native-type="submit" :loading="busy" :disabled="!command.trim() || !!fingerprint && !password">
          {{ fingerprint ? "确认并连接" : "查看 SSH 指纹" }}
        </el-button>
      </div>
    </form>
  </el-dialog>
</template>

<script setup lang="ts">
import { ref, watch } from "vue";
import { ElButton, ElDialog, ElInput } from "element-plus";
import { requestAutoDl, type AutoDlStatus } from "./autoDlRequest";

const props = defineProps<{ modelValue: boolean; connection: AutoDlStatus }>();
const emit = defineEmits<{ "update:modelValue": [visible: boolean]; change: [connection: AutoDlStatus] }>();
const command = ref("");
const password = ref("");
const fingerprint = ref("");
const message = ref("");
const busy = ref(false);

watch(() => props.modelValue, visible => {
  if (visible) return;
  command.value = "";
  password.value = "";
  fingerprint.value = "";
  message.value = "";
});

function closeDialog(done: () => void) {
  if (!busy.value) done();
}

async function submit() {
  if (busy.value) return;
  busy.value = true;
  message.value = "";
  try {
    if (!fingerprint.value) {
      const result = await requestAutoDl<{ fingerprint: string }>("/fingerprint", { command: command.value });
      fingerprint.value = result.fingerprint;
      return;
    }
    if (location.protocol !== "https:") throw new Error("请通过 HTTPS 画布页面输入 SSH 密码");
    const connection = requestAutoDl<AutoDlStatus>("/connect", { command: command.value, fingerprint: fingerprint.value, password: password.value });
    password.value = "";
    emit("change", await connection);
    emit("update:modelValue", false);
  } catch (error) {
    message.value = error instanceof Error ? error.message : "AutoDL 连接失败";
    if (/指纹已变化/.test(message.value)) fingerprint.value = "";
  } finally { busy.value = false; }
}

async function disconnect() {
  if (busy.value) return;
  busy.value = true;
  message.value = "";
  try {
    emit("change", await requestAutoDl<AutoDlStatus>("/disconnect", {}));
    emit("update:modelValue", false);
  } catch (error) { message.value = error instanceof Error ? error.message : "断开连接失败"; }
  finally { busy.value = false; }
}
</script>

<style scoped>
.connectionInfo { overflow-wrap: anywhere; color: var(--el-text-color-secondary); line-height: 1.6; }
.connectionActions { display: flex; justify-content: flex-end; margin-top: 18px; }
.connectionError { color: var(--el-color-danger); line-height: 1.5; }
</style>
