// 周期报告（周报/月报/日记）：真实数据聚合 + 确定性渲染 + LLM 只产洞察段。
// 纪律：报告是记录，数据一律由执行器从库内卡片聚合（模型不转述数字）；
// 洞察（💡 节）是模型唯一自由度，须基于给定数据、脱敏、限量；
// 路径确定性（周报 2026-W47 / 月报 2026-11）→ 文件存在即幂等。
// 纯函数层不 import actions.ts（避免环）：CardRow 结构兼容即可。
import { chat, type LLMConfig } from "./llm";
import { redactSecrets } from "./digest";
import { localNow, validateCard, parseFm, splitFm, SESSION_RE, sessionMinutes, stampMs, validStamp, wikilinkStem } from "./contract";

export type PeriodRange = "week" | "month" | "day";

export interface PeriodWindow {
  range: PeriodRange;
  /** 周：2026-W47；月：2026-11 */
  label: string;
  from: string;
  to: string;
  /** 锚定日期：周一 / 月 1 日（写进 frontmatter date） */
  anchor: string;
  title: string;
}

export interface PeriodItem {
  path: string;
  name: string;
  date: string;
  extra?: string;
}

export interface HabitStat {
  path: string;
  name: string;
  count: number;
  dates: string[];
}

/** 任务投入（sessions 按起始日归属窗口，分钟计）。 */
export interface FocusStat {
  path: string;
  name: string;
  minutes: number;
}

export interface FocusAreaStat {
  area: string;
  minutes: number;
}

export interface PeriodData {
  tasksDone: PeriodItem[];
  tasksCreated: PeriodItem[];
  /** 窗口期内到期的开放任务（日记「今日到期」节；逾期含 ⚠ 标记）。 */
  tasksDue: PeriodItem[];
  meetings: PeriodItem[];
  habits: HabitStat[];
  knowledge: PeriodItem[];
  /** 窗口期内新建的笔记（clip/learning/inspiration/blog 等全 subtype，日记「今日笔记」节）。 */
  notes: PeriodItem[];
  focus: FocusStat[];
  focusByArea: FocusAreaStat[];
  focusTotal: number;
  /** 进行中任务的未结算投入（分钟，按当下时刻折算，不写回卡片）。 */
  focusOpen: number;
  openNow: number;
  overdueNow: number;
}

export interface PeriodRow {
  path: string;
  basename: string;
  fm: Record<string, unknown>;
}

const DAY_MS = 86_400_000;
const P2 = (n: number) => String(n).padStart(2, "0");

function parseDate(ds: string): Date {
  return new Date(`${ds}T00:00:00`);
}

function fmtDate(d: Date): string {
  return `${d.getFullYear()}-${P2(d.getMonth() + 1)}-${P2(d.getDate())}`;
}

function addDays(ds: string, n: number): string {
  const d = parseDate(ds);
  d.setDate(d.getDate() + n);
  return fmtDate(d);
}

/** ISO-8601 周：周四定年（含 1 月 4 日的那周为 W1），周一为一周之始。纯函数不依赖 luxon。 */
export function isoWeek(ds: string): { year: number; week: number } {
  const d = parseDate(ds);
  const dow = (d.getDay() + 6) % 7; // Mon=0 … Sun=6
  const thursday = new Date(d.getFullYear(), d.getMonth(), d.getDate() - dow + 3);
  const year = thursday.getFullYear();
  const jan4 = new Date(year, 0, 4);
  const jan4Dow = (jan4.getDay() + 6) % 7;
  const week1Monday = new Date(year, 0, 4 - jan4Dow);
  const week = Math.floor((thursday.getTime() - week1Monday.getTime()) / (7 * DAY_MS)) + 1;
  return { year, week };
}

/** 生成日锚定的周期窗：周窗 = 止于生成日的往前 7 天（生成日 0=周日 → 恰为周一–周日整周；5=周五 → 上周六至本周五）。
 * 日窗 = 单日（offset 0=今天、1=昨天），from=to=anchor=目标日。 */
