// 任务循环预算与断路器（移植自 cmspark loop-state，裁剪 token 计量——chat() 不回传 usage）：
// 预算是硬门：轮数、墙钟任一超限即停并诚实报告；停掉的循环绝不自动复活，续跑必须显式重开。
export type TaskLoopStatus =
  | "active"
  | "completed"
  | "stopped_budget"
  | "stopped_user"
  | "stopped_stall"
  | "stopped_error"
  | "stopped_no_checklist";

export interface TaskLoopState {
  status: TaskLoopStatus;
  /** 最近一次（重）开预算窗的时间 */
  armedAtMs: number;
  /** 预算窗墙钟锚点 */
  startedAtMs: number;
  /** 本预算窗时长 */
  wallClockMs: number;
  /** 本预算窗已消耗轮数 */
  runsUsed: number;
  /** 本预算窗轮数上限 */
  maxRuns: number;
  /** 超限维度（status=stopped_budget 时记录） */
  budgetStop?: "runs" | "wall_clock";
}

export const DEFAULT_TASK_BUDGET = { maxRuns: 12, wallClockMin: 10 } as const;
/** 连续 N 轮既无新打勾也无成功动作 → 停滞断路 */
export const STALL_ROUNDS = 3;

const STATUSES = new Set<TaskLoopStatus>([
  "active",
  "completed",
  "stopped_budget",
  "stopped_user",
  "stopped_stall",
  "stopped_error",
  "stopped_no_checklist",
]);

function num(raw: unknown, min: number, max: number): number | null {
  const n = typeof raw === "string" ? Number(raw) : raw;
  if (typeof n !== "number" || !Number.isFinite(n)) return null;
  if (n < min || n > max) return null;
  return n;
}

/** 持久化恢复路径：非法负载返回 null（调用方按"无任务"处理）。 */
export function sanitizeTaskState(raw: unknown): TaskLoopState | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (!STATUSES.has(o.status as TaskLoopStatus)) return null;
  const startedAtMs = num(o.startedAtMs, 0, Number.MAX_SAFE_INTEGER);
  const wallClockMs = num(o.wallClockMs, 60_000, 24 * 60 * 60 * 1000);
  const runsUsed = num(o.runsUsed, 0, 1000);
  const maxRuns = num(o.maxRuns, 1, 1000);
  const armedAtMs = num(o.armedAtMs, 0, Number.MAX_SAFE_INTEGER);
  if (startedAtMs === null || wallClockMs === null || runsUsed === null || maxRuns === null || armedAtMs === null) {
    return null;
  }
  const state: TaskLoopState = { status: o.status as TaskLoopStatus, armedAtMs, startedAtMs, wallClockMs, runsUsed, maxRuns };
  if (o.budgetStop === "runs" || o.budgetStop === "wall_clock") state.budgetStop = o.budgetStop;
  return state;
}

/** 预算硬门：排下一轮前检查。 */
export function loopBudgetExceeded(
  s: Pick<TaskLoopState, "runsUsed" | "startedAtMs" | "wallClockMs" | "maxRuns">,
  nowMs: number,
): "runs" | "wall_clock" | null {
  if (s.runsUsed >= s.maxRuns) return "runs";
  if (nowMs - s.startedAtMs > s.wallClockMs) return "wall_clock";
  return null;
}

/** 全新开窗。 */
export function armLoop(wallClockMs: number, maxRuns: number, nowMs = Date.now()): TaskLoopState {
  return { status: "active", armedAtMs: nowMs, startedAtMs: nowMs, wallClockMs, runsUsed: 0, maxRuns };
}

/** 显式续跑（继续执行按钮）：重开完整预算窗（轮数与墙钟都重置），保留清单进度。 */
export function rearmLoop(prev: TaskLoopState, nowMs = Date.now()): TaskLoopState {
  return { status: "active", armedAtMs: nowMs, startedAtMs: nowMs, wallClockMs: prev.wallClockMs, runsUsed: 0, maxRuns: prev.maxRuns };
}
