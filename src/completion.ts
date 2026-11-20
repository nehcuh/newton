// 完成判定（移植自 cmspark completion-predicate，双层验证）：
// 机器层——清单全部打勾 + 收尾轮零动作块；语义层——sb-done 声明的 ids ⊆ 已打勾 ids
// ∪ 无绑定动作 ids。无 tool 的纯综合步骤（如"整理成清单"）没有机器证据可等，
// 成果写进回复后随声明勾掉（claimTickIds）；绑定动作的未勾步骤永远不可声明。
import type { RunProgress, RunProgressItem } from "./progress";

export interface CompletionClaim {
  itemIds: string[];
}

export interface CompletionInput {
  runProgress: RunProgress | null | undefined;
  /** 收尾轮发出的动作块数量；完成判定要求为 0 */
  closingTurnToolCalls: number;
  claim?: CompletionClaim | null;
}

export type CompletionRejectionReason = "no-evidence-items" | "unticked-items" | "closing-turn-tool-calls";

export type CompletionVerdict =
  | { kind: "complete"; tickedIds: string[]; claimTickIds: string[] }
  | { kind: "claim-rejected"; reasons: CompletionRejectionReason[]; invalidClaimIds: string[]; steer: string }
  | { kind: "request-claim"; tickedIds: string[]; steer: string }
  | { kind: "incomplete"; reasons: CompletionRejectionReason[]; untickedIds: string[] };

function evidenceItems(progress: RunProgress | null | undefined): RunProgressItem[] {
  if (!progress || !Array.isArray(progress.items)) return [];
  return progress.items.filter((it) => it && (it.source === "seed" || it.source === "user"));
}

function machineReasons(input: CompletionInput, items: RunProgressItem[]): CompletionRejectionReason[] {
  const reasons: CompletionRejectionReason[] = [];
  if (items.length === 0) reasons.push("no-evidence-items");
  if (items.some((it) => it.done !== true)) reasons.push("unticked-items");
  if (input.closingTurnToolCalls > 0) reasons.push("closing-turn-tool-calls");
  return reasons;
}

const fmt = (it: RunProgressItem) => `${it.id}（${it.text}）`;

/**
 * 判定矩阵：
 * - 有声明 ∧（引用了未勾且带绑定动作的 id ∨ 未勾步骤未被声明覆盖 ∨ 收尾轮有动作块 ∨ 声明为空）
 *   → claim-rejected（steer 直指问题项）
 * - 无声明 ∧ 机器层不过 → incomplete
 * - 无声明 ∧ 机器层全过 → request-claim（索要一轮声明）
 * - 有声明 ∧ 未勾项全部为无绑定动作且被声明覆盖 ∧ 收尾轮零动作 → complete（声明勾掉无绑定项）
 */
export function evaluateCompletion(input: CompletionInput): CompletionVerdict {
  const items = evidenceItems(input.runProgress);
  const ticked = items.filter((it) => it.done === true);
  const unticked = items.filter((it) => it.done !== true);
  const tickedIds = ticked.map((it) => it.id);
  const reasons = machineReasons(input, items);

  const claim = input.claim;
  if (claim) {
    const tickedSet = new Set(tickedIds);
    const claimable = unticked.filter((it) => !it.tool); // 无绑定动作 → 可随声明勾掉
    const claimableSet = new Set(claimable.map((it) => it.id));
    const claimIds = Array.isArray(claim.itemIds) ? claim.itemIds.map(String) : [];
    const claimedSet = new Set(claimIds);
    const invalidClaimIds = [...new Set(claimIds.filter((id) => !tickedSet.has(id) && !claimableSet.has(id)))];
    const uncovered = unticked.filter((it) => !claimedSet.has(it.id));
    const hardReasons = reasons.filter((r) => r !== "unticked-items"); // 未勾改由声明覆盖判定
    if (invalidClaimIds.length > 0 || uncovered.length > 0 || claimIds.length === 0 || hardReasons.length > 0) {
      const parts: string[] = ["完成声明被拒绝。"];
      if (invalidClaimIds.length > 0)
        parts.push(`声明引用了未打勾且带绑定动作的步骤: ${invalidClaimIds.join("、")}——绑定动作的步骤只能由系统在其动作执行成功后打勾。`);
      if (uncovered.length > 0) parts.push(`未打勾步骤未被声明覆盖: ${uncovered.map(fmt).join("；")}。`);
      if (hardReasons.includes("closing-turn-tool-calls")) parts.push("本轮仍发出了动作块，先等系统执行并回喂结果。");
      if (claimIds.length === 0) parts.push("空声明不构成完成证据。");
      parts.push("请继续执行未完成步骤；无绑定动作的纯综合步骤，把成果写进回复后随 sb-done 一并声明即可。");
      return { kind: "claim-rejected", reasons, invalidClaimIds, steer: parts.join("") };
    }
    return { kind: "complete", tickedIds, claimTickIds: claimable.filter((it) => claimedSet.has(it.id)).map((it) => it.id) };
  }

  if (reasons.length > 0) {
    return { kind: "incomplete", reasons, untickedIds: unticked.map((it) => it.id) };
  }
  return {
    kind: "request-claim",
    tickedIds,
    steer: `全部步骤已由系统打勾（${tickedIds.join("、")}）。请发 sb-done 声明完成，items 只引用以上已打勾的 id，并在声明后用两三句话向用户总结成果。`,
  };
}