export function periodWindow(range: PeriodRange, offset: number, today: string, endDow = 0): PeriodWindow {
  const off = Math.max(0, Math.min(11, Math.floor(offset) || 0));
  const md = (ds: string) => `${ds.slice(5, 7)}.${ds.slice(8, 10)}`;
  if (range === "day") {
    const date = addDays(today, -off);
    return {
      range: "day",
      label: date,
      from: date,
      to: date,
      anchor: date,
      title: `日记 ${date}`,
    };
  }
  if (range === "week") {
    const dow = parseDate(today).getDay();
    const end = addDays(today, ((endDow - dow + 7) % 7) - 7 * off);
    const from = addDays(end, -6);
    const { year, week } = isoWeek(end);
    const label = `${year}-W${P2(week)}`;
    return {
      range,
      label,
      from,
      to: end,
      anchor: from,
      title: `周报 ${label}（${md(from)}–${md(end)}）`,
    };
  }
  const y0 = parseDate(today).getFullYear();
  const m0 = parseDate(today).getMonth() + 1;
  const y = y0 + Math.floor((m0 - 1 - off) / 12);
  const m = (((m0 - 1 - off) % 12) + 12) % 12 + 1;
  const lastDay = new Date(y, m, 0).getDate();
  const from = `${y}-${P2(m)}-01`;
  const to = `${y}-${P2(m)}-${P2(lastDay)}`;
  const label = `${y}-${P2(m)}`;
  return {
    range: "month",
    label,
    from,
    to,
    anchor: from,
    title: `月报 ${label}（${md(from)}–${md(to)}）`,
  };
}

/** journal 卡路径（daily 按年月分目录，weekly/monthly 扁平不分子目录）。 */
export function reportFileName(win: PeriodWindow): string {
  if (win.range === "day") return `05 Notes/Journal/Daily/${win.label.slice(0, 4)}/${win.label.slice(5, 7)}/📅 ${win.label}.md`;
  return win.range === "week"
    ? `05 Notes/Journal/Weekly/📊 周报_${win.label}.md`
    : `05 Notes/Journal/Monthly/📊 月报_${win.label}.md`;
}

const inWin = (ds: string, from: string, to: string) => {
  const d = String(ds ?? "").slice(0, 10);
  return !!d && d >= from && d <= to;
};

/** frontmatter 日期归一化：字符串 slice(0,10)；metadataCache 会把未加引号的 YAML 日期
 * 解析成对象（原生 Date / luxon DateTime），String() 形态不可靠——分别取本地年月日 / toISO。
 * 原生 Date 禁用 toISOString()（UTC 会把凌晨记成前一天）。 */
function fmDate(v: unknown): string {
  if (v == null) return "";
  if (typeof v === "string") return v.slice(0, 10);
  if (v instanceof Date) return `${v.getFullYear()}-${P2(v.getMonth() + 1)}-${P2(v.getDate())}`;
  const d = v as { toISO?: () => string | null; isValid?: boolean; year?: number; month?: number; day?: number };
  if (typeof d.toISO === "function" && d.isValid !== false) {
    const iso = d.toISO();
    if (iso) return iso.slice(0, 10);
  }
  if (typeof d.year === "number" && typeof d.month === "number" && typeof d.day === "number") {
    return `${d.year}-${P2(d.month)}-${P2(d.day)}`;
  }
  return String(v).slice(0, 10);
}

/** due 一律当真（v0.10.3 起 capture 不再播种假 due）；日期过 fmDate 归一（metadataCache 对象路径）。 */
function effectiveDue(fm: Record<string, unknown>): string {
  return fmDate(fm.due);
}

