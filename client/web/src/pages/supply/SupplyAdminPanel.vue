<script setup lang="ts">
// ACT: 供应页服务端管理面板（M4 管理员门）。两段：
// 1) 管理员专属——server/.env 与 server/provider-registry.json 的查看/编辑/保存/
//    重置（.env 含真实密钥，故整段仅管理员渲染；MOVIE_ADMIN_USERS 行仅磁盘可改，
//    页面保存改动该行会被网关 400 拒绝）；
// 2) 所有用户可见——“申请新供应商”表单：机器人私信通知全体管理员补齐 schema 与
//    适配器（无 SMTP 邮件基础设施，故走 Matrix 私信）。
import { computed, ref } from "vue";
import { translate } from "@dsh-movie/i18n/vue";
import { useSupplyAdmin, type SupplyFileTarget } from "@/composables/useSupplyAdmin";

// 解构为顶层绑定：模板对顶层 ref 自动解包（嵌套在对象里的 ref 不解包）。
const {
  isAdmin, adminConfigured: _adminConfigured, busy, message, errorCode,
  env, registry, save: saveFiles, reset: resetFiles, requestSupplier,
} = useSupplyAdmin();
void _adminConfigured;

// ── 管理员段：编辑态与草稿 ──────────────────────────────────────────────
const editing = ref(false);
const envDraft = ref("");
const registryDraft = ref("");

function startEdit(): void {
  envDraft.value = env.value ?? "";
  registryDraft.value = registry.value ?? "";
  editing.value = true;
  message.value = "";
  errorCode.value = "";
}
function cancelEdit(): void {
  editing.value = false;
  message.value = "";
  errorCode.value = "";
}

/** 只提交实际改动的文件，避免无谓写入；不可读（null）的文件永不提交。 */
const dirty = computed(() => {
  const out: { env?: string; registry?: string } = {};
  if (env.value !== null && envDraft.value !== env.value) out.env = envDraft.value;
  if (registry.value !== null && registryDraft.value !== registry.value) out.registry = registryDraft.value;
  return out;
});

async function save(): Promise<void> {
  const ok = await saveFiles(dirty.value);
  if (ok) editing.value = false;
}

// 重置需二次确认（出厂样例覆盖现值；.env 重置保留现任管理员名单行）。
const resetTarget = ref<SupplyFileTarget | "">("");
const resetVisible = ref(false);
function askReset(target: SupplyFileTarget): void {
  resetTarget.value = target;
  resetVisible.value = false;
  resetVisible.value = true;
}
async function confirmReset(): Promise<void> {
  const target = resetTarget.value;
  resetVisible.value = false;
  if (target === "") return;
  const ok = await resetFiles(target);
  if (ok) editing.value = false;
}

// ── 所有用户段：申请新供应商 ────────────────────────────────────────────
const requestVisible = ref(false);
const reqName = ref("");
const reqDocs = ref("");
const reqModality = ref("text");
const reqNotes = ref("");
const requestDone = ref(false);

const MODALITIES = ["text", "image", "video", "audio"] as const;

function openRequest(): void {
  reqName.value = "";
  reqDocs.value = "";
  reqModality.value = "text";
  reqNotes.value = "";
  requestDone.value = false;
  requestVisible.value = true;
}
async function submitRequest(): Promise<void> {
  if (reqName.value.trim() === "") return;
  const ok = await requestSupplier({
    name: reqName.value.trim(),
    docsUrl: reqDocs.value.trim(),
    modality: reqModality.value,
    notes: reqNotes.value.trim(),
  });
  if (ok) {
    requestDone.value = true;
    // 成功提示停留片刻后自动关闭对话框。
    setTimeout(() => { requestVisible.value = false; }, 1200);
  }
}

/** 错误码 → 面板文案（其余码走服务端 message）。 */
const errorText = computed(() => {
  if (errorCode.value === "admin-list-disk-managed") {
    return translate("MOVIE_ADMIN_USERS 仅可在服务器上修改（server/.env），页面保存不能改动该行。");
  }
  if (errorCode.value === "bad-json") {
    return translate("provider-registry.json 不是合法 JSON，未保存。");
  }
  if (errorCode.value === "no-example") {
    return translate("缺少出厂样例 .env.example，无法重置。");
  }
  return translate(message.value);
});
</script>

