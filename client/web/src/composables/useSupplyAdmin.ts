import { onMounted, ref, watch } from "vue";
import { useAuthStore } from "@/stores/auth";

/**
 * ACT: 供应页服务端管理（M4 管理员门）。管理员名单存于 server/.env 的
 * MOVIE_ADMIN_USERS（登录名，仅磁盘可改），网关 /comfy/api/supply-* 端点据此判定：
 * - GET  /supply-access      → { isAdmin, adminConfigured }（任何登录用户）
 * - GET  /supply-files       → .env + provider-registry.json 原文（仅管理员）
 * - POST /supply-files       → 原子保存（改动 MOVIE_ADMIN_USERS 行会被 400 拒绝）
 * - POST /supply-files/reset → 从出厂样例恢复（.env 重置保留现任名单行）
 * - POST /supply-request     → 机器人私信通知全体管理员（任何登录用户）
 * 端点经 vite 代理与生产反代同源直达网关；令牌取自 auth store 的 Matrix 会话。
 */

/** 目标文件：.env / provider-registry.json / 两者。 */
export type SupplyFileTarget = "env" | "registry" | "both";

/** 新供应商申请的表单载荷。 */
export interface SupplyRequest {
  name: string;
  docsUrl?: string;
  modality?: string;
  notes?: string;
}

/** 服务端保存失败的错误码（admin-list-disk-managed 需专门提示）。 */
export type SupplyErrorCode =
  | "bad-json"
  | "admin-list-disk-managed"
  | "no-example"
  | "write-failed"
  | "bad-target"
  | "forbidden"
  | "bad-request";

interface AccessPayload {
  isAdmin?: boolean;
  adminConfigured?: boolean;
  error?: string;
}

interface FilesPayload {
  env?: string | null;
  registry?: string | null;
  error?: string;
}

interface OkPayload {
  ok?: boolean;
  delivered?: number;
  admins?: number;
  error?: string;
  message?: string;
}

export function useSupplyAdmin() {
  const auth = useAuthStore();

  const isAdmin = ref(false);
  const adminConfigured = ref(false);
  const loaded = ref(false);
  const busy = ref(false);
  /** 最近一次操作的结果消息（成功/失败），由面板直接展示。 */
  const message = ref("");
  /** 最近一次失败的错误码（供面板区分“名单仅磁盘可改”等专门文案）。 */
  const errorCode = ref<SupplyErrorCode | "">("");
  const env = ref<string | null>(null);
  const registry = ref<string | null>(null);

  function token(): string {
    return auth.session?.accessToken ?? "";
  }

  async function call(path: string, init?: RequestInit): Promise<Response | null> {
    const bearer = token();
    if (bearer === "") return null;
    try {
      return await fetch(`/comfy/api/${path}`, {
        ...init,
        headers: {
          ...(init?.headers ?? {}),
          Authorization: `Bearer ${bearer}`,
          ...(init?.body === undefined ? {} : { "Content-Type": "application/json; charset=utf-8" }),
        },
      });
    } catch {
      return null;
    }
  }

  /** 重新拉取访问级别；管理员再拉取两份文件原文。登录态变化时自动刷新。 */
  async function refresh(): Promise<void> {
    if (token() === "") {
      isAdmin.value = false;
      adminConfigured.value = false;
      loaded.value = true;
      env.value = null;
      registry.value = null;
      return;
    }
    const access = await call("supply-access");
    if (access === null || !access.ok) {
      isAdmin.value = false;
      adminConfigured.value = false;
      loaded.value = true;
      return;
    }
    const payload = (await access.json()) as AccessPayload;
    isAdmin.value = payload.isAdmin === true;
    adminConfigured.value = payload.adminConfigured === true;
    if (isAdmin.value) await loadFiles();
    else {
      env.value = null;
      registry.value = null;
    }
    loaded.value = true;
  }

  /** 拉取 .env + provider-registry.json 原文（仅管理员；失败静默保留旧值）。 */
  async function loadFiles(): Promise<void> {
    const resp = await call("supply-files");
    if (resp === null || !resp.ok) return;
    const payload = (await resp.json()) as FilesPayload;
    env.value = typeof payload.env === "string" ? payload.env : null;
    registry.value = typeof payload.registry === "string" ? payload.registry : null;
  }

  /** 保存（仅传需要写入的文件）；失败时置 errorCode 供面板区分文案。 */
  async function save(update: { env?: string; registry?: string }): Promise<boolean> {
    busy.value = true;
    errorCode.value = "";
    try {
      const resp = await call("supply-files", {
        method: "POST",
        body: JSON.stringify(update),
      });
      const payload = resp === null ? null : ((await resp.json()) as OkPayload);
      if (resp !== null && resp.ok) {
        message.value = "已保存";
        await loadFiles();
        return true;
      }
      errorCode.value = (payload?.error ?? "bad-request") as SupplyErrorCode;
      message.value = payload?.message ?? "保存失败";
      return false;
    } finally {
      busy.value = false;
    }
  }

  /** 从出厂样例重置；.env 重置会保留现任 MOVIE_ADMIN_USERS 行（不会锁死管理员）。 */
  async function reset(target: SupplyFileTarget): Promise<boolean> {
    busy.value = true;
    errorCode.value = "";
    try {
      const resp = await call("supply-files/reset", {
        method: "POST",
        body: JSON.stringify({ target }),
      });
      const payload = resp === null ? null : ((await resp.json()) as OkPayload);
      if (resp !== null && resp.ok) {
        message.value = "已重置";
        await loadFiles();
        return true;
      }
      errorCode.value = (payload?.error ?? "bad-request") as SupplyErrorCode;
      message.value = payload?.message ?? "重置失败";
      return false;
    } finally {
      busy.value = false;
    }
  }

  /** 提交“申请新供应商”：机器人私信全体管理员。返回是否有至少一位送达。 */
  async function requestSupplier(request: SupplyRequest): Promise<boolean> {
    busy.value = true;
    errorCode.value = "";
    try {
      const resp = await call("supply-request", {
        method: "POST",
        body: JSON.stringify(request),
      });
      const payload = resp === null ? null : ((await resp.json()) as OkPayload);
      if (resp !== null && resp.ok && payload?.ok === true) {
        message.value = "已通知管理员";
        return true;
      }
      // 名单未配置/私信桥缺失时 delivered=0：申请已受理但管理员未收到即时通知。
      message.value = payload?.admins === 0 ? "管理员名单未配置，请通过服务器渠道联系" : "通知未送达，请稍后重试";
      return false;
    } finally {
      busy.value = false;
    }
  }

  // 登录/登出/换令牌时自动刷新访问级别。
  watch(() => auth.session?.accessToken, () => { void refresh(); });
  onMounted(() => { void refresh(); });

  return {
    isAdmin,
    adminConfigured,
    loaded,
    busy,
    message,
    errorCode,
    env,
    registry,
    refresh,
    save,
    reset,
    requestSupplier,
  };
}