/** 聚合纯函数：从已加载的卡片行收割窗口期事实。 */
export function collectPeriodData(rows: PeriodRow[], win: PeriodWindow): PeriodData {
  const data: PeriodData = { tasksDone: [], tasksCreated: [], tasksDue: [], meetings: [], habits: [], knowledge: [], notes: [], focus: [], focusByArea: [], focusTotal: 0, focusOpen: 0, openNow: 0, overdueNow: 0 };
  const today = localNow().date;
  const areaMin = new Map<string, number>();
  for (const r of rows) {
    const t = String(r.fm.type ?? "");
    const name = (icon: unknown, fallback: unknown) => {
      const ic = String(icon ?? "").trim();
      const nm = String(fallback ?? "").replace(/[[\]|\r\n]/g, "").trim();
      return ic ? `${ic} ${nm}` : nm;
    };
    if (t === "task") {
      const nm = name(r.fm.icon, String(r.fm.title ?? r.basename));
      if (String(r.fm.status) === "done" && inWin(fmDate(r.fm.completedAt), win.from, win.to)) {
        data.tasksDone.push({ path: r.path, name: nm, date: fmDate(r.fm.completedAt) });
      }
      if (inWin(fmDate(r.fm.createdAt), win.from, win.to) && String(r.fm.archived ?? "") !== "true") {
        data.tasksCreated.push({ path: r.path, name: nm, date: fmDate(r.fm.createdAt) });
      }
      // 投入：sessions 条目按起始日归属窗口（跨零点段整体记在起始日，简化口径）
      const sess = (Array.isArray(r.fm.sessions) ? r.fm.sessions : []).map(String).filter((e) => SESSION_RE.test(e));
      let mins = 0;
      for (const e of sess) {
        if (inWin(e.slice(0, 10), win.from, win.to)) mins += sessionMinutes(e);
      }
      if (mins > 0) {
        data.focus.push({ path: r.path, name: nm, minutes: mins });
        data.focusTotal += mins;
        const area = wikilinkStem(r.fm.area) || "（无领域）";
        areaMin.set(area, (areaMin.get(area) ?? 0) + mins);
      }
      // 进行中未结算段：按当下时刻折算计入窗口（结算仍以离开 in-progress 为准，不写回卡片）
      const as = String(r.fm.activeSince ?? "");
      if (String(r.fm.status) === "in-progress" && validStamp(as) && inWin(as.slice(0, 10), win.from, win.to)) {
        data.focusOpen += Math.min(Math.max(Math.round((Date.now() - stampMs(as)) / 60000), 0), 24 * 60);
      }
      const open = ["todo", "in-progress"].includes(String(r.fm.status)) && String(r.fm.archived ?? "") !== "true";
      if (open) {
        data.openNow++;
        const due = effectiveDue(r.fm);
        if (due && due < today) data.overdueNow++;
        // 窗口内到期（含此前逾期未完成的滚动结转，extra 标记）——日记「今日到期」节
        if (due && due <= win.to) {
          data.tasksDue.push({ path: r.path, name: nm, date: due, extra: due < win.from ? "逾期结转" : undefined });
        }
      }
    } else if (t === "meeting") {
      if (inWin(fmDate(r.fm.date), win.from, win.to) && String(r.fm.status ?? "") !== "cancelled") {
        data.meetings.push({
          path: r.path,
          name: name(r.fm.icon, String(r.fm.title ?? r.basename)),
          date: fmDate(r.fm.date),
          extra: String(r.fm.time ?? "").replace(/[[\]|\r\n]/g, "").trim() || undefined,
        });
      }
    } else if (t === "habit" && String(r.fm.archived ?? "") !== "true") {
      // 重复打卡条目按日去重（契约要求唯一但执行器不强制，防御）
      const cis = [...new Set((Array.isArray(r.fm.checkins) ? r.fm.checkins : []).map(fmDate))];
      const dates = cis.filter((d) => inWin(d, win.from, win.to)).sort();
      if (dates.length) {
        data.habits.push({ path: r.path, name: name(r.fm.icon, String(r.fm.title ?? r.basename)), count: dates.length, dates });
      }
    } else if (t === "note" && String(r.fm.subtype ?? "") === "knowledge" && String(r.fm.archived ?? "") !== "true") {
      if (inWin(fmDate(r.fm.createdAt), win.from, win.to)) {
        data.knowledge.push({ path: r.path, name: name(r.fm.icon, r.basename), date: fmDate(r.fm.createdAt) });
      }
    } else if ((t === "note" && String(r.fm.subtype ?? "") !== "knowledge") || t === "topic") {
      // 日记「今日笔记」节：clip/learning/inspiration/blog 等全 subtype + 主题卡（knowledge 另有专节）
      if (String(r.fm.archived ?? "") !== "true" && inWin(fmDate(r.fm.createdAt), win.from, win.to)) {
        data.notes.push({ path: r.path, name: name(r.fm.icon, String(r.fm.title ?? r.basename)), date: fmDate(r.fm.createdAt) });
      }
    }
  }
  data.tasksDone.sort((a, b) => a.date.localeCompare(b.date));
  data.tasksCreated.sort((a, b) => a.date.localeCompare(b.date));
  data.tasksDue.sort((a, b) => a.date.localeCompare(b.date));
  data.notes.sort((a, b) => a.date.localeCompare(b.date));
  data.meetings.sort((a, b) => (a.date + (a.extra ?? "")).localeCompare(b.date + (b.extra ?? "")));
  data.habits.sort((a, b) => b.count - a.count);
  data.knowledge.sort((a, b) => a.date.localeCompare(b.date));
  data.focus.sort((a, b) => b.minutes - a.minutes);
  data.focusByArea = [...areaMin.entries()].map(([area, minutes]) => ({ area, minutes })).sort((a, b) => b.minutes - a.minutes);
  return data;
}

