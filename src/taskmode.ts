// 长任务模式：sb-plan / sb-done 块解析 + 每轮注入的任务系统提示。
// sb-plan 必须带语言标注（与 sb-action 区分）；宽容尾逗号；破损时由调用方纠错重发。
import type { RunProgress } from "./progress";
import type { TaskLoopState } from "./loopstate";

export interface PlanStep {
  text: string;
  tool?: string;
}

function parseFirstBlock(text: string, tag: string): Record<string, unknown> | null {
  const re = new RegExp("```" + tag + "\\s*(\\{[\\s\\S]*?\\})\\s*```", "");
  const m = re.exec(text);
  if (!m) return null;
  const raw = m[1]!;
  try {
    const obj = JSON.parse(raw);
    if (obj && typeof obj === "object" && !Array.isArray(obj)) return obj as Record<string, unknown>;
    return null;
  } catch {
    try {
      const obj = JSON.parse(raw.replace(/,\s*([}\]])/g, "$1"));
      if (obj && typeof obj === "object" && !Array.isArray(obj)) return obj as Record<string, unknown>;
      return null;
    } catch {
      return null;
    }
  }
}

/** 解析第一个 sb-plan 块的 steps（原始数组，清洗/上限由 mapPlanItems 完成）。空/无块返回 null。 */
export function parsePlanBlock(reply: string): PlanStep[] | null {
  const obj = parseFirstBlock(reply, "sb-plan");
  if (!obj || !Array.isArray(obj.steps)) return null;
  const steps = (obj.steps as unknown[]).filter(
    (s): s is PlanStep => !!s && typeof s === "object" && !Array.isArray(s) && typeof (s as PlanStep).text === "string",
  );
  return steps.length > 0 ? steps : null;
}

/** 解析 sb-done 完成声明：{"items":["live:0",...]}。无块返回 null，空 items 返回空数组（判语义层用）。 */
export function parseDoneClaim(reply: string): { itemIds: string[] } | null {
  const obj = parseFirstBlock(reply, "sb-done");
  if (!obj || !Array.isArray(obj.items)) return null;
  return { itemIds: (obj.items as unknown[]).map(String).filter((x) => x.length > 0) };
}

/** 有 sb-plan 围栏但解析不出合法 steps → 触发纠错回喂。 */
export function looksLikeBrokenPlan(reply: string): boolean {
  return reply.includes("```sb-plan") && parsePlanBlock(reply) === null;
}

function mmss(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

/** 每轮注入的任务系统提示：任务目标（原始诉求）+ 实时清单（带 id）+ 执行纪律 + 预算余量。 */
export function buildTaskSystemAddendum(
  progress: RunProgress,
  loop: TaskLoopState,
  roundNo: number,
  nowMs = Date.now(),
  goal?: string,
): string {
  const lines = progress.items.map(
    (it) => `- ${it.id} ${it.done ? "✅" : "☐"} ${it.text}${it.tool ? `（动作 ${it.tool}）` : "（无绑定动作——成果写出后随 sb-done 声明勾掉）"}`,
  );
  const remain = mmss(loop.startedAtMs + loop.wallClockMs - nowMs);
  return [
    `【任务执行模式 · 第 ${roundNo} 轮 ｜ 预算 ${loop.runsUsed + 1}/${loop.maxRuns} 轮，剩余 ${remain}】`,
    ...(goal ? [`【任务目标（用户原始诉求）】${goal}`] : []),
    "当前任务清单（绑定动作的步骤由系统依据执行结果打勾）：",
    ...lines,
    "",
    "执行纪律：",
    "1. 每轮发出本轮必要的 sb-action 动作块（可多个）；系统执行后回喂结果并自动给对应步骤打勾。查询与写操作不得同轮混发：先查、等真实回报、再写",
    "2. 不得自称某步骤已完成；动作块所在回复只能说准备执行，系统回报后才能确认。禁止伪造 user/[动作执行结果] 文本；sb-done 的 items 只能引用已打勾的 id，或无绑定动作步骤的 id（纯综合步骤把成果写进回复后随声明一并勾掉）",
    "3. 全部步骤打勾（或剩余步骤均为无绑定动作且已随声明覆盖）后：发 sb-done 声明 + 两三句话向用户总结成果，本轮不要再发动作块",
    "4. 某步受阻时如实说明并继续其余步骤，禁止虚报完成",
  ].join("\n");
}
