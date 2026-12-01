// SecondBrain 卡片契约（TS 镜像）——单源在 vault AGENTS.md（v3.2+）
// 修改本文件必须与 AGENTS.md / scripts/validate_cards.py 同步。
// 写入纪律：行级手术、不整段重写、写后按本契约校验、失败回滚。

export const TYPE_ROOTS: Record<string, string> = {
  goal: "01 Goals",
  area: "02 Areas",
  project: "03 Projects",
  meeting: "05 Notes/Meetings",
  contact: "05 Notes/Contacts",
  topic: "05 Notes/Topics",
  journal: "05 Notes/Journal",
  note: "05 Notes",
  task: "06 Tasks",
  habit: "07 Habits",
};

export const ENUMS: Record<string, Record<string, string[]>> = {
  task: {
    status: ["todo", "in-progress", "paused", "done"],
    priority: ["urgent", "high", "medium", "low"],
  },
  meeting: { status: ["scheduled", "done", "cancelled"] },
  project: { status: ["planning", "active", "done", "archived"], priority: ["high", "medium", "low"] },
  area: { status: ["active", "dormant"] },
  goal: { status: ["active", "completed", "abandoned"] },
  topic: { status: ["active", "done", "archived"] },
  habit: { frequency: ["daily", "weekly"] },
  journal: { subtype: ["daily", "weekly", "monthly"] },
};

/** note 类型按 subtype 细分的枚举（validator 的 NOTE_SPEC.subtype_enums 同源镜像）。 */
export const SUBTYPE_ENUMS: Record<string, Record<string, string[]>> = {
  clip: { status: ["inbox", "processing", "archived"] },
  inspiration: { status: ["spark", "developing", "live", "planned", "archived"] },
  knowledge: { status: ["active", "superseded", "archived"] },
  blog: { status: ["draft", "published"] },
  learning: { status: ["reading", "done", "archived"] },
  handbook: { status: ["active", "archived"] },
};

export const TASK_OPEN = ["todo", "in-progress"];

/** 投入时段戳：YYYY-MM-DD HH:MM（本地时区，分钟精度）。 */
export const SESSION_STAMP_RE = /^\d{4}-\d{2}-\d{2} ([01]\d|2[0-3]):[0-5]\d$/;
/** sessions 条目：起止完整时间戳，波浪号分隔（"2026-11-19 14:00 ~ 2026-11-19 15:30"，允许跨零点）。 */
export const SESSION_RE = /^\d{4}-\d{2}-\d{2} ([01]\d|2[0-3]):[0-5]\d ~ \d{4}-\d{2}-\d{2} ([01]\d|2[0-3]):[0-5]\d$/;

/** 时间戳（YYYY-MM-DD HH:MM，本地时区）→ 毫秒。 */
export function stampMs(s: string): number {
  const [d, t] = s.split(" ");
  const [y, m, dd] = d.split("-").map(Number);
  const [hh, mm] = t.split(":").map(Number);
  return new Date(y, m - 1, dd, hh, mm).getTime();
}

/** 格式合法且日历真实：2026-02-31 这类溢出日期 JS Date 会滚进下月，回代比对不一致即拒绝。 */
export function validStamp(s: string): boolean {
  if (!SESSION_STAMP_RE.test(s)) return false;
  const [d, t] = s.split(" ");
  const [y, m, dd] = d.split("-").map(Number);
  const [hh, mm] = t.split(":").map(Number);
  const dt = new Date(y, m - 1, dd, hh, mm);
  return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === dd && dt.getHours() === hh && dt.getMinutes() === mm;
}

/** YYYY-MM-DD 必须真实存在；2027-02-29 这类正则合法但日历非法的值同样拒绝。 */
export function validDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, dd] = s.split("-").map(Number);
  // 纯日期不依赖本地 00:00：部分时区 DST 在午夜跳变，真实日期也可能没有 00:00。
  const dt = new Date(Date.UTC(y, m - 1, dd));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === dd;
}

/** 任务真截止：日期或带时刻的本地时间，均校验真实日历。 */
export function validDue(s: string): boolean {
  return s.includes(" ") ? validStamp(s) : validDate(s);
}