/** 空窗判定：周/月维持既有口径（完成/新增/会议/打卡/知识/投入）；day 档额外计入到期与笔记（日记骨架有价值）。 */
export function periodDataEmpty(d: PeriodData, range: PeriodRange = "week"): boolean {
  const base = !d.tasksDone.length && !d.tasksCreated.length && !d.meetings.length && !d.habits.length && !d.knowledge.length && !d.focus.length && !d.focusOpen;
  return range === "day" ? base && !d.tasksDue.length && !d.notes.length : base;
}

function linkOf(item: { path: string; name: string }): string {
  const target = item.path.replace(/\.md$/, "");
  return `[[${target}|${item.name.replace(/[[\]|\r\n]/g, "").trim()}]]`;
}

const mdShort = (ds: string) => `${ds.slice(5, 7)}.${ds.slice(8, 10)}`;

/** 分钟 → 「2h15m / 40m」紧凑时长。 */
export const fmtDur = (m: number) => (m >= 60 ? `${Math.floor(m / 60)}h${m % 60 ? `${m % 60}m` : ""}` : `${m}m`);

/** 查询动作用：窗口数据 → 对话内简报文本（回喂模型/用户）。 */
export function renderPeriodBrief(win: PeriodWindow, data: PeriodData): string {
  const cap = (items: string[]) => (items.length > 15 ? [...items.slice(0, 15), `…共 ${items.length} 条`] : items);
  const sec = (head: string, items: string[], empty: string) => [`### ${head}`, ...(items.length ? cap(items) : [`- ${empty}`])];
  const out = [`## ${win.title}`];
  if (win.range === "day") {
    out.push(
      ...sec(
        `今日到期（${data.tasksDue.length}）`,
        data.tasksDue.map((x) => `- ${x.extra ? "⚠️逾期结转 " : ""}${linkOf(x)}`),
        "无",
      ),
    );
  }
  out.push(
    ...sec(
      `本期完成（${data.tasksDone.length}）`,
      data.tasksDone.map((x) => `- ${linkOf(x)}（${mdShort(x.date)}）`),
      "无",
    ),
  );
  out.push(
    ...sec(
      `新增任务（${data.tasksCreated.length}）`,
      data.tasksCreated.map((x) => `- ${linkOf(x)}（${mdShort(x.date)}）`),
      "无",
    ),
  );
  out.push(
    ...sec(
      `会议（${data.meetings.length}）`,
      data.meetings.map((x) => `- ${x.extra ? `${x.extra} ` : ""}${linkOf(x)}（${mdShort(x.date)}）`),
      "无",
    ),
  );
  out.push(
    ...sec(
      "习惯打卡",
      data.habits.map((h) => `- ${linkOf({ ...h })}：${h.count} 次（${h.dates.slice(0, 10).map(mdShort).join("、")}${h.dates.length > 10 ? "…" : ""}）`),
      "无打卡",
    ),
  );
  if (win.range === "day") {
    out.push(
      ...sec(
        `今日笔记（${data.notes.length}）`,
        data.notes.map((x) => `- ${linkOf(x)}`),
        "无",
      ),
    );
  }
  out.push(
    ...sec(
      `知识沉淀（${data.knowledge.length}）`,
      data.knowledge.map((x) => `- ${linkOf(x)}（${mdShort(x.date)}）`),
      "无",
    ),
  );
  if (data.focusTotal || data.focusOpen) {
    out.push(`### 投入（合计 ${fmtDur(data.focusTotal)}${data.focusOpen ? `，另有进行中 ${fmtDur(data.focusOpen)} 未结算` : ""}）`);
    out.push(...cap(data.focus.slice(0, 5).map((f) => `- ${linkOf(f)}：${fmtDur(f.minutes)}`)));
  }
  out.push(`### 期末在途：开放 ${data.openNow}（逾期 ${data.overdueNow}）`);
  return out.join("\n");
}

