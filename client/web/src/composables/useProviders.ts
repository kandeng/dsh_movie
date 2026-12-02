/**
 * Supply registry (Phase-9 proposal §2/§3, Phase-10 per-user isolation):
 * each signed-in user owns his supply accesses (internal/external resources
 * that provide models, tools, skills, assets). Records are persisted under a
 * per-user key so one user can never see or edit another user's supplies.
 *
 * One module-level reactive registry owns the cascade rendered by the
 * Account → Supply panel and the card feeds consumed by Plugins → Models/
 * Tools/Skills/Assets. Connecting performs the proposal's handshake: `GET
 * <baseUrl>/info` replies card lists (+ optional usage/engine facts); the
 * reply replaces the cached catalog and flips the status tag. Billing is
 * derived per provider from unit price × recorded usage (cascade fold).
 *
 * Persistence is browser-local for this phase (per-user secrets stay on the
 * user's machine); a server-side registry is the Phase-9 backend follow-up.
 * Mutations are optimistic and persisted immediately; delete is undoable.
 */

import { computed, ref, watch, type ComputedRef, type Ref } from "vue";
import {
  seedProviders,
  adoptFields,
  inferProviderType,
  providerTypeSpec,
  LOCAL_COMFY_CARDS,
  type CardKind,
  type CardPrice,
  type InfoPayload,
  type ProviderKind,
  type ProviderRecord,
  type ResourceCard,
} from "@/lib/providerCatalog";

const STORAGE_PREFIX = "dsh-movie.supply.v1:";
/** Active per-user storage key; null while signed out (registry empty). */
let storageKey: string | null = null;

/** A card joined with its owning provider (Plugins subpage feed row). */
export interface CardFeedRow {
  card: ResourceCard;
  provider: ProviderRecord;
}

/** Snapshot kept for undo-after-delete (proposal: destructive actions undo). */
export interface ProviderSnapshot {
  record: ProviderRecord;
  index: number;
}

/** The handle returned by {@link useProviders}. */
export interface ProvidersHandle {
  providers: Ref<ProviderRecord[]>;
  /** Load one user's supplies (empty string = signed out → clear). */
  loadFor(userId: string): void;
  /** True while any connect handshake is in flight. */
  busy: ComputedRef<boolean>;
  /** True while the startup verification pass (one-by-one probe of configured providers) is in flight. */
  verifying: Ref<boolean>;
  /** Cards of one kind across every provider, in provider order. */
  cardsOf(kind: CardKind): CardFeedRow[];
  /** Live connection state of a card: ready / not-installed / offline. */
  cardState(row: CardFeedRow): "ready" | "not-installed" | "offline";
  byId(id: string): ProviderRecord | undefined;
  connect(id: string): Promise<void>;
  /** Probe-only re-handshake of one provider (no engine lifecycle side effects). */
  revalidate(id: string): Promise<void>;
  disconnect(id: string): Promise<void>;
  /** Create or update one provider access (optimistic + persisted). */
  save(record: ProviderRecord): void;
  /** Remove one provider; returns the snapshot for undo. */
  remove(id: string): ProviderSnapshot | null;
  /** Re-insert a deleted provider at its original position. */
  restore(snapshot: ProviderSnapshot): void;
  /** Record billable usage of one card (n units, default 1). */
  recordUsage(providerId: string, cardId: string, n?: number): void;
  /** Month-to-date cost of one provider (price × usage, free cards = 0). */
  costOf(provider: ProviderRecord): number;
  /** Sum of {@link costOf} across providers. */
  totalCost: ComputedRef<number>;
  /** Display amount of a unit price ("免费" key, or "¥0.08" / "$0.04"). */
  priceLabel(price: CardPrice | null): string;
}

