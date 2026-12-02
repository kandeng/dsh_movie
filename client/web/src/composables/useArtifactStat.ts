import { reactive } from "vue";

// ACT: 工作区视频「贴牌」卡片的探活状态机（计划 Task 5）。
// 网关 Range 路由对缺失/无权的构件返回 404/403，据此把卡片渲染成「可播」或「不可用/已过期」，
// 而不是丢一个坏掉的播放器给用户。探活按 URL 去重并缓存，同一构件在时间线/广场多处只探一次。
export type ArtifactStat = "checking" | "playable" | "unavailable";

// 模块级单例：reactive Map 让模板里经 artifactStat(url) 读取的结果在探活完成后自动重渲染。
const stats = reactive(new Map<string, ArtifactStat>());
const inflight = new Set<string>();

function probe(url: string) {
  if (!url || inflight.has(url) || stats.has(url)) return;
  inflight.add(url);
  // HEAD 只取响应头（网关 HEAD 分支返回 headers-only）：resp.ok 即可播，404/403/网络错误即不可用。
  fetch(url, { method: "HEAD" })
    .then(resp => { stats.set(url, resp.ok ? "playable" : "unavailable"); })
    .catch(() => { stats.set(url, "unavailable"); })
    .finally(() => { inflight.delete(url); });
}

/**
 * 同步读取构件的可播状态；首次访问返回 "checking" 并在微任务里发起 HEAD 探活
 * （异步 set，避免在渲染期间同步修改 reactive 状态触发告警）。空 URL 直接判不可用。
 */
export function artifactStat(url: string): ArtifactStat {
  if (!url) return "unavailable";
  const cached = stats.get(url);
  if (cached !== undefined) return cached;
  queueMicrotask(() => probe(url));
  return "checking";
}

export function useArtifactStat() {
  return { stats, artifactStat };
}