/** 周报/月报卡正文。数据节确定性渲染；洞察节（💡）为 LLM 产物，唯一非确定面。 */
export function renderReportMarkdown(win: PeriodWindow, data: PeriodData, insights: string[], generatedAt: string): string {
  const sec = (head: string, items: string[], empty: string) => [`## ${head}`, ...(items.length ? items : [`- ${empty}`]), ""];
  const cap = (items: string[]) => (items.length > 50 ? [...items.slice(0, 50), `…共 ${items.length} 条`] : items);
  const lines: string[] = [
    "---",
    "type: journal",
    `subtype: ${win.range === "week" ? "weekly" : "monthly"}`,
    `date: ${win.anchor}`,
    `tags: [journal, ${win.range === "week" ? "weekly" : "monthly"}]`,
    "---",
    "",
    `# 📊 ${win.title}`,
    "",
  ];
  lines.push(
    ...sec(
      `本期完成（${data.tasksDone.length}）`,
      cap(data.tasksDone.map((x) => `- ${linkOf(x)}（${mdShort(x.date)}）`)),
      "无",
    ),
  );
  lines.push(
    ...sec(
      `新增任务（${data.tasksCreated.length}）`,
      cap(data.tasksCreated.map((x) => `- ${linkOf(x)}（${mdShort(x.date)}）`)),
      "无",
    ),
  );
  lines.push(
    ...sec(
      `会议（${data.meetings.length}）`,
      cap(data.meetings.map((x) => `- ${x.extra ? `${x.extra} ` : ""}${linkOf(x)}（${mdShort(x.date)}）`)),
      "无",
    ),
  );
  lines.push(
    ...sec(
      "习惯打卡",
      cap(data.habits.map((h) => `- ${linkOf({ ...h })}：${h.count} 次（${h.dates.map(mdShort).join("、")}）`)),
      "无打卡",
    ),
  );
  lines.push(
    ...sec(
      `知识沉淀（${data.knowledge.length}）`,
      cap(data.knowledge.map((x) => `- ${linkOf(x)}（${mdShort(x.date)}）`)),
      "无",
    ),
  );
  lines.push(
    ...sec(
      `⏱ 投入统计（合计 ${fmtDur(data.focusTotal)}${data.focusOpen ? `，另有进行中 ${fmtDur(data.focusOpen)} 未结算` : ""}）`,
      data.focus.length
        ? [
            ...cap(data.focus.map((f) => `- ${linkOf(f)}：${fmtDur(f.minutes)}`)),
            ...data.focusByArea.map((a) => `- 〔${a.area}〕合计 ${fmtDur(a.minutes)}`),
          ]
        : data.focusOpen
          ? ["-（仅进行中未结算段）"]
          : ["- 无投入记录"],
      "",
    ),
  );
  lines.push(
    ...sec(
      "💡 洞察（AI 生成，基于上述数据）",
      insights.length ? insights.map((s) => `- ${s}`) : ["-（本期无洞察）"],
      "",
    ),
  );
  lines.push(...sec("期末在途", [`- 开放任务 ${data.openNow} 张（逾期 ${data.overdueNow}）`], ""));
  lines.push(`> 数据由 Newton 从库内卡片自动聚合，生成于 ${generatedAt}`);
  return lines.join("\n");
}

/** 报告卡写后校验（契约层镜像：journal 须有 subtype 且在枚举内、路径归属正确）。 */
export function validateReportCard(path: string, markdown: string): string[] {
  return validateCard(path, parseFm(splitFm(markdown).fm));
}

const WEEKDAY_CN = ["日", "一", "二", "三", "四", "五", "六"];