function load(key: string): ProviderRecord[] {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return seedProviders();
    const parsed = JSON.parse(raw) as ProviderRecord[];
    if (!Array.isArray(parsed) || parsed.length === 0) return seedProviders();
    // ACT: Phase-10.1 迁移：旧“百炼平台 · 企业代理”演示接入（ent-llm）升级为 env 驱动
    // 的 bailian 接入（端点 /bailian，密钥留空待 .env 回填）。
    for (const row of parsed) {
      if (row.id === "ent-llm") {
        row.id = "bailian";
        row.name = "百炼平台";
        if (row.baseUrl === "/provider-demo/llm") row.baseUrl = "/bailian";
        if (row.apiKey === "ent-proxy-key") row.apiKey = "";
      }
    }
    // ACT: Phase-10.2 迁移：无类型旧行升级为六类供应商之一（种子 id / comfy / llm），
    // 并按 schema 生成 fields（旧 baseUrl/apiKey 列回填，密钥与地址不丢失）；
    // mcp/skills/assets 旧行保持无类型（旧三字段网格 + 旧握手）。
    for (const row of parsed) {
      if (row.demo === true || row.providerType !== undefined) continue;
      if (row.id !== "bailian" && row.id !== "local-comfy" && row.kind !== "comfy" && row.kind !== "llm") continue;
      row.providerType = inferProviderType(row);
      const spec = providerTypeSpec(row.providerType);
      if (spec !== undefined) row.fields = adoptFields(spec, row);
    }
    // ACT: 措辞迁移：旧种子卡名/描述带“本机”立场（本机 ComfyUI 时代），而同一批卡被远程
    // 探针复用——已存行同步为当前种子措辞（status 不动：那是探针的实时判定）。
    const seedCards = new Map(LOCAL_COMFY_CARDS.map((card) => [card.id, card]));
    for (const row of parsed) {
      // ACT: 本机 + 远程 ComfyUI 行均为纯 API 目录（/model_catalog）：清除历史存档里
      // 由旧探针注入的硬编码种子卡（sd15-fp16 / ltxv-2b-local），杜绝文档来源信息残留。
      if (row.providerType === "remote-comfy" || row.providerType === "local-comfy" || row.id === "local-comfy") {
        row.cards = row.cards.filter((card) => !seedCards.has(card.id));
      }
      // ACT: 本机 ComfyUI 更名（去掉 “GPU” 立场：呈现服务提供的模型，而非 GPU/CUDA 硬件）。
      if (row.id === "local-comfy" && row.name === "本机 ComfyUI GPU") row.name = "本机 ComfyUI";
      for (const card of row.cards) {
        const seed = seedCards.get(card.id);
        if (seed !== undefined) {
          card.name = seed.name;
          card.description = seed.description;
        } else if (card.description === "本机 ComfyUI 检查点列表中的模型。") {
          card.description = "所连引擎检查点列表中的模型。";
        }
      }
    }
    // ACT: 历史存档迁移可能产生同 id 行（如 ent-llm 改名 bailian 与已存种子行
    // 相撞）：按 id 保留首现、丢弃后续同 id 行，消除 Vue key 冲突与同名双块；
    // 已下线的演示源（ent-gpu，企业 GPU 服务器 · 实验楼 B）残留行一并清除。
    const seenIds = new Set<string>();
    const rows = parsed.filter((row) => {
      if (row.id === "ent-gpu") return false;
      if (seenIds.has(row.id)) return false;
      seenIds.add(row.id);
      return true;
    });
    // Merge seeds for ids the stored copy lacks (catalog grew between phases);
    // ACT: 已存记录按种子同步 demo 标记（旧存档无该字段）。
    const seeds = seedProviders();
    for (const seed of seeds) {
      const stored = rows.find((row) => row.id === seed.id);
      if (stored === undefined) {
        rows.push(seed);
        continue;
      }
      if (seed.demo === true) stored.demo = true;
    }
    return rows.map((row) => ({ ...row, status: row.status === "connecting" ? "disconnected" : row.status }));
  } catch {
    return seedProviders();
  }
}

/**
 * ACT: env 驱动接入（百炼 / 本机 ComfyUI）的输入项以 server/.env 为真源：开发桥
 * /supply-env 返回 .env 中的密钥与真实上游地址，这里回填到对应接入的类型字段
 * （仅在字段为空时回填，尊重用户手工修改）。回填后的字段值即连接握手所用信息。
 */
