// 任务清单（移植自 cmspark RunProgress，裁剪 model_draft 层）：
// 步骤由 sb-plan 生成（source=seed）；打勾是证据绑定的——只有步骤绑定的动作
// 执行成功才由驱动打勾，模型自报完成不构成证据；无 tool 的步骤只能用户手动打勾。
import { ACTION_NAMES } from "./actions";

export const TASK_CAPS = { max: 8, len: 120 } as const;

export interface RunProgressItem {
  id: string;
  text: string;
  done: boolean;
  source: "seed" | "user";
  /** 证据绑定：该步骤由哪个动作的成功执行打勾（ACTION_NAMES 之一）。缺省 = 仅用户可勾 */
  tool?: string;
}

export type RunProgress = { items: RunProgressItem[] };

const SOURCES = new Set<RunProgressItem["source"]>(["seed", "user"]);

function scrubText(raw: unknown, len: number): string {
  return String(raw ?? "")
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, len);
}

function scrubId(raw: unknown, fallback: string): string {
  const id = String(raw ?? "")
    .replace(/[^a-zA-Z0-9:_-]/g, "")
    .slice(0, 64);
  return id || fallback;
}

function scrubTool(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const t = raw.replace(/[\x00-\x1F\x7F]/g, "").trim();
  if (!(ACTION_NAMES as readonly string[]).includes(t)) return undefined;
  return t;
}

/** sb-plan 的 steps → 可打勾的 seed 项：强制 id live:{i}、done:false；tool 只认合法动作名。 */
export function mapPlanItems(steps: unknown): RunProgressItem[] {
  if (!Array.isArray(steps)) return [];
  const rows: RunProgressItem[] = [];
  for (let i = 0; i < steps.length && rows.length < TASK_CAPS.max; i++) {
    const row = steps[i];
    if (!row || typeof row !== "object" || Array.isArray(row)) continue;
    const o = row as Record<string, unknown>;
    const text = scrubText(o.text, TASK_CAPS.len);
    if (!text) continue;
    const item: RunProgressItem = { id: `live:${rows.length}`, text, done: false, source: "seed" };
    const tool = scrubTool(o.tool);
    if (tool) item.tool = tool;
    rows.push(item);
  }
  return rows;
}

/** 会话恢复路径：清洗持久化的不可信数据（防脏 JSON 打穿 UI）。 */
export function sanitizeRunProgress(raw: unknown): RunProgress {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { items: [] };
  const list = (raw as { items?: unknown }).items;
  if (!Array.isArray(list)) return { items: [] };
  const items: RunProgressItem[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < list.length && items.length < TASK_CAPS.max; i++) {
    const row = list[i];
    if (!row || typeof row !== "object" || Array.isArray(row)) continue;
    const o = row as Record<string, unknown>;
    if (!SOURCES.has(o.source as RunProgressItem["source"])) continue;
    const text = scrubText(o.text, TASK_CAPS.len);
    if (!text) continue;
    let id = scrubId(o.id, `rp:${i}`);
    if (seen.has(id)) id = `${id}:${i}`;
    seen.add(id);
    const item: RunProgressItem = { id, text, done: o.done === true, source: o.source as RunProgressItem["source"] };
    const tool = scrubTool(o.tool);
    if (tool) item.tool = tool;
    items.push(item);
  }
  return { items };
}

/**
 * 证据打勾：仅当 ev.success 时，勾掉最旧的「未勾 + tool 精确匹配」项。
 * 失败、无匹配、无 tool 项一律原样返回（引用相等，调用方可据此判"无变化"）。
 */
export function applyToolResult(progress: RunProgress, ev: { tool: string; success: boolean }): RunProgress {
  if (ev.success !== true) return progress;
  const tool = typeof ev.tool === "string" ? ev.tool : "";
  if (!tool) return progress;
  const items = progress?.items;
  if (!Array.isArray(items) || items.length === 0) return progress;
  const idx = items.findIndex((it) => it && it.done !== true && it.tool === tool);
  if (idx < 0) return progress;
  const next = items.slice();
  next[idx] = { ...next[idx]!, done: true };
  return { items: next };
}

/** 用户手动勾/取消（按精确 id；缺 id 原样返回）。 */
export function userToggle(progress: RunProgress, itemId: string): RunProgress {
  const id = typeof itemId === "string" ? itemId : "";
  if (!id) return progress;
  const items = progress?.items;
  if (!Array.isArray(items) || items.length === 0) return progress;
  const idx = items.findIndex((it) => it && it.id === id);
  if (idx < 0) return progress;
  const next = items.slice();
  next[idx] = { ...next[idx]!, done: !next[idx]!.done };
  return { items: next };
}

/** sb-done 声明打勾：仅未勾 ∧ 无绑定动作的项可被勾掉（带 tool 的项必须走证据路径）。 */
export function claimTick(progress: RunProgress, ids: string[]): RunProgress {
  const set = new Set(ids);
  const items = progress?.items;
  if (!Array.isArray(items) || items.length === 0 || set.size === 0) return progress;
  let changed = false;
  const next = items.map((it) => {
    if (it && !it.done && !it.tool && set.has(it.id)) {
      changed = true;
      return { ...it, done: true };
    }
    return it;
  });
  return changed ? { items: next } : progress;
}