/** 日记卡正文（subtype daily）：快照式 wikilink 聚合（对齐周月报纪律——数据由执行器收割、模型只产洞察），
 * 留「今日思考 / 明日计划」空节给手写；路径确定性（📅 YYYY-MM-DD.md）→ 存在即幂等，永不覆盖手写内容。 */
export function renderDailyJournal(win: PeriodWindow, data: PeriodData, insights: string[], generatedAt: string): string {
  const sec = (head: string, items: string[], empty: string) => [`## ${head}`, ...(items.length ? items : [`- ${empty}`]), ""];
  const cap = (items: string[]) => (items.length > 50 ? [...items.slice(0, 50), `…共 ${items.length} 条`] : items);
  const dow = WEEKDAY_CN[parseDate(win.anchor).getDay()];
  const lines: string[] = [
    "---",
    "type: journal",
    "subtype: daily",
    `date: ${win.anchor}`,
    "tags: [journal, daily]",
    "---",
    "",
    `# 📅 ${win.anchor} 星期${dow}`,
    "",
  ];
  lines.push(
    ...sec(
      `今日到期（${data.tasksDue.length}）`,
      cap(data.tasksDue.map((x) => `- ${x.extra ? "⚠️逾期结转 " : ""}${linkOf(x)}`)),
      "无",
    ),
  );
  lines.push(
    ...sec(
      `今日完成（${data.tasksDone.length}）`,
      cap(data.tasksDone.map((x) => `- ${linkOf(x)}`)),
      "无",
    ),
  );
  lines.push(
    ...sec(
      `新建任务（${data.tasksCreated.length}）`,
      cap(data.tasksCreated.map((x) => `- ${linkOf(x)}`)),
      "无",
    ),
  );
  lines.push(
    ...sec(
      `会议（${data.meetings.length}）`,
      cap(data.meetings.map((x) => `- ${x.extra ? `${x.extra} ` : ""}${linkOf(x)}`)),
      "无",
    ),
  );
  lines.push(
    ...sec(
      "习惯打卡",
      cap(data.habits.map((h) => `- ✅ ${linkOf({ ...h })}`)),
      "无打卡",
    ),
  );
  lines.push(
    ...sec(
      `今日笔记（${data.notes.length}）`,
      cap(data.notes.map((x) => `- ${linkOf(x)}`)),
      "无",
    ),
  );
  lines.push(
    ...sec(
      `知识沉淀（${data.knowledge.length}）`,
      cap(data.knowledge.map((x) => `- ${linkOf(x)}`)),
      "无",
    ),
  );
  lines.push(
    ...sec(
      `⏱ 投入统计（合计 ${fmtDur(data.focusTotal)}${data.focusOpen ? `，另有进行中 ${fmtDur(data.focusOpen)} 未结算` : ""}）`,
      data.focus.length
        ? [
            ...cap(data.focus.map((f) => `- ${linkOf(f)}：${fmtDur(f.minutes)}`)),
            ...data.focusByArea.map((a) => `- 〔${a.area}〕合计 ${fmtDur(a.minutes)}`),
          ]
        : data.focusOpen
          ? ["-（仅进行中未结算段）"]
          : ["- 无投入记录"],
      "",
    ),
  );
  lines.push(
    ...sec(
      "💡 洞察（AI 生成，基于上述数据）",
      insights.length ? insights.map((s) => `- ${s}`) : ["-（本期无洞察）"],
      "",
    ),
  );
  lines.push("## 今日思考", "", "");
  lines.push("## 明日计划", "", "");
  lines.push(`> 数据由 Newton 从库内卡片自动聚合，生成于 ${generatedAt}`);
  return lines.join("\n");
}

export const INSIGHTS_SYSTEM_PROMPT = `你是周期报告的洞察撰写人，输入是本周期的真实数据清单（完成/新增任务、会议、打卡、知识沉淀、投入、在途）。只输出一行 JSON（不要围栏、不要解释）：
{"insights":["…","…"]}

写 ≤3 条洞察，每条 ≤80 字：节奏观察（哪块活跃哪块空）、任务与会议/知识/投入的联动信号、值得注意的逾期堆积。必须基于给定数据，禁止编造数字；无话可说返回 {"insights":[]}。`;