async function applyEnvDefaults(): Promise<void> {
  if (storageKey === null) return;
  try {
    const res = await fetch("/supply-env", { signal: AbortSignal.timeout(4000) });
    if (!res.ok) return;
    const env = (await res.json()) as {
      bailianApiKey?: string;
      bailianBaseUrl?: string;
      comfyBaseUrl?: string;
      remoteComfyBaseUrl?: string;
      remoteComfyToken?: string;
      remoteComfyClientId?: string;
      remoteComfyWorkflowJson?: string;
    };
    for (const provider of providers.value) {
      if (provider.fields === undefined) continue;
      if (provider.providerType === "bailian") {
        if (provider.fields["apiKey"] === "" && typeof env.bailianApiKey === "string" && env.bailianApiKey !== "") {
          provider.fields["apiKey"] = env.bailianApiKey;
        }
        if (provider.fields["baseUrl"] === "" && typeof env.bailianBaseUrl === "string" && env.bailianBaseUrl !== "") {
          provider.fields["baseUrl"] = env.bailianBaseUrl;
        }
        provider.baseUrl = provider.fields["baseUrl"];
        provider.apiKey = provider.fields["apiKey"];
      }
      if (provider.providerType === "local-comfy") {
        if (provider.fields["baseUrl"] === "" && typeof env.comfyBaseUrl === "string" && env.comfyBaseUrl !== "") {
          provider.fields["baseUrl"] = env.comfyBaseUrl;
        }
        provider.baseUrl = provider.fields["baseUrl"];
      }
      if (provider.providerType === "remote-comfy") {
        // ACT: 远程 ComfyUI（H20）四字段以 .env 的 REMOTE_COMFYUI_* 回填（仅空字段）。
        if (provider.fields["baseUrl"] === "" && typeof env.remoteComfyBaseUrl === "string" && env.remoteComfyBaseUrl !== "") {
          provider.fields["baseUrl"] = env.remoteComfyBaseUrl;
        }
        if (provider.fields["token"] === "" && typeof env.remoteComfyToken === "string" && env.remoteComfyToken !== "") {
          provider.fields["token"] = env.remoteComfyToken;
        }
        if (provider.fields["clientId"] === "" && typeof env.remoteComfyClientId === "string" && env.remoteComfyClientId !== "") {
          provider.fields["clientId"] = env.remoteComfyClientId;
        }
        if (provider.fields["workflowJson"] === "" && typeof env.remoteComfyWorkflowJson === "string" && env.remoteComfyWorkflowJson !== "") {
          provider.fields["workflowJson"] = env.remoteComfyWorkflowJson;
        }
        provider.baseUrl = provider.fields["baseUrl"];
      }
    }
  } catch {
    /* 桥不可用（非 dev/preview 环境）：保留现有配置 */
  }
}

const providers = ref<ProviderRecord[]>([]);
watch(
  providers,
  (value) => {
    if (storageKey === null) return;
    try {
      localStorage.setItem(storageKey, JSON.stringify(value));
    } catch {
      /* storage full / private mode: registry stays in-memory */
    }
  },
  { deep: true },
);

/**
 * ACT: 启动验证进行中标记。loadFor 载入某用户的供应后置 true，逐个纯探针握手全部
 * 落定（无论成败）后置 false。Studio 画布“运行”按钮据此在验证完成前锁定。
 */
const verifying = ref(false);

/**
 * ACT: 判断一个接入是否“已配置”（值得在启动时探针）：有类型 schema 时要求全部
 * 必填字段非空（.env 回填后）；无类型旧行退化为 baseUrl 非空。未配置的种子接入
 * 不探针、不报红，也不拖延验证趟。
 */
function isConfigured(p: ProviderRecord): boolean {
  const spec = providerTypeSpec(p.providerType);
  const fields = p.fields ?? {};
  if (spec !== undefined) {
    const required = spec.fields.filter((f) => f.required === true);
    return required.length > 0 && required.every((f) => (fields[f.key] ?? "").trim() !== "");
  }
  return (p.baseUrl ?? "").trim() !== "";
}

/**
 * Swap the registry to one user's supplies (called by the shell whenever the
 * signed-in user changes). Signed out → empty registry; each user gets his
 * own persisted copy, seeded on first visit.
 */
function loadFor(userId: string): void {
  if (userId === "") {
    storageKey = null;
    providers.value = [];
    verifying.value = false;
    return;
  }
  const key = STORAGE_PREFIX + userId;
  if (key === storageKey) return;
  storageKey = key;
  providers.value = load(key);
  // ACT: 启动即逐个验证用户在 Supply 页配置的 AI 供应（百炼 / 远程 / 本机 ComfyUI 等）：
  // 先以 .env 真源回填 env 驱动接入的字段，再对“已配置”（必填字段非空）的非演示接入
  // 逐个做纯探针握手（ensure=false——绝不拉起或关停任何服务；本机 ComfyUI 仍须手动
  // Connect 才启动）。验证期间 verifying=true，Studio 画布“运行”按钮据此锁定；整趟完成
  // （无论各家成败）即解锁——单个供应掉线不应永久阻塞纯文本/百炼工作流（运行期后端按
  // 模型 pin 的就绪门已各自把关）。演示目录源无真实握手、未配置的种子接入均跳过（不报红、
  // 不拖延验证）。
  verifying.value = true;
  void (async () => {
    try {
      await applyEnvDefaults();
      for (const row of providers.value) {
        if (row.demo === true || !isConfigured(row)) continue;
        await handshake(row, false);
      }
    } finally {
      verifying.value = false;
    }
  })();
}

