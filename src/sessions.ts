import type { ChatMessage } from "./llm";
import type { SessionDigestData } from "./digest";
import type { RunProgress } from "./progress";
import type { TaskLoopState } from "./loopstate";

export interface ChatSession {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messages: ChatMessage[];
  /** 分支来源会话 id：从此会话某消息处 fork 出的本会话 */
  branchOf?: string;
  /** 后台沉淀索引（含内容指纹；distilledAt 是防重复抽取的幂等门） */
  digest?: SessionDigestData;
  distilledAt?: number;
  distilledTo?: string;
  /** 长任务状态：清单 + 预算窗（中断后可显式续跑）+ 原始诉求（长循环防窗口滑出后丢目标） */
  task?: { progress: RunProgress; loop: TaskLoopState; goal?: string };
}

export const SESSION_CAP = 100;
const FEEDBACK_MARK = "[动作执行结果]";

export function newSessionId(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

export function makeTitle(messages: ChatMessage[]): string {
  const first = messages.find((m) => m.role === "user" && !m.content.startsWith(FEEDBACK_MARK));
  const t = (first?.content ?? "新会话").replace(/\s+/g, " ").trim();
  return t.slice(0, 24);
}

export function sortSessions(list: ChatSession[]): ChatSession[] {
  return [...list].sort((a, b) => b.updatedAt - a.updatedAt);
}

/** 插入或更新会话，返回按 updatedAt 降序、裁剪到上限的新列表。 */
export function upsertSession(list: ChatSession[], s: ChatSession): ChatSession[] {
  const i = list.findIndex((x) => x.id === s.id);
  const next = [...list];
  if (i >= 0) next[i] = s;
  else next.push(s);
  return sortSessions(next).slice(0, SESSION_CAP);
}

export function relTime(ts: number, now = Date.now()): string {
  const d = now - ts;
  if (d < 60_000) return "刚刚";
  if (d < 3_600_000) return `${Math.floor(d / 60_000)} 分钟前`;
  if (d < 86_400_000) return `${Math.floor(d / 3_600_000)} 小时前`;
  if (d < 172_800_000) return "昨天";
  const dt = new Date(ts);
  return `${dt.getMonth() + 1}-${dt.getDate()}`;
}