export function buildInsightsInput(win: PeriodWindow, data: PeriodData): string {
  const names = (xs: PeriodItem[], cap: number) => xs.slice(0, cap).map((x) => x.name).join("、");
  return [
    `周期：${win.title}`,
    ...(win.range === "day"
      ? [`今日到期（${data.tasksDue.length}）：${names(data.tasksDue, 20) || "无"}`]
      : []),
    `完成（${data.tasksDone.length}）：${names(data.tasksDone, 30) || "无"}`,
    `新增（${data.tasksCreated.length}）：${names(data.tasksCreated, 20) || "无"}`,
    `会议（${data.meetings.length}）：${names(data.meetings, 15) || "无"}`,
    `打卡：${data.habits.map((h) => `${h.name} ${h.count}次`).join("、") || "无"}`,
    ...(win.range === "day"
      ? [`今日笔记（${data.notes.length}）：${names(data.notes, 15) || "无"}`]
      : []),
    `知识沉淀（${data.knowledge.length}）：${names(data.knowledge, 15) || "无"}`,
    `投入：合计 ${fmtDur(data.focusTotal)}${data.focusOpen ? `，另有进行中 ${fmtDur(data.focusOpen)} 未结算` : ""}${data.focus.length ? `（${data.focus.slice(0, 8).map((f) => `${f.name} ${fmtDur(f.minutes)}`).join("、")}）` : ""}`,
    `期末在途：开放 ${data.openNow}（逾期 ${data.overdueNow}）`,
  ].join("\n");
}

/** 洞察解析：宽容（fence/非 JSON 整体放弃），脱敏，≤3 条 × 80 字。 */
export function parseInsightsJson(raw: string): string[] {
  let text = (raw || "").trim();
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) text = fence[1].trim();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return [];
  try {
    const obj = JSON.parse(text.slice(start, end + 1)) as { insights?: unknown };
    const out: string[] = [];
    for (const item of Array.isArray(obj.insights) ? (obj.insights as unknown[]) : []) {
      if (out.length >= 3) break;
      const s = String(item ?? "")
        .replace(/[[\]\r\n#]/g, " ")
        .replace(/```/g, "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 80);
      if (s) out.push(redactSecrets(s).text);
    }
    return out;
  } catch {
    return [];
  }
}

export async function runInsights(cfg: LLMConfig, win: PeriodWindow, data: PeriodData): Promise<string[]> {
  const raw = await chat(cfg, INSIGHTS_SYSTEM_PROMPT, [{ role: "user", content: buildInsightsInput(win, data) }], 800);
  return parseInsightsJson(raw);
}

/** 时间戳 → 本地日期串（出生门槛比较用；本地取年月日，禁 toISOString 的 UTC 偏移）。 */
export function localDateOf(ts: number): string {
  return fmtDate(new Date(ts));
}

/** 自动生成的到期目标（纯函数，便于测试）：
 *  周：生成日（endDow，默认周日）≥20 点出本周期，次周期内补上一期；月：月末最后一天 ≥20 点出本月，次月内补上月。
 *  更早的周期不追；结束在启用时刻之前的周期由调用方出生门槛过滤（不回填历史）。 */
export function reportTargets(now: Date, endDow = 0): Array<{ range: PeriodRange; offset: number }> {
  const targets: Array<{ range: PeriodRange; offset: number }> = [];
  const lastDayOfMonth = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getDate() === 1; // 明天是 1 号 → 今天是月末
  if (now.getDay() === endDow && now.getHours() >= 20) targets.push({ range: "week", offset: 0 });
  targets.push({ range: "week", offset: 1 });
  if (lastDayOfMonth && now.getHours() >= 20) targets.push({ range: "month", offset: 0 });
  targets.push({ range: "month", offset: 1 });
  return targets;
}

/** 日记自动生成的到期目标：当天 ≥21 点出今天，次日全天补昨天；更早不追（出生门槛同周月报共用）。 */
export function journalTargets(now: Date): Array<{ range: "day"; offset: number }> {
  const targets: Array<{ range: "day"; offset: number }> = [];
  if (now.getHours() >= 21) targets.push({ range: "day", offset: 0 });
  targets.push({ range: "day", offset: 1 });
  return targets;
}
