// 无效会话清理规则（移植自 cmspark cleanup-rules，裁剪为确定性子集）：
// autoDelete 仅限无歧义垃圾——空会话、单轮无动作无附件的纯壳会话。
// 含动作块 / 含附件 / ≥2 轮真实对话 / 有任务状态 / 是分支的一律保留。
import type { ChatSession } from "./sessions";

const FEEDBACK_MARK = "[动作执行结果]";

export type CleanupReason = "empty" | "short_orphan";

export interface CleanupVerdict {
  reason?: CleanupReason;
  detail: string;
  confidence: number;
  autoDelete: boolean;
}

const KEEP: CleanupVerdict = { detail: "", confidence: 0, autoDelete: false };

export function classifySession(s: ChatSession): CleanupVerdict {
  if (s.task || s.branchOf) return KEEP;
  if (!s.messages || s.messages.length === 0) {
    return { reason: "empty", detail: "空会话", confidence: 0.95, autoDelete: true };
  }
  const hasAction = s.messages.some((m) => m.role === "assistant" && m.content.includes("sb-action"));
  if (hasAction) return KEEP;
  const hasAttachment = s.messages.some((m) => m.attachments?.length);
  if (hasAttachment) return KEEP;
  const realUserTurns = s.messages.filter(
    (m) => m.role === "user" && !m.content.startsWith(FEEDBACK_MARK) && m.content.trim(),
  ).length;
  if (realUserTurns >= 2) return KEEP;
  return {
    reason: "short_orphan",
    detail: `仅 ${realUserTurns} 轮真实对话，无动作无附件`,
    confidence: 0.9,
    autoDelete: true,
  };
}