/** Guarded read of one `/info` card entry (external payloads are untrusted). */
function readCard(raw: unknown, kind: CardKind, index: number): ResourceCard | null {
  if (typeof raw !== "object" || raw === null) return null;
  const row = raw as Record<string, unknown>;
  const name = typeof row["name"] === "string" ? row["name"] : "";
  if (name === "") return null;
  const id = typeof row["id"] === "string" && row["id"] !== "" ? row["id"] : `${kind}-${index}`;
  const priceRaw = row["price"];
  let price: CardPrice | null = null;
  if (typeof priceRaw === "object" && priceRaw !== null) {
    const p = priceRaw as Record<string, unknown>;
    const amount = typeof p["amount"] === "number" ? p["amount"] : 0;
    const currency = p["currency"] === "USD" ? "USD" : "CNY";
    const unit = p["unit"];
    const units = ["image", "second", "call", "download", "ktoken"];
    if (typeof unit === "string" && units.includes(unit)) {
      price = { amount, currency, unit: unit as CardPrice["unit"] };
    }
  }
  const meta: Record<string, string> = {};
  if (typeof row["meta"] === "object" && row["meta"] !== null) {
    for (const [key, value] of Object.entries(row["meta"] as Record<string, unknown>)) {
      if (typeof value === "string") meta[key] = value;
    }
  }
  const modality = row["modality"];
  const modalities = ["text", "image", "video", "audio", "3dgs", "mesh"];
  const status = row["status"] === "not-installed" ? "not-installed" : "ready";
  return {
    id,
    kind,
    name,
    description: typeof row["description"] === "string" ? row["description"] : "",
    ...(typeof modality === "string" && modalities.includes(modality)
      ? { modality: modality as ResourceCard["modality"] }
      : {}),
    status,
    price,
    meta,
    ...(typeof row["thumb"] === "string" ? { thumb: row["thumb"] } : {}),
  };
}

/** Normalize both `/info` shapes: flat `cards` or per-kind arrays. */
function readPayload(body: unknown): InfoPayload {
  if (typeof body !== "object" || body === null) return { cards: [] };
  const row = body as Record<string, unknown>;
  const cards: ResourceCard[] = [];
  if (Array.isArray(row["cards"])) {
    row["cards"].forEach((entry, index) => {
      const kindRaw = (entry as Record<string, unknown> | null)?.["kind"];
      const kind: CardKind =
        kindRaw === "models" || kindRaw === "tools" || kindRaw === "skills" || kindRaw === "assets"
          ? kindRaw
          : "models";
      const card = readCard(entry, kind, index);
      if (card !== null) cards.push(card);
    });
  } else {
    for (const kind of ["models", "tools", "skills", "assets"] as CardKind[]) {
      const list = row[kind];
      if (!Array.isArray(list)) continue;
      list.forEach((entry, index) => {
        const card = readCard(entry, kind, index);
        if (card !== null) cards.push(card);
      });
    }
  }
  const usage: Record<string, number> = {};
  if (typeof row["usage"] === "object" && row["usage"] !== null) {
    for (const [key, value] of Object.entries(row["usage"] as Record<string, unknown>)) {
      if (typeof value === "number" && Number.isFinite(value)) usage[key] = value;
    }
  }
  const engineRaw = row["engine"];
  const engine =
    typeof engineRaw === "object" && engineRaw !== null
      ? {
          gpu: typeof (engineRaw as Record<string, unknown>)["gpu"] === "string" ? String((engineRaw as Record<string, unknown>)["gpu"]) : "",
          vramMb: typeof (engineRaw as Record<string, unknown>)["vramMb"] === "number" ? Number((engineRaw as Record<string, unknown>)["vramMb"]) : 0,
          version: typeof (engineRaw as Record<string, unknown>)["version"] === "string" ? String((engineRaw as Record<string, unknown>)["version"]) : "",
        }
      : undefined;
  return { cards, usage, ...(engine === undefined ? {} : { engine }) };
}

function describeError(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError") return "连接超时";
    return error.message;
  }
  return String(error);
}