/** sessions 条目时长（分钟）；格式或日历非法返回 0。 */
export function sessionMinutes(entry: string): number {
  if (!SESSION_RE.test(entry)) return 0;
  const a = entry.slice(0, 16);
  const b = entry.slice(19);
  if (!validStamp(a) || !validStamp(b)) return 0;
  return Math.round((stampMs(b) - stampMs(a)) / 60000);
}

export interface FmPatch {
  area?: string;
  project?: string;
  goal?: string;
  priority?: string;
  tags?: string[];
}

/** tag 清洗：去 wikilink/数组/引号语法字符与换行——防行内数组伪造、frontmatter 注入。 */
export function cleanTag(t: string): string {
  return String(t).replace(/[\][,:"'\r\n]/g, "").trim();
}

export function splitFm(text: string): { pre: string[]; fm: string[]; body: string } {
  const lines = text.split("\n");
  if (lines[0]?.trim() !== "---") return { pre: lines, fm: [], body: "" };
  const idx = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
  if (idx < 0) return { pre: lines, fm: [], body: "" };
  return {
    pre: lines.slice(0, 1),
    fm: lines.slice(1, idx).map((l) => (l.endsWith("\n") ? l : l + "\n")),
    body: lines.slice(idx).join("\n"),
  };
}

/** 轻量 frontmatter 解析：标量 / 引号标量 / 行内数组 / 块列表。够用于本契约。 */
export function parseFm(fmLines: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const unquote = (s: string): string => {
    const t = s.trim();
    if (t.startsWith('"') && t.endsWith('"')) {
      try { return JSON.parse(t) as string; } catch { return t.slice(1, -1); }
    }
    if (t.startsWith("'") && t.endsWith("'")) return t.slice(1, -1).replace(/''/g, "'");
    return t;
  };
  for (const rawLine of fmLines) {
    const raw = rawLine.replace(/\n$/, "");
    const m = raw.match(/^([A-Za-z_][\w-]*):\s*(.*)$/);
    if (m) {
      const [, k, v] = m;
      const vt = v.trim();
      // 带引号的标量（如 area: "[[📂 工作]]"）不是数组——先看引号再看 [ ] 形状
      const inline = /^["']/.test(vt) ? null : vt.match(/^\[(.*)\]$/);
      out[k] = inline
        ? inline[1].split(",").map((x) => unquote(x.trim())).filter(Boolean)
        : unquote(vt);
    } else if (/^\s*-\s/.test(raw)) {
      const k = Object.keys(out).pop();
      if (k !== undefined) {
        const item = unquote(raw.replace(/^\s*-\s*/, "").trim());
        if (Array.isArray(out[k])) (out[k] as string[]).push(item);
        else out[k] = [String(out[k] ?? ""), item].filter(Boolean);
      }
    } else if (/^ {2}[^-\s][^:]*:\s/.test(raw)) {
      const k = Object.keys(out).pop();
      const cm = raw.match(/^ {2}([^:]+):\s*(.*)$/);
      if (k !== undefined && cm) {
        if (out[k] === undefined || out[k] === "") out[k] = {};
        if (out[k] && typeof out[k] === "object" && !Array.isArray(out[k])) {
          (out[k] as Record<string, string>)[unquote(cm[1].trim())] = unquote(cm[2].trim());
        }
      }
    }
  }
  return out;
}

export function yamlScalar(v: string): string {
  if (v.startsWith("[") || v.startsWith("{") || /[:#"']/.test(v) || /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(v)) {
    return '"' + v.replace(/"/g, "'") + '"';
  }
  return v;
}

export function setField(fmLines: string[], field: string, value: string): string[] {
  const out = [...fmLines];
  for (let i = 0; i < out.length; i++) {
    if (out[i].startsWith(field + ":")) {
      out[i] = `${field}: ${value}\n`;
      return out;
    }
  }
  out.push(`${field}: ${value}\n`);
  return out;
}

export function setTags(fmLines: string[], tags: string[], field = "tags"): string[] {
  const clean = tags.map(cleanTag).filter(Boolean);
  const line = `${field}: [${clean.join(", ")}]\n`;
  const out = [...fmLines];
  for (let i = 0; i < out.length; i++) {
    if (new RegExp(`^${field}:`).test(out[i])) {
      let j = i + 1;
      while (j < out.length && /^\s*-\s/.test(out[j])) j++;
      out.splice(i, j - i, line);
      return out;
    }
  }
  if (out.length && !out[out.length - 1].endsWith("\n")) out[out.length - 1] += "\n";
  out.push(line);
  return out;
}

export function setStringList(fmLines: string[], field: string, values: string[]): string[] {
  // 人名/清单不是 tags：保留冒号、逗号等原始字符，统一用块列表避免行内数组歧义。
  const clean = values.map((v) => String(v).replace(/[\r\n]+/g, " ").trim()).filter(Boolean);
  const block = [`${field}:\n`, ...clean.map((v) => `  - ${JSON.stringify(v)}\n`)];
  const out = [...fmLines];
  for (let i = 0; i < out.length; i++) {
    if (new RegExp(`^${field}:`).test(out[i])) {
      let j = i + 1;
      while (j < out.length && /^\s*-\s/.test(out[j])) j++;
      out.splice(i, j - i, ...block);
      return out;
    }
  }
  if (out.length && !out[out.length - 1].endsWith("\n")) out[out.length - 1] += "\n";
  return out.concat(block);
}

export function setCheckins(fmLines: string[], dates: string[]): string[] {
  const block = [`checkins:\n`, ...dates.map((d) => `  - ${d}\n`)];
  const out = [...fmLines];
  for (let i = 0; i < out.length; i++) {
    if (/^checkins:/.test(out[i])) {
      let j = i + 1;
      while (j < out.length && /^\s*-\s/.test(out[j])) j++;
      out.splice(i, j - i, ...block);
      return out;
    }
  }
  if (out.length && !out[out.length - 1].endsWith("\n")) out[out.length - 1] += "\n";
  return out.concat(block);
}

export function setCheckinNotes(fmLines: string[], notes: Record<string, string>): string[] {
  const block = [`checkin_notes:\n`, ...Object.keys(notes).sort().map((d) => `  "${d}": ${yamlScalar(notes[d])}\n`)];
  const out = [...fmLines];
  for (let i = 0; i < out.length; i++) {
    if (/^checkin_notes:/.test(out[i])) {
      let j = i + 1;
      while (j < out.length && /^ {2}\S/.test(out[j])) j++;
      out.splice(i, j - i, ...block);
      return out;
    }
  }
  if (out.length && !out[out.length - 1].endsWith("\n")) out[out.length - 1] += "\n";
  return out.concat(block);
}

export function wikilinkStem(v: unknown): string {
  if (typeof v !== "string") return "";
  const m = v.match(/\[\[([^\]|#]+)/);
  return (m ? m[1] : v).trim().split("/").pop() ?? "";
}

/** icon 校验：单个内容相关 emoji（允许 ZWJ 组合/肤色/旗帜），拒绝文字与类型标记。与 validate_cards.py 同源。 */
export function validIcon(v: string): boolean {
  const s = v.trim();
  if (!s || /[\p{L}\p{N}\s]/u.test(s)) return false;
  if (["📂", "🚀", "🎯", "📓", "💡", "📌", "📎"].some((m) => s.includes(m))) return false;
  const segs = s.replace(/[\ufe0f\u{1F3FB}-\u{1F3FF}\u20e3]/gu, "").split("\u200d");
  if (segs.length < 1 || segs.length > 4) return false;
  return segs.every((x) => {
    const cps = [...x].map((c) => c.codePointAt(0)!);
    if (cps.length === 1) return cps[0] >= 0x2100;
    if (cps.length === 2) return cps.every((cp) => cp >= 0x1f1e6 && cp <= 0x1f1ff);
    return false;
  });
}

/** 写后校验：路径归属 + 必填 + 枚举。返回错误列表（空 = 通过）。 */
export function validateCard(path: string, fm: Record<string, unknown>): string[] {
  const errs: string[] = [];
  const t = String(fm.type ?? "");
  if (!t) return ["缺少 type"];
  const root = TYPE_ROOTS[t];
  if (!root) return [`未知 type: ${t}`];
  if (!path.startsWith(root + "/")) errs.push(`type=${t} 应位于 ${root}/ 下`);
  const ic = fm.icon;
  if (ic !== undefined && String(ic).trim() !== "" && !validIcon(String(ic))) {
    errs.push(`icon=${ic} 应为单个 emoji（勿用文字/类型标记）`);
  }
  const required: Record<string, string[]> = {
    task: ["title", "status"],
    meeting: ["title", "status"],
    note: ["subtype"],
    journal: ["subtype"],
  };
  for (const f of required[t] ?? []) {
    const v = fm[f];
    if (v === undefined || v === "" || (Array.isArray(v) && v.length === 0)) errs.push(`缺少必填 ${f}`);
  }
  for (const [f, allowed] of Object.entries(ENUMS[t] ?? {})) {
    const v = fm[f];
    if (v !== undefined && v !== "" && !allowed.includes(String(v))) {
      errs.push(`${f}=${v} 不在枚举 ${allowed.join("/")}`);
    }
  }
  if (t === "note" && typeof fm.subtype === "string") {
    for (const [f, allowed] of Object.entries(SUBTYPE_ENUMS[fm.subtype] ?? {})) {
      const v = fm[f];
      if (v !== undefined && v !== "" && !allowed.includes(String(v))) {
        errs.push(`${f}=${v} 不在枚举 ${allowed.join("/")}`);
      }
    }
  }
  if (t === "meeting" && fm.date && !validDate(String(fm.date))) {
    errs.push(`date=${fm.date} 须为真实存在的 YYYY-MM-DD`);
  }
  if (t === "task" && fm.due && !validDue(String(fm.due))) {
    errs.push(`due=${fm.due} 须为真实存在的 YYYY-MM-DD 或 YYYY-MM-DD HH:MM`);
  }
  if (t === "task" && String(fm.status) === "done" && !fm.completedAt) {
    errs.push("status=done 缺 completedAt");
  }
  if (t === "task") {
    const as = String(fm.activeSince ?? "").trim();
    if (as && !validStamp(as)) errs.push(`activeSince=${as} 须为真实存在的 YYYY-MM-DD HH:MM`);
    const ss = Array.isArray(fm.sessions) ? fm.sessions : fm.sessions ? [fm.sessions] : [];
    for (const s of ss) {
      const v = String(s).trim();
      if (!SESSION_RE.test(v)) errs.push(`sessions 条目 ${v} 须为 "起 ~ 止" 完整时间戳（YYYY-MM-DD HH:MM）`);
      else if (!validStamp(v.slice(0, 16)) || !validStamp(v.slice(19))) errs.push(`sessions 条目 ${v} 日期不存在`);
      else if (v.slice(0, 16) > v.slice(19)) errs.push(`sessions 条目 ${v} 结束早于开始`);
    }
  }
  return errs;
}

/** 本地时区日期/时间（toISOString 是 UTC，0-8 点会写成昨天）。 */
export function localNow(): { date: string; time: string } {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return {
    date: `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`,
    time: `${p(d.getHours())}:${p(d.getMinutes())}`,
  };
}

export function taskFileName(title: string): string {
  const stem = title.replace(/[/\\\n\r\t":*?|<>]+/g, "-").replace(/\s+/g, " ").trim() || "未命名任务";
  const d = new Date();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `06 Tasks/${d.getFullYear()}/${mm}/${stem}_${mm}${dd}.md`;
}

/** 会议卡路径：`05 Notes/Meetings/YYYY/MM/🤝 标题_YYYY-MM-DD.md`（日期由会议 date 决定，非创建日）。 */
export function meetingFileName(title: string, date: string): string {
  const stem = title.replace(/[/\\\n\r\t":*?|<>]+/g, "-").replace(/\s+/g, " ").replace(/^🤝\s*/, "").trim() || "未命名会议";
  const m = date.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const d = m ? { y: m[1], mm: m[2], dd: m[3] } : (() => {
    const n = new Date();
    const p = (x: number) => String(x).padStart(2, "0");
    return { y: String(n.getFullYear()), mm: p(n.getMonth() + 1), dd: p(n.getDate()) };
  })();
  return `05 Notes/Meetings/${d.y}/${d.mm}/🤝 ${stem}_${d.y}-${d.mm}-${d.dd}.md`;
}

export interface NewMeetingOpts {
  date?: string;
  time?: string;
  attendees?: string[];
  area?: string;
  project?: string;
  topic?: string;
  tags?: string[];
}

export function newMeetingContent(title: string, opts: NewMeetingOpts = {}): string {
  const { date } = localNow();
  const safeTitle = title.replace(/[\r\n]+/g, " ").replace(/^🤝\s*/, "").trim() || "未命名会议";
  const tags = [...new Set(["meeting", ...(opts.tags ?? []).map((t) => cleanTag(t.toLowerCase()))])].filter(Boolean);
  return [
    "---",
    "type: meeting",
    `title: "${safeTitle.replace(/"/g, "'")}"`,
    "status: scheduled",
    `date: ${opts.date || date}`,
    `time: "${opts.time ?? ""}"`,
    ...(opts.attendees?.length
      ? [`attendees: [${opts.attendees.map((a) => cleanTag(a)).filter(Boolean).map((a) => JSON.stringify(a)).join(", ")}]`]
      : ["attendees: []"]),
    `area: ${opts.area ? yamlScalar(opts.area) : '""'}`,
    `project: ${opts.project ? yamlScalar(opts.project) : ""}`,
    ...(opts.topic ? [`topic: ${yamlScalar(opts.topic)}`] : []),
    `tags: [${tags.join(", ")}]`,
    `createdAt: ${date}`,
    "archived: false",
    "---",
    "",
    `# ${safeTitle}`,
    "",
    "## 议题",
    "",
    "",
    "## 讨论记录",
    "",
    "",
    "## 决议",
    "",
    "",
    "## 行动项",
    "",
    "> 每个行动项让 Newton 建任务（create_task 带 source 双链本卡），双向链接",
    "",
    "- [ ] ",
    "",
    "## 跟踪",
    "",
    "```dataview",
    "TABLE status, due, priority",
    'FROM "06 Tasks"',
    "WHERE contains(file.outlinks, this.file.link) AND !archived",
    "SORT status ASC",
    "```",
    "",
  ].join("\n");
}

export interface NewTaskOpts {
  area?: string;
  project?: string;
  goal?: string;
  topic?: string;
  source?: string;
  priority?: string;
  tags?: string[];
  /** 截止日（YYYY-MM-DD 可选 HH:MM）。不传默认播种当日（v0.10.5 用户拍板：新建当天首页可见，未完成次日进逾期属预期） */
  due?: string;
  /** 负责人 wikilink（👤 联系人卡）。只在委托他人时填；空 = 自己（GTD waiting-for） */
  owner?: string;
  /** 参与人（人名数组，会议 attendees 同款；共同完成但非交办） */
  collaborators?: string[];
}

export function newTaskContent(title: string, opts: NewTaskOpts = {}): string {
  const { date, time } = localNow();
  // title 只转义引号不够——换行可注入新 frontmatter 行，先压平
  const safeTitle = title.replace(/[\r\n]+/g, " ").trim();
  title = safeTitle;
  const tags = [...new Set(["task", ...(opts.tags ?? []).map((t) => cleanTag(t.toLowerCase()))])].filter(Boolean);
  return [
    "---",
    "type: task",
    `title: "${title.replace(/"/g, "'")}"`,
    "status: todo",
    `priority: ${opts.priority ?? "medium"}`,
    ...(opts.due ? [`due: ${opts.due}`] : [`due: ${date}`]),
    `area: ${opts.area ? yamlScalar(opts.area) : '""'}`,
    `project: ${opts.project ? yamlScalar(opts.project) : ""}`,
    ...(opts.goal ? [`goal: ${yamlScalar(opts.goal)}`] : []),
    ...(opts.topic ? [`topic: ${yamlScalar(opts.topic)}`] : []),
    ...(opts.source ? [`source: ${yamlScalar(opts.source)}`] : []),
    ...(opts.owner ? [`owner: ${yamlScalar(opts.owner)}`] : []),
    ...(opts.collaborators?.length
      ? [`collaborators: [${opts.collaborators.map((c) => cleanTag(c)).filter(Boolean).map((c) => JSON.stringify(c)).join(", ")}]`]
      : []),
    `tags: [${tags.join(", ")}]`,
    `createdAt: ${date}T${time}`,
    "completedAt: ",
    "archived: false",
    "---",
    "",
    `# ${title}`,
    "",
    "## 描述",
    "",
    "",
    "## 行动步骤",
    "",
    "- [ ] ",
    "",
    "## 相关",
    "",
    ...(opts.goal ? [`- 目标：${opts.goal}`, ""] : []),
    ...(opts.source ? [`- 源材料：${opts.source}`, ""] : []),
  ].join("\n");
}