<template>
  <section class="supplyAdmin">
    <!-- ACT: 所有用户可见：找不到供应商 → 申请（机器人私信管理员）。 -->
    <div class="requestRow">
      <span class="requestHint">{{ translate("找不到你的供应商？") }}</span>
      <el-button size="small" @click="openRequest">{{ translate("申请新供应商") }}</el-button>
    </div>

    <!-- ACT: 管理员专属：服务端配置文件段（普通用户完全不渲染，避免密钥泄露）。 -->
    <template v-if="isAdmin">
      <h3 class="zoneTitle">
        <span>{{ translate("服务器配置（管理员）") }}</span>
        <span class="zoneActions">
          <template v-if="!editing">
            <el-button size="small" type="primary" @click="startEdit">{{ translate("编辑") }}</el-button>
          </template>
          <template v-else>
            <el-button size="small" type="primary" :disabled="Object.keys(dirty).length === 0" :loading="busy" @click="save">
              {{ translate("保存") }}
            </el-button>
            <el-button size="small" @click="cancelEdit">{{ translate("取消") }}</el-button>
          </template>
        </span>
      </h3>
      <p class="fileHint">
        {{ translate("server/.env 与 server/provider-registry.json。注册表改动即时生效于新会话（启动快照仍需重启网关）；MOVIE_ADMIN_USERS 行仅可在服务器上修改。") }}
      </p>

      <div v-if="message !== '' && errorCode !== ''" class="adminAlert" role="alert">
        {{ errorText }}
      </div>
      <div v-else-if="message !== ''" class="adminOk" role="status">
        {{ translate(message) }}
      </div>

      <div class="fileGrid">
        <label class="fileBlock">
          <span class="fileLabel">
            server/.env
            <el-button size="small" text type="danger" :disabled="editing || busy" @click="askReset('env')">
              {{ translate("重置") }}
            </el-button>
          </span>
          <el-input
            v-model="envDraft"
            type="textarea"
            class="mono"
            :rows="14"
            :readonly="!editing"
            :placeholder="env === null ? translate('不可读（服务器上无该文件）') : ''" />
        </label>
        <label class="fileBlock">
          <span class="fileLabel">
            server/provider-registry.json
            <el-button size="small" text type="danger" :disabled="editing || busy" @click="askReset('registry')">
              {{ translate("重置") }}
            </el-button>
          </span>
          <el-input
            v-model="registryDraft"
            type="textarea"
            class="mono"
            :rows="14"
            :readonly="!editing"
            :placeholder="registry === null ? translate('不可读（服务器上无该文件）') : ''" />
        </label>
      </div>
      <p v-if="!editing" class="readonlyHint">{{ translate("只读模式：点击“编辑”后修改，再保存。") }}</p>
    </template>

    <!-- ACT: 重置二次确认。 -->
    <el-dialog
      v-model="resetVisible"
      :title="translate('重置确认')"
      width="420px">
      <p>
        {{ resetTarget === "env"
          ? translate("用出厂样例 .env.example 覆盖 server/.env？现任 MOVIE_ADMIN_USERS 名单行会保留，其余配置（含密钥）将恢复默认。")
          : translate("用出厂样例 provider-registry.example.json 覆盖 server/provider-registry.json？所有自定义注册表条目将丢失。") }}
      </p>
      <template #footer>
        <el-button @click="resetVisible = false">{{ translate("取消") }}</el-button>
        <el-button type="danger" :loading="busy" @click="confirmReset">{{ translate("重置") }}</el-button>
      </template>
    </el-dialog>

    <!-- ACT: 申请新供应商对话框（所有用户）。 -->
    <el-dialog
      v-model="requestVisible"
      :title="translate('申请新供应商')"
      width="480px">
      <template v-if="requestDone">
        <p class="doneNote">{{ translate("已通知管理员") }}</p>
      </template>
      <el-form v-else label-position="top">
        <el-form-item :label="translate('供应商名称')" required>
          <el-input v-model="reqName" :placeholder="translate('例如：Mistral AI')" />
        </el-form-item>
        <el-form-item :label="translate('文档链接')">
          <el-input v-model="reqDocs" placeholder="https://…" />
        </el-form-item>
        <el-form-item :label="translate('模态')">
          <el-select v-model="reqModality" class="fullWidth">
            <el-option v-for="m in MODALITIES" :key="m" :label="m" :value="m" />
          </el-select>
        </el-form-item>
        <el-form-item :label="translate('备注')">
          <el-input
            v-model="reqNotes"
            type="textarea"
            :rows="3"
            :placeholder="translate('想接入的模型、用途等')" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="requestVisible = false">{{ translate("取消") }}</el-button>
        <el-button
          v-if="!requestDone"
          type="primary"
          :disabled="reqName.trim() === ''"
          :loading="busy"
          @click="submitRequest">
          {{ translate("提交") }}
        </el-button>
      </template>
    </el-dialog>
  </section>
</template>

<style lang="scss" scoped>
.supplyAdmin {
  margin-top: 24px;
  padding-top: 16px;
  border-top: 1px solid var(--el-border-color-lighter);
}

.requestRow {
  display: flex;
  align-items: center;
  gap: 12px;

  .requestHint {
    color: var(--el-text-color-secondary);
    font-size: 13px;
  }
}

.zoneTitle {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin: 20px 0 4px;
  font-size: 15px;
  font-weight: 600;

  .zoneActions {
    display: inline-flex;
    gap: 8px;
  }
}

.fileHint,
.readonlyHint {
  margin: 4px 0 10px;
  color: var(--el-text-color-secondary);
  font-size: 12px;
  line-height: 1.6;
}

.adminAlert {
  margin: 8px 0;
  padding: 8px 12px;
  border-radius: var(--el-border-radius-base);
  background: var(--el-color-danger-light-9);
  color: var(--el-color-danger);
  font-size: 13px;
}

.adminOk {
  margin: 8px 0;
  padding: 8px 12px;
  border-radius: var(--el-border-radius-base);
  background: var(--el-color-success-light-9);
  color: var(--el-color-success);
  font-size: 13px;
}

.fileGrid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(320px, 1fr));
  gap: 14px;
}

.fileBlock {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;

  .fileLabel {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    font-family: var(--el-font-family-mono, monospace);
    font-size: 12px;
    color: var(--el-text-color-regular);
  }
}

.mono :deep(textarea) {
  font-family: var(--el-font-family-mono, monospace);
  font-size: 12px;
  line-height: 1.55;
}

.doneNote {
  margin: 12px 0;
  color: var(--el-color-success);
  font-size: 14px;
  text-align: center;
}

.fullWidth { width: 100%; }
</style>