/**
 * ACT: Supply 驱动路由的清单发布。把当前“已连接”接入的模型卡 id 按供应商类型
 * 汇报给网关 `POST /comfy/api/supply-inventory`，执行器据此把生成器节点配置的
 * model pin 解析到真正提供该模型的后端（comfy / bailian）。fire-and-forget：
 * 失败绝不阻塞 UI——网关在收不到清单时回退到“打包权重命中→comfy，否则 Bailian”
 * 的兜底规则。每次握手/断开后重发，快照始终反映当前连接集（掉线的退出、新连的加入）。
 */
function publishInventory(): void {
  const entries = providers.value
    .filter((row) => row.status === "connected" && row.providerType !== undefined)
    .map((row) => ({
      providerType: row.providerType as string,
      modelIds: row.cards.filter((card) => card.kind === "models").map((card) => card.id),
    }));
  void fetch("/comfy/api/supply-inventory", {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify({ providers: entries }),
    signal: AbortSignal.timeout(6000),
  }).catch(() => {
    /* 网关不可达：执行器保留其兜底路由 */
  });
}

/**
 * ACT: 连接握手本体（用户主动 connect 与载入后台重验证共用）。ensure=true 保留
 * 本机 ComfyUI 的生命周期语义（未启动则经 /local-comfy/ensure 拉起）；ensure=false
 * 为纯探针：只问引擎/平台当下是否可达，绝不副作用拉起或关停任何服务。
 */
async function handshake(provider: ProviderRecord, ensure: boolean): Promise<void> {
  provider.status = "connecting";
  provider.error = null;
  try {
    if (ensure && provider.providerType === "local-comfy") {
      const ensured = await fetch("/local-comfy/ensure", {
        method: "POST",
        signal: AbortSignal.timeout(150_000),
      });
      if (!ensured.ok) {
        const body = (await ensured.json().catch(() => null)) as { error?: string } | null;
        throw new Error(typeof body?.error === "string" && body.error !== "" ? body.error : `HTTP ${ensured.status}`);
      }
    }
    let payload: InfoPayload;
    if (provider.providerType !== undefined) {
      // ACT: 类型化接入：把字段所填信息交给同源桥 /supply-probe，由桥按供应商类型
      // 真实访问对应平台（百炼/火山/Anthropic/OpenAI 模型列表，ComfyUI 引擎状态）；
      // 上游错误原样透传，绝不伪造卡片。
      const res = await fetch("/supply-probe", {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({ type: provider.providerType, fields: provider.fields ?? {} }),
        signal: AbortSignal.timeout(12000),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(typeof body?.error === "string" && body.error !== "" ? body.error : `HTTP ${res.status}`);
      }
      payload = readPayload(await res.json());
    } else {
      const base = provider.baseUrl.trim().replace(/\/+$/, "");
      const headers: Record<string, string> = {};
      if (provider.apiKey.trim() !== "") headers["Authorization"] = `Bearer ${provider.apiKey.trim()}`;
      const res = await fetch(`${base}/info`, { headers, signal: AbortSignal.timeout(8000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      payload = readPayload(await res.json());
    }
    provider.cards = payload.cards;
    // Keep recorded usage; seed counts for cards newly appeared in /info.
    const usage: Record<string, number> = { ...provider.usage };
    for (const card of payload.cards) {
      if (usage[card.id] === undefined) usage[card.id] = payload.usage?.[card.id] ?? 0;
    }
    provider.usage = usage;
    if (payload.engine !== undefined) provider.engine = payload.engine;
    provider.status = "connected";
    provider.connectedAt = Date.now();
  } catch (caught) {
    provider.status = "error";
    provider.error = describeError(caught);
  }
  // ACT: 无论握手成功与否都重发清单——成功则该接入的模型加入路由快照，失败（翻 error）
  // 则其模型退出快照，执行器不会再把 pin 误路由到刚掉线的后端。
  publishInventory();
}

/**
 * Create (or reuse) the singleton provider registry handle.
 * @returns the {@link ProvidersHandle}.
 */
export function useProviders(): ProvidersHandle {
  const busy = computed(() => providers.value.some((row) => row.status === "connecting"));

  function byId(id: string): ProviderRecord | undefined {
    return providers.value.find((row) => row.id === id);
  }

  function cardsOf(kind: CardKind): CardFeedRow[] {
    const rows: CardFeedRow[] = [];
    for (const provider of providers.value) {
      // ACT: 真实供应未连接时其模型/资产不可用，Plugin 子页不再列出（种子目录的
      // 遗留卡片也不露出）；演示目录源（demo，无连接流程）照旧列出并挂离线徽标。
      if (provider.demo !== true && provider.status !== "connected") continue;
      for (const card of provider.cards) {
        if (card.kind === kind) rows.push({ card, provider });
      }
    }
    return rows;
  }

  function cardState(row: CardFeedRow): "ready" | "not-installed" | "offline" {
    if (row.provider.status !== "connected") return "offline";
    return row.card.status === "ready" ? "ready" : "not-installed";
  }

  async function connect(id: string): Promise<void> {
    const provider = byId(id);
    if (provider === undefined || provider.status === "connecting") return;
    await handshake(provider, true);
  }

  /** Probe-only re-handshake (load-time revalidation / honest offline flip). */
  async function revalidate(id: string): Promise<void> {
    const provider = byId(id);
    if (provider === undefined || provider.status === "connecting") return;
    await handshake(provider, false);
  }

  async function disconnect(id: string): Promise<void> {
    const provider = byId(id);
    if (provider === undefined) return;
    // ACT: 本机 ComfyUI 生命周期（Disconnect 语义）：先断开 DSH 与引擎的连接，
    // 再经桥 /local-comfy/halt（server/comfy_stop.sh）关停本机 ComfyUI 服务。
    provider.status = "disconnected";
    provider.error = null;
    if (provider.providerType === "local-comfy") {
      try {
        const halted = await fetch("/local-comfy/halt", {
          method: "POST",
          signal: AbortSignal.timeout(90_000),
        });
        if (!halted.ok) {
          const body = (await halted.json().catch(() => null)) as { error?: string } | null;
          provider.error = typeof body?.error === "string" && body.error !== "" ? body.error : `HTTP ${halted.status}`;
        }
      } catch (caught) {
        provider.error = describeError(caught);
      }
    }
    // ACT: 断开后重发清单，掉线接入的模型即从路由快照中移除。
    publishInventory();
  }

  function save(record: ProviderRecord): void {
    const index = providers.value.findIndex((row) => row.id === record.id);
    if (index === -1) providers.value.push(record);
    else providers.value[index] = record;
  }

  function remove(id: string): ProviderSnapshot | null {
    const index = providers.value.findIndex((row) => row.id === id);
    if (index === -1) return null;
    const record = providers.value[index]!;
    providers.value.splice(index, 1);
    return { record, index };
  }

  function restore(snapshot: ProviderSnapshot): void {
    if (providers.value.some((row) => row.id === snapshot.record.id)) return;
    const at = Math.min(snapshot.index, providers.value.length);
    providers.value.splice(at, 0, snapshot.record);
  }

  function recordUsage(providerId: string, cardId: string, n = 1): void {
    const provider = byId(providerId);
    if (provider === undefined) return;
    provider.usage = { ...provider.usage, [cardId]: (provider.usage[cardId] ?? 0) + n };
  }

  function costOf(provider: ProviderRecord): number {
    let total = 0;
    for (const card of provider.cards) {
      if (card.price === null) continue;
      total += card.price.amount * (provider.usage[card.id] ?? 0);
    }
    return total;
  }

  const totalCost = computed(() => providers.value.reduce((sum, row) => sum + costOf(row), 0));

  function priceLabel(price: CardPrice | null): string {
    if (price === null || price.amount === 0) return "免费";
    const symbol = price.currency === "USD" ? "$" : "¥";
    return `${symbol}${price.amount}`;
  }

  return {
    providers,
    loadFor,
    busy,
    verifying,
    cardsOf,
    cardState,
    byId,
    connect,
    revalidate,
    disconnect,
    save,
    remove,
    restore,
    recordUsage,
    costOf,
    totalCost,
    priceLabel,
  };
}

/** Kind display keys shared by Provider page filters and badges. */
export const PROVIDER_KIND_LABEL: Record<ProviderKind, string> = {
  comfy: "ComfyUI GPU",
  llm: "大模型平台",
  mcp: "MCP 工具",
  skills: "技能注册表",
  assets: "资产库",
};

/** Billing-unit display keys; the UI wraps them in translate(). */
export const PRICE_UNIT_LABEL: Record<CardPrice["unit"], string> = {
  image: "每张图",
  second: "每秒",
  call: "每次调用",
  download: "每次下载",
  ktoken: "每千 token",
  mtoken: "每百万 token",
};